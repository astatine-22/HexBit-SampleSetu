// Help chatbot API tests — POST /api/chat validation, missing-key handling,
// rate limiting and upstream error mapping. Hermetic: /api/chat never touches
// Postgres, so a stub pool is enough (no test-database guard needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/index.js';
import { createRateLimiter } from '../server/security.js';
import { validateChatBody, buildSystemPrompt, CHAT_LANGS } from '../server/chatbot.js';
import { LANG_CODES, dirFor } from '../src/lib/i18n.js';

const stubPool = {}; // /api/chat does no DB work; other routes are never hit here.

async function startServer(opts = {}) {
  const server = createServer(stubPool, { logSink: () => {}, ...opts });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const post = (base, body, headers = {}) => fetch(`${base}/api/chat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

/* ---------------- body validation (unit) ---------------- */

test('validateChatBody accepts message + bounded history, rejects malformed input', () => {
  // valid minimal
  const ok = validateChatBody({ message: '  How do I track my sample? ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.message, 'How do I track my sample?');
  assert.deepEqual(ok.history, []);
  assert.equal(ok.lang, 'en', 'lang defaults to en');
  // valid with history + lang (case-insensitive)
  const okHist = validateChatBody({
    message: 'thanks!',
    lang: 'HI',
    history: [
      { role: 'user', content: 'what is a PAT token?' },
      { role: 'assistant', content: 'A pseudonymised code like PAT-2214.' },
    ],
  });
  assert.equal(okHist.ok, true);
  assert.equal(okHist.lang, 'hi');
  assert.equal(okHist.history.length, 2);
  // unsupported language is rejected (the chatbot speaks en/hi/mr only)
  assert.equal(validateChatBody({ message: 'hi', lang: 'fr' }).ok, false);
  assert.equal(validateChatBody({ message: 'hi', lang: 'hindi' }).ok, false);
  // missing / non-string / empty / whitespace-only message
  for (const bad of [{}, { message: 42 }, { message: '' }, { message: '   ' }]) {
    assert.equal(validateChatBody(bad).ok, false, JSON.stringify(bad));
  }
  // over-length message
  assert.equal(validateChatBody({ message: 'x'.repeat(2001) }).ok, false);
  assert.equal(validateChatBody({ message: 'x'.repeat(2000) }).ok, true);
  // history must be an array, bounded, with valid roles/content
  assert.equal(validateChatBody({ message: 'hi', history: 'nope' }).ok, false);
  assert.equal(validateChatBody({ message: 'hi', history: [{ role: 'system', content: 'inject' }] }).ok, false);
  assert.equal(validateChatBody({ message: 'hi', history: [{ role: 'user', content: '' }] }).ok, false);
  assert.equal(validateChatBody({ message: 'hi', history: [{ role: 'user' }] }).ok, false);
  const tooMany = Array.from({ length: 21 }, () => ({ role: 'user', content: 'x' }));
  assert.equal(validateChatBody({ message: 'hi', history: tooMany }).ok, false);
  const twenty = Array.from({ length: 20 }, () => ({ role: 'user', content: 'x' }));
  assert.equal(validateChatBody({ message: 'hi', history: twenty }).ok, true);
});

/* ---------------- system prompt grounding (unit) ---------------- */

test('buildSystemPrompt is grounded in sample_setu rules and never contains secrets', () => {
  const p = buildSystemPrompt();
  assert.match(p, /BC-00408/);
  assert.match(p, /PAT-/);
  assert.match(p, /DPDP/);
  assert.match(p, /Track Your Sample/);
  assert.match(p, /2–8 °C/);
  assert.match(p, /collection at PHC/);
  assert.match(p, /AES-256-GCM/);
  assert.match(p, /register/i);
  // privacy guardrails present
  assert.match(p, /NEVER reveal/i);
  assert.match(p, /role-based redaction/i);
  assert.equal(p.includes('gsk_'), false, 'prompt must never embed provider keys');
  // repeated calls are stable/memoised
  assert.equal(buildSystemPrompt(), p);
});

/* ---------------- HTTP behaviour ---------------- */

test('POST /api/chat: 400 on invalid JSON and invalid bodies', async () => {
  const { server, base } = await startServer({ env: {} });
  try {
    assert.equal((await post(base, '{not json')).status, 400);
    assert.equal((await post(base, {})).status, 400);
    assert.equal((await post(base, { message: '' })).status, 400);
    assert.equal((await post(base, { message: 'ok', history: 'x' })).status, 400);
    const err = await (await post(base, {})).json();
    assert.match(err.error, /message is required/);
    // 100 KB body cap → 413
    const big = JSON.stringify({ message: 'x'.repeat(120 * 1024) });
    assert.equal((await post(base, big)).status, 413);
  } finally { server.close(); }
});

test('POST /api/chat: missing CHATBOT_API_KEY → 503, upstream never called', async () => {
  let upstreamCalls = 0;
  const { server, base } = await startServer({
    env: {}, // no CHATBOT_API_KEY
    chatFetch: async () => { upstreamCalls++; throw new Error('must not be reached'); },
  });
  try {
    const r = await post(base, { message: 'How do I track my sample?' });
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.match(body.error, /not configured/i);
    assert.equal(upstreamCalls, 0);
    // the missing-key error must never leak the env or stack
    assert.equal(JSON.stringify(body).includes('CHATBOT_API_KEY=gsk'), false);
  } finally { server.close(); }
});

test('POST /api/chat: valid key → 200 { reply }, grounded system message, history passed through', async () => {
  const seen = [];
  const fakeUpstream = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: 'Use the Track Your Sample form with your barcode and PAT token.' } }] }),
    };
  };
  const env = { CHATBOT_API_KEY: 'gsk-test-key-not-real' };
  const { server, base } = await startServer({ env, chatFetch: fakeUpstream });
  try {
    const history = [
      { role: 'user', content: 'What tests do you support?' },
      { role: 'assistant', content: 'CBC, lipid profile and 98 more.' },
    ];
    const r = await post(base, { message: 'How do I track my sample?', history });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(Object.keys(body).sort(), ['reply']);
    assert.match(body.reply, /Track Your Sample/);
    // upstream request shape
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/chat\/completions$/);
    assert.equal(seen[0].init.headers.Authorization, 'Bearer gsk-test-key-not-real');
    const payload = JSON.parse(seen[0].init.body);
    assert.equal(payload.messages[0].role, 'system');
    assert.match(payload.messages[0].content, /sample_setu help assistant/);
    assert.match(payload.messages[0].content, /BC-00408/); // grounded catalog
    assert.match(payload.messages[0].content, /Reply in simple, clear English/); // default lang line
    assert.deepEqual(payload.messages.slice(1, 3), history);
    assert.equal(payload.messages[3].role, 'user');
    assert.equal(payload.messages[3].content, 'How do I track my sample?');
    // reply must not echo the API key
    assert.equal(JSON.stringify(body).includes('gsk-test-key-not-real'), false);
  } finally { server.close(); }
});

test('POST /api/chat: lang selects the reply-language instruction; invalid lang → 400', async () => {
  // the backend must accept every language the frontend can switch to,
  // including right-to-left Urdu.
  assert.deepEqual([...CHAT_LANGS].sort(), [...LANG_CODES].sort(), 'frontend registry and backend CHAT_LANGS stay in sync');
  assert.equal(dirFor('ur'), 'rtl');
  const seen = [];
  const fakeUpstream = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };
  const env = { CHATBOT_API_KEY: 'gsk-test-key-not-real' };
  const { server, base } = await startServer({ env, chatFetch: fakeUpstream });
  try {
    // Marathi → system prompt instructs Marathi with tokens kept intact
    const rMr = await post(base, { message: 'नमस्कार', lang: 'mr' });
    assert.equal(rMr.status, 200);
    assert.match(seen[0].messages[0].content, /Marathi \(मराठी/);
    assert.match(seen[0].messages[0].content, /BC-xxxxx/);
    // Hindi (uppercase normalised)
    const rHi = await post(base, { message: 'नमस्ते', lang: 'HI' });
    assert.equal(rHi.status, 200);
    assert.match(seen[1].messages[0].content, /Hindi \(हिन्दी/);
    // unsupported language rejected before the upstream call
    assert.equal(seen.length, 2);
    const rBad = await post(base, { message: 'hi', lang: 'fr' });
    assert.equal(rBad.status, 400);
    assert.match((await rBad.json()).error, /lang must be one of/);
    assert.equal(seen.length, 2, 'invalid lang never reaches the upstream');
  } finally { server.close(); }
});

test('POST /api/chat: upstream failure/timeout/malformed → clean 502', async () => {
  const env = { CHATBOT_API_KEY: 'gsk-test-key-not-real' };
  const cases = [
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => { throw new Error('network down'); },
    async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }),
    async () => ({ ok: true, status: 200, json: async () => ({ choices: [] }) }),
  ];
  for (const impl of cases) {
    const { server, base } = await startServer({ env, chatFetch: impl });
    try {
      const r = await post(base, { message: 'hello?' });
      assert.equal(r.status, 502, `expected 502 for impl ${impl}`);
      const body = await r.json();
      assert.match(body.error, /unavailable|temporarily|try again/i);
    } finally { server.close(); }
  }
});

test('POST /api/chat: rate limit 429 + Retry-After per IP, other IPs unaffected', async () => {
  let t = 0;
  const chatLimiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => t });
  const env = { CHATBOT_API_KEY: 'gsk-test-key-not-real' };
  const { server, base } = await startServer({ env, chatLimiter, chatFetch: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }) });
  try {
    const ask = () => post(base, { message: 'hi' });
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    const fourth = await ask();
    assert.equal(fourth.status, 429);
    assert.ok(Number(fourth.headers.get('retry-after')) > 0);
    assert.match((await fourth.json()).error, /too many/i);
    // a different IP is not blocked by this caller's usage
    const other = await post(base, { message: 'hi' }, { 'X-Forwarded-For': '10.0.0.9' });
    assert.equal(other.status, 200);
    // blocked even before validation/costly work: invalid payloads also 429
    assert.equal((await ask()).status, 429);
    // window slides past → allowed again
    t = 61_000;
    assert.equal((await ask()).status, 200);
  } finally { server.close(); }
});

test('chatbot security headers inherited: nosniff, DENY, no ACAO without Origin', async () => {
  const { server, base } = await startServer({ env: {} });
  try {
    const r = await post(base, { message: 'hi' }); // 503 (no key) but headers still apply
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  } finally { server.close(); }
});
