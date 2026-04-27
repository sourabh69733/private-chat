import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProduction = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '0.0.0.0';
const history = [];
const sessions = new Map();
const attachments = new Map();
const maxHistory = 120;
const maxUploadSize = 25 * 1024 * 1024;
const publicDir = path.join(__dirname, 'dist');
const uploadsDir = path.join(__dirname, 'uploads');
const htmlPath = path.join(__dirname, 'index.html');
fs.mkdirSync(uploadsDir, { recursive: true });

function isAssetRequest(urlPath) {
  return Boolean(path.extname(urlPath));
}

function trimHistory() {
  while (history.length > maxHistory) {
    const removed = history.shift();
    if (removed?.attachment) {
      deleteAttachment(removed.attachment);
    }
  }
}

function safeFileName(name) {
  return (
    String(name || 'file')
      .replace(/[/\\?%*:|"<>]/g, '-')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 160) || 'file'
  );
}

function escapeHeaderValue(value) {
  return String(value || '').replace(/"/g, '\\"');
}

function attachmentKind(mimeType, fileName) {
  const type = String(mimeType || '').toLowerCase();
  const name = String(fileName || '').toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  return 'file';
}

function attachmentUrl(id) {
  return `/files/${id}`;
}

function currentParticipants() {
  return [...sessions.values()]
    .map((session) => ({ id: session.id, name: session.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function serializeMessage(message) {
  return {
    ...message,
    attachment: message.attachment
      ? {
          id: message.attachment.id,
          name: message.attachment.fileName,
          mimeType: message.attachment.mimeType,
          size: message.attachment.size,
          kind: message.attachment.kind,
          url: attachmentUrl(message.attachment.id)
        }
      : null,
    createdAt: message.createdAt.toISOString()
  };
}

function summarizeMessage(message) {
  if (!message) return null;

  return {
    id: message.id,
    type: message.type,
    senderName: message.senderName,
    preview:
      message.type === 'text'
        ? message.text
        : message.type === 'voice'
          ? 'Voice note'
          : message.text || message.attachment?.fileName || 'File'
  };
}

function findMessageIndex(messageId) {
  return history.findIndex((message) => message.id === messageId);
}

function isOwnedBySession(session, message) {
  return Boolean(session && message && message.senderId === session.clientId);
}

function decodeBuffer(input) {
  if (!input) return Buffer.alloc(0);
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return Buffer.from(input);
}

async function storeAttachment(attachmentPayload = {}) {
  const dataBuffer = decodeBuffer(attachmentPayload.data || attachmentPayload.bytes);
  if (!dataBuffer.length) return null;
  if (dataBuffer.length > maxUploadSize) {
    return { tooLarge: true };
  }

  const id = randomUUID();
  const originalName = safeFileName(attachmentPayload.name || attachmentPayload.fileName || 'file');
  const mimeType =
    typeof attachmentPayload.mimeType === 'string' && attachmentPayload.mimeType
      ? attachmentPayload.mimeType
      : 'application/octet-stream';
  const storedName = `${id}-${originalName}`;
  const storedPath = path.join(uploadsDir, storedName);

  await fs.promises.writeFile(storedPath, dataBuffer);

  const record = {
    id,
    fileName: originalName,
    mimeType,
    size: dataBuffer.length,
    storedName,
    kind: attachmentKind(mimeType, originalName)
  };

  attachments.set(id, record);
  return record;
}

async function deleteAttachment(attachment) {
  if (!attachment?.id) return;
  const record = attachments.get(attachment.id);
  attachments.delete(attachment.id);

  const storedName = record?.storedName;
  if (!storedName) return;

  try {
    await fs.promises.unlink(path.join(uploadsDir, storedName));
  } catch {
    // Ignore cleanup errors.
  }
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.family !== 'IPv4' || entry.internal) continue;
      addresses.push(entry.address);
    }
  }

  return [...new Set(addresses)];
}

async function createAppServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom'
    });

    return {
      async handleRequest(req, res) {
        const urlPath = req.url?.split('?')[0] || '/';

        if (urlPath.startsWith('/files/')) {
          const attachmentId = decodeURIComponent(urlPath.slice('/files/'.length)).trim();
          const record = attachmentId ? attachments.get(attachmentId) : null;

          if (!record) {
            res.statusCode = 404;
            res.end('Not found');
            return;
          }

          const filePath = path.join(uploadsDir, record.storedName);
          const resolved = path.resolve(filePath);
          if (!resolved.startsWith(path.resolve(uploadsDir))) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }

          fs.stat(filePath, (err, stats) => {
            if (err || !stats.isFile()) {
              res.statusCode = 404;
              res.end('Not found');
              return;
            }

            res.statusCode = 200;
            res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
            res.setHeader('Content-Length', stats.size);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Disposition', `inline; filename="${escapeHeaderValue(record.fileName)}"`);

            if (req.method === 'HEAD') {
              res.end();
              return;
            }

            fs.createReadStream(filePath).pipe(res);
          });
          return;
        }

        if (urlPath === '/' || !path.extname(urlPath)) {
          fs.readFile(htmlPath, 'utf8', async (err, html) => {
            if (err) {
              res.statusCode = 500;
              res.end(err.message);
              return;
            }

            try {
              const transformed = await vite.transformIndexHtml(urlPath, html);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(transformed);
            } catch (transformError) {
              res.statusCode = 500;
              res.end(transformError.stack);
            }
          });
          return;
        }

        vite.middlewares(req, res, async (err) => {
          if (err) {
            res.statusCode = 500;
            res.end(err.stack);
          }
        });
      },
      close: () => vite.close()
    };
  }

  return {
    async handleRequest(req, res) {
      const urlPath = req.url?.split('?')[0] || '/';
      const target = urlPath === '/' ? path.join(publicDir, 'index.html') : path.join(publicDir, urlPath);
      const resolved = path.resolve(target);

      if (!resolved.startsWith(path.resolve(publicDir))) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }

      fs.readFile(resolved, (err, data) => {
        if (err) {
          if (urlPath === '/' || !isAssetRequest(urlPath)) {
            const fallback = path.join(publicDir, 'index.html');
            fs.readFile(fallback, (fallbackErr, fallbackData) => {
              if (fallbackErr) {
                res.statusCode = 404;
                res.end('Not found');
                return;
              }
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(fallbackData);
            });
            return;
          }

          res.statusCode = 404;
          res.end('Not found');
          return;
        }

        if (resolved.endsWith('.js')) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        else if (resolved.endsWith('.css')) res.setHeader('Content-Type', 'text/css; charset=utf-8');
        else if (resolved.endsWith('.svg')) res.setHeader('Content-Type', 'image/svg+xml');
        else if (resolved.endsWith('.html')) res.setHeader('Content-Type', 'text/html; charset=utf-8');

        res.end(data);
      });
    },
    close: async () => {}
  };
}

const appServer = await createAppServer();
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/socket.io')) return;
  appServer.handleRequest(req, res);
});

const io = new SocketIOServer(server, {
  cors: {
    origin: true,
    credentials: true
  },
  maxHttpBufferSize: maxUploadSize
});

history.length = 0;

function emitState() {
  io.emit('room:state', {
    participants: currentParticipants(),
    count: sessions.size
  });
}

io.on('connection', (socket) => {
  const session = {
    id: socket.id,
    clientId: socket.id,
    name: 'Guest',
    color: '#8b5cf6'
  };
  sessions.set(socket.id, session);

  socket.emit('chat:history', history.map(serializeMessage));
  socket.emit('room:state', {
    participants: currentParticipants(),
    count: sessions.size
  });
  socket.broadcast.emit('system:event', {
    id: randomUUID(),
    kind: 'join',
    text: 'Someone joined the room',
    createdAt: new Date().toISOString()
  });
  emitState();

  socket.on('profile:update', (payload = {}) => {
    const nextName = String(payload.name || '').trim().slice(0, 24) || 'Guest';
    const nextClientId = String(payload.clientId || '').trim() || socket.id;
    session.name = nextName;
    session.clientId = nextClientId;
    sessions.set(socket.id, session);
    emitState();
  });

  socket.on('chat:message', (payload = {}) => {
    const text = String(payload.text || '').trim();
    const replyToId = String(payload.replyToId || '').trim();
    const replyTo = replyToId ? summarizeMessage(history.find((message) => message.id === replyToId)) : null;
    const attachmentPayload = payload.attachment || null;
    if (!text && !attachmentPayload) return;

    (async () => {
      const attachment = attachmentPayload ? await storeAttachment(attachmentPayload) : null;
      if (attachment?.tooLarge) {
        socket.emit('chat:action:denied', {
          action: 'send',
          reason: 'file_too_large',
          maxBytes: maxUploadSize
        });
        return;
      }

      const message = {
        id: randomUUID(),
        type: attachment ? 'file' : 'text',
        senderId: session.clientId,
        senderName: session.name,
        text,
        attachment,
        replyTo,
        reactions: [],
        createdAt: new Date()
      };

      history.push(message);
      trimHistory();
      io.emit('chat:message', serializeMessage(message));
    })().catch((error) => {
      socket.emit('chat:action:denied', {
        action: 'send',
        reason: 'attachment_failed',
        message: error?.message || 'Failed to store attachment'
      });
    });
  });

  socket.on('chat:voice', (payload = {}) => {
    const audioBuffer = decodeBuffer(payload.audio);
    if (!audioBuffer.length) return;

    const mimeType = typeof payload.mimeType === 'string' && payload.mimeType ? payload.mimeType : 'audio/webm';
    const replyToId = String(payload.replyToId || '').trim();
    const replyTo = replyToId ? summarizeMessage(history.find((message) => message.id === replyToId)) : null;

    const message = {
      id: randomUUID(),
      type: 'voice',
      senderId: session.clientId,
      senderName: session.name,
      mimeType,
      audioBase64: audioBuffer.toString('base64'),
      duration: Number(payload.duration || 0),
      replyTo,
      reactions: [],
      createdAt: new Date()
    };

    history.push(message);
    trimHistory();
    io.emit('chat:message', serializeMessage(message));
  });

  socket.on('chat:react', (payload = {}) => {
    const messageId = String(payload.messageId || '').trim();
    const emoji = String(payload.emoji || '').trim();
    if (!messageId || !emoji) return;

    const index = findMessageIndex(messageId);
    if (index === -1) return;

    const message = history[index];
    if (!Array.isArray(message.reactions)) message.reactions = [];

    const existingIndex = message.reactions.findIndex((reaction) => reaction.userId === session.clientId);
    if (existingIndex >= 0) {
      if (message.reactions[existingIndex].emoji === emoji) {
        message.reactions.splice(existingIndex, 1);
      } else {
        message.reactions[existingIndex] = {
          userId: session.clientId,
          senderName: session.name,
          emoji
        };
      }
    } else {
      message.reactions.push({
        userId: session.clientId,
        senderName: session.name,
        emoji
      });
    }

    io.emit('chat:message:update', serializeMessage(message));
  });

  socket.on('chat:delete', (payload = {}) => {
    const messageId = String(payload.messageId || '').trim();
    if (!messageId) return;

    const index = findMessageIndex(messageId);
    if (index === -1) return;

    const message = history[index];
    if (!isOwnedBySession(session, message)) {
      socket.emit('chat:action:denied', {
        action: 'delete',
        messageId,
        reason: 'not_owner'
      });
      return;
    }

    const [removed] = history.splice(index, 1);
    if (removed?.attachment) {
      deleteAttachment(removed.attachment);
    }
    io.emit('chat:deleted', { id: removed.id });
  });

  socket.on('disconnect', () => {
    sessions.delete(socket.id);
    socket.broadcast.emit('system:event', {
      id: randomUUID(),
      kind: 'leave',
      text: 'Someone left the room',
      createdAt: new Date().toISOString()
    });
    emitState();
  });
});

server.listen(port, host, () => {
  console.log(`Private chat running on http://localhost:${port}`);
});

process.on('SIGINT', async () => {
  server.close();
  await appServer.close();
  process.exit(0);
});
