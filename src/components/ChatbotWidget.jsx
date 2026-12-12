import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n.jsx';

const STARTER_KEYS = [
  'chat.q.track',
  'chat.q.pat',
  'chat.q.register',
  'chat.q.temps',
];

/** Send the conversation to the backend chatbot route. The provider API key
 *  stays on the server — the browser only ever talks to /api/chat. The active
 *  UI language is passed along so the assistant replies in the same language. */
async function askChatbot(message, history, lang) {
  const resp = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, history, lang }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data?.error || `chat failed (${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return data.reply;
}

function ChatIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H9.6L5.3 20.2A1 1 0 0 1 3.6 19.4l.01-.44.06-1.3.03-1.2A2.5 2.5 0 0 1 4 5.5Z"
        fill="currentColor" opacity=".16" />
      <path d="M6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H9.6l-4.3 3.7a1 1 0 0 1-1.7-.8l.1-2.9A2.5 2.5 0 0 1 4 13.5v-8A2.5 2.5 0 0 1 6.5 3Z"
        stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M8 8.5h8M8 12h5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

export default function ChatbotWidget() {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([{ role: 'assistant', content: t('chat.greeting') }]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const toggleRef = useRef(null);
  const drawerId = 'chatw-drawer';

  // Re-greet in the active language when the user switches locales (keeps any
  // real conversation; only the greeting line is refreshed). Depends on t (not
  // just lang) so lazy-loaded locales refresh the greeting once they arrive.
  useEffect(() => {
    setMessages(prev => (prev.length === 1 && prev[0].role === 'assistant'
      ? [{ role: 'assistant', content: t('chat.greeting') }]
      : prev));
  }, [t]);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, open, busy]);

  const close = () => {
    setOpen(false);
    setError(null);
    toggleRef.current?.focus();
  };

  // Escape closes the drawer from anywhere on the page while it is open,
  // even if focus has moved outside it (e.g. after a starter chip unmounts).
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const send = async (text) => {
    const message = String(text || '').trim();
    if (!message || busy) return;
    setError(null);
    // Bounded conversation history for context (never includes the greeting).
    const history = messages.slice(-20).map(m => ({ role: m.role, content: m.content }));
    setMessages(prev => [...prev, { role: 'user', content: message }]);
    setInput('');
    setBusy(true);
    try {
      const reply = await askChatbot(message, history, lang);
      setMessages(prev => [...prev, { role: 'assistant', content: reply }]);
    } catch (e) {
      setError(e.status === 429
        ? t('chat.errRateLimited')
        : (e.message || t('chat.errUnreachable')));
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  return (
    <>
      <button
        ref={toggleRef}
        type="button"
        className="chatw-toggle"
        data-testid="chatw-toggle"
        aria-expanded={open}
        aria-controls={drawerId}
        aria-label={open ? t('chat.closeLabel') : t('chat.openLabel')}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <ChatIcon />
        <span className="chatw-toggle-label">{t('chat.toggleLabel')}</span>
      </button>

      {open && (
        <section
          id={drawerId}
          className="chatw-drawer"
          role="dialog"
          aria-label={t('chat.drawerLabel')}
        >
          <header className="chatw-head">
            <div className="chatw-head-copy">
              <strong>sample_setu · {t('chat.headTitle')}</strong>
              <span>{t('chat.headSub')}</span>
            </div>
            <button type="button" className="chatw-close" aria-label={t('chat.closeLabel')} onClick={close}>×</button>
          </header>

          <div className="chatw-list" ref={listRef} data-testid="chatw-messages" tabIndex="-1">
            {messages.map((m, i) => (
              <div key={i} className={`chatw-msg chatw-${m.role}`}>{m.content}</div>
            ))}
            {busy && <div className="chatw-msg chatw-assistant chatw-typing" data-testid="chatw-typing">{t('chat.thinking')}</div>}
            {messages.length <= 1 && !busy && (
              <div className="chatw-chips" role="group" aria-label={t('chat.chipsAria')}>
                {STARTER_KEYS.map(k => (
                  <button key={k} type="button" className="chatw-chip" onClick={() => send(t(k))}>{t(k)}</button>
                ))}
              </div>
            )}
          </div>

          <div aria-live="polite" role="status">
            {error && <div className="chatw-error" data-testid="chatw-error">{error}</div>}
            {busy && <span className="visually-hidden">{t('chat.ariaReplying')}</span>}
          </div>

          <form className="chatw-form" onSubmit={e => { e.preventDefault(); send(input); }}>
            <label className="visually-hidden" htmlFor="chatw-input">{t('chat.inputLabel')}</label>
            <input
              id="chatw-input"
              ref={inputRef}
              value={input}
              onChange={e => setInput(e.target.value)}
              placeholder={t('chat.placeholder')}
              autoComplete="off"
              disabled={busy}
              maxLength={2000}
              data-testid="chatw-input"
            />
            <button type="submit" className="btn btn-teal btn-sm chatw-send" disabled={busy || !input.trim()} data-testid="chatw-send">
              {busy ? '…' : t('chat.send')}
            </button>
          </form>
          <p className="chatw-foot">{t('chat.footNote')}</p>
        </section>
      )}
    </>
  );
}
