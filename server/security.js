// Security primitives — node:crypto + in-memory Maps only (no Express/Helmet).
// Rate limiting is a sliding window (timestamps array) with injectable clock so
// tests are deterministic. Webhook signatures are HMAC-SHA256 over the RAW body.
import { createHmac, timingSafeEqual } from 'node:crypto';

/* ---------------- startup config validation ---------------- */
export const DEV_SECRET_MARKERS = [
  'sample_setu-dev-jwt-secret-change-in-production',
  'sample_setu-dev-pii-key-change-in-production',
  'sample_setu-dev-sms-webhook-secret',
  'change-me', 'changeme', 'secret', 'demo',
];

/** Throws (fail-fast) when NODE_ENV=production and secrets are missing/short/default.
 *  Returns { ok, problems } in all other environments. */
export function assertProductionConfig(env = process.env) {
  const problems = [];
  const prod = env.NODE_ENV === 'production';
  const check = (name, value, minLen, isHex) => {
    if (!value) { problems.push(`${name} is required`); return; }
    if (isHex ? !/^[0-9a-fA-F]+$/.test(value) : value.length < minLen) {
      problems.push(`${name} must be ${isHex ? 'hex' : `at least ${minLen} chars`}`); return;
    }
    if (isHex ? value.length / 2 < minLen : false) problems.push(`${name} must be at least ${minLen} bytes of hex`);
    const lower = String(value).toLowerCase();
    if (DEV_SECRET_MARKERS.some(m => lower.includes(m))) problems.push(`${name} must not be a dev/demo default`);
  };
  check('JWT_SECRET', env.JWT_SECRET, 32, false);
  check('PII_ENCRYPTION_KEY', env.PII_ENCRYPTION_KEY, 32, true);
  if (prod && problems.length) {
    const err = new Error(`Insecure production configuration:\n - ${problems.join('\n - ')}`);
    err.code = 'INSECURE_CONFIG';
    throw err;
  }
  return { ok: problems.length === 0, problems };
}

/* ---------------- sliding-window rate limiter ---------------- */
export function createRateLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map(); // key -> number[] timestamps
  return {
    /** Record an attempt; returns { allowed, remaining, retryAfterSec }. */
    hit(key) {
      const t = now();
      const arr = (hits.get(key) || []).filter(ts => t - ts < windowMs);
      if (arr.length >= limit) {
        const retryAfterSec = Math.max(1, Math.ceil((windowMs - (t - arr[0])) / 1000));
        hits.set(key, arr);
        return { allowed: false, remaining: 0, retryAfterSec };
      }
      arr.push(t);
      hits.set(key, arr);
      return { allowed: true, remaining: limit - arr.length, retryAfterSec: 0 };
    },
    /** Non-consuming check (for tests/diagnostics). */
    peek(key) {
      const t = now();
      return (hits.get(key) || []).filter(ts => t - ts < windowMs).length;
    },
    reset(key) { if (key === undefined) hits.clear(); else hits.delete(key); },
    get size() { return hits.size; },
  };
}

/* ---------------- pathologist 2FA brute-force lockout ---------------- */
export function createTwoFaLockout({ maxFailures = 5, windowMs = 10 * 60_000, now = () => Date.now() } = {}) {
  const state = new Map(); // user_id -> { failures, firstAt, lockedUntil }
  return {
    /** true when the user is currently locked out. */
    isLocked(userId) {
      const s = state.get(userId);
      if (!s) return false;
      const t = now();
      if (s.lockedUntil && t < s.lockedUntil) return true;
      if (s.lockedUntil && t >= s.lockedUntil) { state.delete(userId); return false; }
      if (t - s.firstAt >= windowMs) { state.delete(userId); return false; }
      return false;
    },
    /** Record a failed 2FA attempt; returns { locked, retryAfterSec }. */
    fail(userId) {
      const t = now();
      let s = state.get(userId);
      if (!s || (s.lockedUntil && t >= s.lockedUntil) || (!s.lockedUntil && t - s.firstAt >= windowMs)) s = { failures: 0, firstAt: t, lockedUntil: 0 };
      s.failures += 1;
      if (s.failures >= maxFailures) {
        s.lockedUntil = t + windowMs;
        state.set(userId, s);
        return { locked: true, retryAfterSec: Math.ceil(windowMs / 1000) };
      }
      state.set(userId, s);
      return { locked: false, retryAfterSec: 0, remaining: maxFailures - s.failures };
    },
    succeed(userId) { state.delete(userId); },
    reset() { state.clear(); },
  };
}

/* ---------------- webhook signature verification ---------------- */
export const DEV_SMS_WEBHOOK_SECRET = 'sample_setu-dev-sms-webhook-secret';

function safeEqualStr(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Twilio-style: base64 HMAC-SHA1 over url + sorted params (auth token as key). */
export function twilioSignature(authToken, url, params) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return createHmac('sha1', authToken).update(data).digest('base64');
}

/** Verify the inbound SMS webhook. Returns { ok, reason }.
 *  Priority: TWILIO_AUTH_TOKEN → X-Twilio-Signature; else SMS_WEBHOOK_SECRET →
 *  X-Webhook-Signature (hex or sha256=<hex>) / X-Webhook-Secret (shared secret). */
export function verifySmsWebhook({ headers, rawBody, url, params, env = process.env }) {
  const h = k => headers[k] || headers[k.toLowerCase()] || headers[k.toUpperCase()];
  if (env.TWILIO_AUTH_TOKEN) {
    const got = h('x-twilio-signature');
    if (!got) return { ok: false, reason: 'missing X-Twilio-Signature' };
    return safeEqualStr(got, twilioSignature(env.TWILIO_AUTH_TOKEN, url, params || {}))
      ? { ok: true, scheme: 'twilio' } : { ok: false, reason: 'invalid X-Twilio-Signature' };
  }
  const secret = env.SMS_WEBHOOK_SECRET || (env.NODE_ENV === 'production' ? null : DEV_SMS_WEBHOOK_SECRET);
  if (!secret) return { ok: false, reason: 'webhook secret not configured' };
  const provided = h('x-webhook-signature');
  if (provided) {
    const hex = String(provided).replace(/^sha256=/, '');
    const expect = createHmac('sha256', secret).update(rawBody).digest('hex');
    return safeEqualStr(hex, expect) ? { ok: true, scheme: 'hmac-sha256' } : { ok: false, reason: 'invalid X-Webhook-Signature' };
  }
  const shared = h('x-webhook-secret');
  if (shared) return safeEqualStr(shared, secret) ? { ok: true, scheme: 'shared-secret' } : { ok: false, reason: 'invalid X-Webhook-Secret' };
  return { ok: false, reason: 'missing webhook signature' };
}

export function signSmsWebhook(secret, rawBody) {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/* ---------------- CORS allowlist ---------------- */
export const DEV_CORS_ORIGINS = [
  'http://127.0.0.1:5173', 'http://localhost:5173',
  'http://127.0.0.1:4173', 'http://127.0.0.1:4199',
  // Capacitor Android WebView origins.
  'https://localhost', 'capacitor://localhost',
];
export function corsOrigins(env = process.env) {
  const list = (env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.length ? list : DEV_CORS_ORIGINS;
}
export function isOriginAllowed(origin, allowed) {
  if (!origin) return true; // non-browser clients (curl, server-to-server, tests)
  return allowed.includes(origin);
}

/* ---------------- security headers ---------------- */
export function securityHeaders(env = process.env, { secure = false } = {}) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'",
  };
  if (env.NODE_ENV === 'production' || secure) {
    h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return h;
}

export const MAX_BODY_BYTES = 102400; // 100 KB
