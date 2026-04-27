import { createPortal } from 'react-dom';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

const EmojiPicker = lazy(() => import('emoji-picker-react'));

const MESSAGE_REACTIONS = ['😀', '😂', '😍', '😮', '🔥', '👍', '🙏'];

function formatTime(value) {
  const date = new Date(value);
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function joinClassName(...items) {
  return items.filter(Boolean).join(' ');
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = units[0];

  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }

  return `${value >= 10 || unit === 'KB' ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

function isImageAttachment(attachment) {
  return Boolean(attachment?.kind === 'image' || String(attachment?.mimeType || '').startsWith('image/'));
}

function isPdfAttachment(attachment) {
  const mimeType = String(attachment?.mimeType || '').toLowerCase();
  const name = String(attachment?.name || '').toLowerCase();
  return attachment?.kind === 'pdf' || mimeType === 'application/pdf' || name.endsWith('.pdf');
}

function ReplyPreview({ replyTo }) {
  if (!replyTo) return null;

  return (
    <div className="reply-preview">
      <span className="reply-label">Replying to {replyTo.senderName}</span>
      <span className="reply-text">{replyTo.preview}</span>
    </div>
  );
}

function ReactionRow({ reactions, currentClientId }) {
  if (!reactions?.length) return null;

  const counts = new Map();
  const mineByEmoji = new Set();

  for (const reaction of reactions) {
    counts.set(reaction.emoji, (counts.get(reaction.emoji) || 0) + 1);
    if (reaction.userId === currentClientId) mineByEmoji.add(reaction.emoji);
  }

  return (
    <div className="reaction-row" aria-label="Reactions">
      {[...counts.entries()].map(([emoji, count]) => (
        <span key={emoji} className={joinClassName('reaction-chip', mineByEmoji.has(emoji) && 'mine')}>
          <span>{emoji}</span>
          <span>{count}</span>
        </span>
      ))}
    </div>
  );
}

function MessageActions({ message, onReply, onReact, onDelete, canDelete, menuSide }) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState(null);
  const rootRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;

    const onPointerDown = (event) => {
      if (rootRef.current?.contains(event.target)) return;
      if (menuRef.current?.contains(event.target)) return;
      setOpen(false);
    };

    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return undefined;

    const updateMenuPosition = () => {
      const trigger = rootRef.current?.querySelector('.message-menu-button');
      const menu = menuRef.current;
      if (!trigger || !menu) return;

      const rect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const padding = 8;
      const gap = 8;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;

      let left =
        menuSide === 'left'
          ? rect.right + gap
          : rect.left - menuRect.width - gap;

      left = Math.max(padding, Math.min(left, viewportWidth - menuRect.width - padding));

      let top = rect.bottom + gap;
      if (top + menuRect.height > viewportHeight - padding) {
        top = rect.top - menuRect.height - gap;
      }
      top = Math.max(padding, Math.min(top, viewportHeight - menuRect.height - padding));

      setMenuStyle({
        left: `${left}px`,
        top: `${top}px`,
        visibility: 'visible'
      });
    };

    const rafId = window.requestAnimationFrame(updateMenuPosition);
    window.addEventListener('resize', updateMenuPosition);
    window.addEventListener('scroll', updateMenuPosition, true);
    window.visualViewport?.addEventListener('resize', updateMenuPosition);
    window.visualViewport?.addEventListener('scroll', updateMenuPosition);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updateMenuPosition);
      window.removeEventListener('scroll', updateMenuPosition, true);
      window.visualViewport?.removeEventListener('resize', updateMenuPosition);
      window.visualViewport?.removeEventListener('scroll', updateMenuPosition);
    };
  }, [open, menuSide]);

  return (
    <div className={joinClassName('message-actions', menuSide === 'left' && 'menu-left', menuSide === 'right' && 'menu-right')} ref={rootRef}>
      <button
        type="button"
        className="message-menu-button"
        onClick={() =>
          setOpen((current) => {
            const next = !current;
            if (next) setMenuStyle(null);
            return next;
          })
        }
        aria-label={`Open actions for message from ${message.senderName}`}
        aria-expanded={open}
      >
        ⋯
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              className="message-menu floating"
              role="menu"
              aria-label="Message actions"
              style={menuStyle || { visibility: 'hidden' }}
            >
              <button
                type="button"
                className="message-menu-item"
                onClick={() => {
                  onReply(message);
                  setOpen(false);
                  setMenuStyle(null);
                }}
              >
                Reply
              </button>
              <div className="message-menu-reactions" aria-label="Quick reactions">
                {MESSAGE_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className="message-reaction-button"
                    onClick={() => {
                      onReact(message, emoji);
                      setOpen(false);
                      setMenuStyle(null);
                    }}
                    aria-label={`React with ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              {canDelete ? (
                <button
                  type="button"
                  className="message-menu-item danger"
                  onClick={() => {
                    onDelete(message);
                    setOpen(false);
                    setMenuStyle(null);
                  }}
                >
                  Delete
                </button>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

function VoiceMessage({ message, mine, onReply, onReact, onDelete, currentClientId }) {
  const [url, setUrl] = useState('');

  useEffect(() => {
    const binary = Uint8Array.from(atob(message.audioBase64), (char) => char.charCodeAt(0));
    const blob = new Blob([binary], { type: message.mimeType || 'audio/webm' });
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);

    return () => URL.revokeObjectURL(objectUrl);
  }, [message.audioBase64, message.mimeType]);

  return (
    <div className={joinClassName('message voice-message', mine && 'mine')}>
      <div className="message-topline">
        <div className="message-meta">
          <span>{message.senderName}</span>
          <span>{formatTime(message.createdAt)}</span>
        </div>
        <MessageActions
          message={message}
          onReply={onReply}
          onReact={onReact}
          onDelete={onDelete}
          canDelete={mine}
          menuSide={mine ? 'left' : 'right'}
        />
      </div>
      <ReplyPreview replyTo={message.replyTo} />
      <div className="voice-card">
        <div className="voice-bars" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
        <audio controls src={url} />
      </div>
      <ReactionRow reactions={message.reactions} currentClientId={currentClientId} />
    </div>
  );
}

function FileMessage({ message, mine, onReply, onReact, onDelete, currentClientId }) {
  const attachment = message.attachment;
  const hasText = Boolean(message.text?.trim());
  const isImage = isImageAttachment(attachment);
  const isPdf = isPdfAttachment(attachment);

  return (
    <div className={joinClassName('message file-message', mine && 'mine')}>
      <div className="message-topline">
        <div className="message-meta">
          <span>{message.senderName}</span>
          <span>{formatTime(message.createdAt)}</span>
        </div>
        <MessageActions
          message={message}
          onReply={onReply}
          onReact={onReact}
          onDelete={onDelete}
          canDelete={mine}
          menuSide={mine ? 'left' : 'right'}
        />
      </div>
      <ReplyPreview replyTo={message.replyTo} />
      {hasText ? <div className="bubble">{message.text}</div> : null}
      <div className="attachment-card">
        {isImage ? (
          <a href={attachment.url} target="_blank" rel="noreferrer" className="attachment-media-link" aria-label={`Open ${attachment.name}`}>
            <img className="attachment-image" src={attachment.url} alt={attachment.name} />
          </a>
        ) : isPdf ? (
          <a href={attachment.url} target="_blank" rel="noreferrer" className="attachment-pdf">
            <span className="attachment-icon" aria-hidden="true">
              PDF
            </span>
            <span className="attachment-copy">
              <strong>{attachment.name}</strong>
              <span>{formatFileSize(attachment.size)}</span>
            </span>
          </a>
        ) : (
          <a href={attachment.url} download={attachment.name} className="attachment-file">
            <span className="attachment-icon" aria-hidden="true">
              FILE
            </span>
            <span className="attachment-copy">
              <strong>{attachment.name}</strong>
              <span>{formatFileSize(attachment.size)}</span>
            </span>
          </a>
        )}
      </div>
      <ReactionRow reactions={message.reactions} currentClientId={currentClientId} />
    </div>
  );
}

function TextMessage({ message, mine, onReply, onReact, onDelete, currentClientId }) {
  return (
    <div className={joinClassName('message', mine && 'mine')}>
      <div className="message-topline">
        <div className="message-meta">
          <span>{message.senderName}</span>
          <span>{formatTime(message.createdAt)}</span>
        </div>
        <MessageActions
          message={message}
          onReply={onReply}
          onReact={onReact}
          onDelete={onDelete}
          canDelete={mine}
          menuSide={mine ? 'left' : 'right'}
        />
      </div>
      <ReplyPreview replyTo={message.replyTo} />
      <div className="bubble">{message.text}</div>
      <ReactionRow reactions={message.reactions} currentClientId={currentClientId} />
    </div>
  );
}

function SystemEvent({ event }) {
  return (
    <div className="system-event">
      <span>{event.text}</span>
      <span>{formatTime(event.createdAt)}</span>
    </div>
  );
}

export default function App() {
  const socketRef = useRef(null);
  const messagesEndRef = useRef(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const emojiPopoverRef = useRef(null);
  const emojiButtonRef = useRef(null);
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);
  const startedAtRef = useRef(0);
  const attachmentBytesRef = useRef(null);
  const clientIdRef = useRef(
    (() => {
      const stored = localStorage.getItem('private-chat-client-id');
      if (stored) return stored;
      const generated = globalThis.crypto?.randomUUID?.() || `client-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      localStorage.setItem('private-chat-client-id', generated);
      return generated;
    })()
  );

  const [name, setName] = useState(() => localStorage.getItem('private-chat-name') || '');
  const [draft, setDraft] = useState('');
  const [messages, setMessages] = useState([]);
  const [status, setStatus] = useState('Connecting...');
  const [error, setError] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [isEmojiOpen, setIsEmojiOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState(null);
  const [pendingAttachment, setPendingAttachment] = useState(null);
  const [hasConfirmedName, setHasConfirmedName] = useState(() =>
    Boolean(localStorage.getItem('private-chat-name')?.trim())
  );
  const replyTargetRef = useRef(null);
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window === 'undefined' ? 0 : Math.round(window.visualViewport?.height || window.innerHeight)
  );

  useEffect(() => {
    if (!hasConfirmedName) return undefined;

    const socket = io(window.location.origin, {
      transports: ['polling', 'websocket']
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      setIsConnected(true);
      setStatus('Live');
      socket.emit('profile:update', { name, clientId: clientIdRef.current });
    });

    socket.on('disconnect', () => {
      setIsConnected(false);
      setStatus('Disconnected');
    });

    socket.on('chat:history', (history) => {
      setMessages(history);
    });

    socket.on('chat:message', (message) => {
      setMessages((current) => [...current, message]);
    });

    socket.on('chat:message:update', (message) => {
      setMessages((current) => current.map((item) => (item.id === message.id ? { ...item, ...message } : item)));
    });

    socket.on('chat:deleted', ({ id }) => {
      setMessages((current) => current.filter((item) => item.id !== id));
      if (replyTargetRef.current?.id === id) {
        replyTargetRef.current = null;
        setReplyTarget(null);
      }
    });

    socket.on('system:event', (event) => {
      setMessages((current) => [...current, { ...event, type: 'system' }]);
    });

    socket.on('connect_error', () => {
      setError('Connection failed. Check the server URL and reload.');
      setStatus('Offline');
    });

    socket.on('chat:action:denied', (payload = {}) => {
      if (payload.reason === 'file_too_large') {
        setError(`That file is too large. The limit is ${formatFileSize(payload.maxBytes || 0)}.`);
        return;
      }

      if (payload.reason === 'attachment_failed') {
        setError(payload.message || 'Failed to send the file.');
        return;
      }

      setError('That action was denied by the server.');
    });

    return () => {
      socket.close();
    };
  }, [hasConfirmedName]);

  useEffect(() => {
    const updateViewportHeight = () => {
      const nextHeight = Math.round(window.visualViewport?.height || window.innerHeight);
      setViewportHeight(nextHeight);
      document.documentElement.style.setProperty('--app-viewport-height', `${nextHeight}px`);
    };

    updateViewportHeight();
    window.addEventListener('resize', updateViewportHeight);
    window.visualViewport?.addEventListener('resize', updateViewportHeight);
    window.visualViewport?.addEventListener('scroll', updateViewportHeight);

    return () => {
      window.removeEventListener('resize', updateViewportHeight);
      window.visualViewport?.removeEventListener('resize', updateViewportHeight);
      window.visualViewport?.removeEventListener('scroll', updateViewportHeight);
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    replyTargetRef.current = replyTarget;
  }, [replyTarget]);

  useEffect(() => {
    return () => {
      attachmentBytesRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onPointerDown = (event) => {
      if (!isEmojiOpen) return;
      const target = event.target;
      if (emojiPopoverRef.current?.contains(target) || emojiButtonRef.current?.contains(target)) return;
      setIsEmojiOpen(false);
    };

    const onEscape = (event) => {
      if (event.key === 'Escape') setIsEmojiOpen(false);
    };

    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onEscape);
    };
  }, [isEmojiOpen]);

  const clearPendingAttachment = () => {
    attachmentBytesRef.current = null;
    setPendingAttachment(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleAttachmentPick = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (file.size > 25 * 1024 * 1024) {
      setError(`That file is too large. The limit is ${formatFileSize(25 * 1024 * 1024)}.`);
      event.target.value = '';
      return;
    }

    setError('');
    try {
      const data = await file.arrayBuffer();
      attachmentBytesRef.current = {
        data,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size
      };
      setPendingAttachment({
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size
      });
    } catch {
      setError('Failed to read that file.');
      event.target.value = '';
      attachmentBytesRef.current = null;
      setPendingAttachment(null);
    }
  };

  const sendMessage = () => {
    const text = draft.trim();
    const attachment = attachmentBytesRef.current;
    if (!text && !attachment) return;

    socketRef.current?.emit('chat:message', {
      text,
      clientId: clientIdRef.current,
      replyToId: replyTargetRef.current?.id || null,
      attachment
    });
    setDraft('');
    setIsEmojiOpen(false);
    clearPendingAttachment();
    replyTargetRef.current = null;
    setReplyTarget(null);
  };

  const sendVoiceMessage = (audio, mimeType, duration) => {
    socketRef.current?.emit('chat:voice', {
      audio,
      mimeType,
      duration,
      replyToId: replyTargetRef.current?.id || null
    });
    replyTargetRef.current = null;
    setReplyTarget(null);
  };

  const insertEmoji = (emoji) => {
    const textarea = textareaRef.current;
    if (!textarea) {
      setDraft((current) => `${current}${emoji}`);
      setIsEmojiOpen(false);
      return;
    }

    const start = textarea.selectionStart ?? draft.length;
    const end = textarea.selectionEnd ?? draft.length;
    const nextValue = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`;
    setDraft(nextValue);

    requestAnimationFrame(() => {
      const cursor = start + emoji.length;
      textarea.focus();
      textarea.setSelectionRange(cursor, cursor);
    });
    setIsEmojiOpen(false);
  };

  const startRecording = async () => {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      startedAtRef.current = Date.now();

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onstop = async () => {
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        const buffer = await blob.arrayBuffer();
        sendVoiceMessage(buffer, blob.type, Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
        stream.getTracks().forEach((track) => track.stop());
        chunksRef.current = [];
      };

      recorder.start();
      recorderRef.current = recorder;
      setIsRecording(true);
    } catch (err) {
      setError('Microphone access is required to record voice notes.');
    }
  };

  const stopRecording = () => {
    recorderRef.current?.state === 'recording' && recorderRef.current.stop();
    recorderRef.current = null;
    setIsRecording(false);
  };

  const onSubmit = (event) => {
    event.preventDefault();
    sendMessage();
  };

  const handleNameSubmit = (event) => {
    event.preventDefault();
    const nextName = name.trim();
    if (!nextName) return;

    localStorage.setItem('private-chat-name', nextName);
    setName(nextName);
    setHasConfirmedName(true);
  };

  const handleReply = (message) => {
    setReplyTarget(message);
    replyTargetRef.current = message;
    setIsEmojiOpen(false);
    textareaRef.current?.focus();
  };

  const handleReact = (message, emoji) => {
    socketRef.current?.emit('chat:react', {
      messageId: message.id,
      emoji
    });
  };

  const handleDelete = (message) => {
    socketRef.current?.emit('chat:delete', {
      messageId: message.id
    });
  };

  if (!hasConfirmedName) {
    return (
      <main className="name-gate">
        <div className="ambient ambient-one" />
        <div className="ambient ambient-two" />
        <section className="name-gate-card">
          <div className="name-gate-copy">
            <div className="name-gate-eyebrow">Private chat</div>
            <h1>Pick your chat name</h1>
            <p>This name is saved on this device so you only enter it once.</p>
          </div>
          <form className="name-gate-form" onSubmit={handleNameSubmit}>
            <label className="name-gate-field">
              <span className="name-field-label">Your name</span>
              <input
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Enter your name"
                autoComplete="nickname"
                inputMode="text"
                autoFocus
              />
            </label>
            <button type="submit" className="name-gate-button">
              Continue
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />
      <section className="app-card" style={viewportHeight ? { '--app-viewport-height': `${viewportHeight}px` } : undefined}>
        <header className="topbar">
          <h1>Private chat</h1>
          <div className={joinClassName('status-chip', isConnected && 'live')}>{status}</div>
        </header>

        {error ? <div className="error-banner">{error}</div> : null}

        <div className="chat-board">
          <div className="message-stack">
            {messages.map((message) => {
              if (message.type === 'system') return <SystemEvent key={message.id} event={message} />;
              const mine = message.senderId === clientIdRef.current;
              if (message.type === 'voice') {
                return (
                  <VoiceMessage
                    key={message.id}
                    message={message}
                    mine={mine}
                    currentClientId={clientIdRef.current}
                    onReply={handleReply}
                    onReact={handleReact}
                    onDelete={handleDelete}
                  />
                );
              }
              if (message.type === 'file') {
                return (
                  <FileMessage
                    key={message.id}
                    message={message}
                    mine={mine}
                    currentClientId={clientIdRef.current}
                    onReply={handleReply}
                    onReact={handleReact}
                    onDelete={handleDelete}
                  />
                );
              }
              return (
                <TextMessage
                  key={message.id}
                  message={message}
                  mine={mine}
                  currentClientId={clientIdRef.current}
                  onReply={handleReply}
                  onReact={handleReact}
                  onDelete={handleDelete}
                />
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        </div>

        <form className="composer" onSubmit={onSubmit}>
          {replyTarget ? (
            <div className="reply-banner">
              <div>
                <span className="reply-banner-label">Replying to {replyTarget.senderName}</span>
                <span className="reply-banner-text">
                  {replyTarget.type === 'voice'
                    ? 'Voice note'
                    : replyTarget.type === 'file'
                      ? replyTarget.text || replyTarget.attachment?.name || 'File'
                      : replyTarget.text}
                </span>
              </div>
              <button
                type="button"
                className="reply-cancel"
                onClick={() => {
                  replyTargetRef.current = null;
                  setReplyTarget(null);
                }}
                aria-label="Cancel reply"
              >
                ×
              </button>
            </div>
          ) : null}

          {pendingAttachment ? (
            <div className="attachment-queue">
              <div className="attachment-queue-copy">
                <span className="attachment-queue-label">Attached file</span>
                <strong>{pendingAttachment.name}</strong>
                <span>{formatFileSize(pendingAttachment.size)}</span>
              </div>
              <button type="button" className="attachment-remove" onClick={clearPendingAttachment} aria-label="Remove attachment">
                ×
              </button>
            </div>
          ) : null}

          <div className="voice-panel">
            <button
              type="button"
              className={joinClassName('voice-button', isRecording && 'active')}
              onClick={isRecording ? stopRecording : startRecording}
            >
              <span className="voice-icon" aria-hidden="true" />
              {isRecording ? 'Stop voice note' : 'Record voice note'}
            </button>
            <div className="voice-hint">
              {isRecording ? 'Recording audio...' : 'Hold it simple: text or a quick voice note.'}
            </div>
          </div>

          <div className="composer-row">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Write a message..."
              rows={1}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  sendMessage();
                }
              }}
            />
            <div className="composer-actions">
              <button
                type="button"
                className="attachment-launcher"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Attach a file"
              >
                <span aria-hidden="true">＋</span>
              </button>
              <button
                type="submit"
                className="composer-send-button"
                aria-label="Send message"
              >
                <span aria-hidden="true">➤</span>
              </button>
              <div className="emoji-picker">
                <button
                  ref={emojiButtonRef}
                  type="button"
                  className="emoji-launcher"
                  onClick={() => setIsEmojiOpen((current) => !current)}
                  aria-expanded={isEmojiOpen}
                  aria-haspopup="dialog"
                  aria-label="Choose emoji"
                >
                  <span aria-hidden="true">🙂</span>
                </button>
                {isEmojiOpen ? (
                  <div className="emoji-popover" ref={emojiPopoverRef} role="dialog" aria-label="Emoji picker">
                    <Suspense
                      fallback={
                        <div className="emoji-loading" role="status" aria-live="polite">
                          Loading emojis...
                        </div>
                      }
                    >
                      <EmojiPicker
                        onEmojiClick={(emojiData) => insertEmoji(emojiData.emoji)}
                        theme="dark"
                        emojiStyle="apple"
                        lazyLoadEmojis
                        previewConfig={{ showPreview: false }}
                        searchDisabled={false}
                        skinTonesDisabled={false}
                        autoFocusSearch={false}
                        width="100%"
                        height={360}
                      />
                    </Suspense>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <input ref={fileInputRef} type="file" className="hidden-file-input" onChange={handleAttachmentPick} />
        </form>
      </section>
    </main>
  );
}
