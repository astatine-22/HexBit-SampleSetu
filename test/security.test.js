// Stage 12 security tests — config fail-fast, rate limits, 2FA lockout,
// webhook HMAC, body cap, CORS allowlist, security headers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { syncBatch } from '../server/sync.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import {
  assertProductionConfig, createRateLimiter, createTwoFaLockout,
  verifySmsWebhook, signSmsWebhook, DEV_SMS_WEBHOOK_SECRET, DEV_CORS_ORIGINS,
} from '../server/security.js';
import { hexToBytes } from '../src/lib/sha256.js';
import { apiUrl, getApiBase, setApiBase } from '../src/lib/api.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# security tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await pool.query('TRUNCATE custody_events, specimens, device_keys, users RESTART IDENTITY CASCADE');
  await seedUsers(pool);
  server = createServer(pool);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });
const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

test('api base helper: relative web paths and normalized LAN origin; Capacitor CORS origins', () => {
  const original = getApiBase();
  try {
    setApiBase('');
    assert.equal(getApiBase(), '');
    assert.equal(apiUrl('/api/health'), '/api/health');
    assert.equal(apiUrl('api/health'), 'api/health');
    setApiBase('http://192.168.1.10:8787///');
    assert.equal(getApiBase(), 'http://192.168.1.10:8787');
    assert.equal(apiUrl('/api/patients?limit=200'), 'http://192.168.1.10:8787/api/patients?limit=200');
    assert.equal(apiUrl('api/health'), 'http://192.168.1.10:8787/api/health');
  } finally {
    setApiBase(original);
  }
  assert.ok(DEV_CORS_ORIGINS.includes('https://localhost'));
  assert.ok(DEV_CORS_ORIGINS.includes('capacitor://localhost'));
});

test('assertProductionConfig throws on missing/short/demo secrets in production only', () => {
  // production + missing → throws
  assert.throws(() => assertProductionConfig({ NODE_ENV: 'production' }), /JWT_SECRET is required/);
  // production + dev default → throws naming the default
  assert.throws(() => assertProductionConfig({
    NODE_ENV: 'production',
    JWT_SECRET: 'sample_setu-dev-jwt-secret-change-in-production',
    PII_ENCRYPTION_KEY: 'a'.repeat(64),
  }), /must not be a dev\/demo default/);
  // production + short/ non-hex PII key → throws
  assert.throws(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), PII_ENCRYPTION_KEY: 'short' }), /PII_ENCRYPTION_KEY/);
  assert.throws(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), PII_ENCRYPTION_KEY: 'z'.repeat(64) }), /PII_ENCRYPTION_KEY/);
  // production + strong secrets → ok
  const ok = assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: 'k'.repeat(48), PII_ENCRYPTION_KEY: 'b'.repeat(64) });
  assert.equal(ok.ok, true);
  // dev keeps working with nothing set
  assert.equal(assertProductionConfig({ NODE_ENV: 'development' }).ok, false);
  assert.doesNotThrow(() => assertProductionConfig({ NODE_ENV: 'test' }));
});

test('sliding-window limiter: threshold, Retry-After, window expiry', () => {
  let t = 0;
  const rl = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => t });
  assert.equal(rl.hit('k').allowed, true);
  assert.equal(rl.hit('k').allowed, true);
  assert.equal(rl.hit('k').allowed, true);
  const blocked = rl.hit('k');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60);
  assert.equal(rl.hit('other-key').allowed, true);
  t = 61_000; // window slides past
  assert.equal(rl.hit('k').allowed, true);
});

test('2FA lockout: 5 consecutive failures lock for the window, success resets', () => {
  let t = 0;
  const lk = createTwoFaLockout({ maxFailures: 5, windowMs: 600_000, now: () => t });
  for (let i = 0; i < 4; i++) assert.equal(lk.fail('u1').locked, false);
  const fifth = lk.fail('u1');
  assert.equal(fifth.locked, true);
  assert.equal(lk.isLocked('u1'), true);
  t += 600_001;
  assert.equal(lk.isLocked('u1'), false);
  const lk2 = createTwoFaLockout({ now: () => 0 });
  lk2.fail('u2'); lk2.fail('u2'); lk2.succeed('u2');
  for (let i = 0; i < 4; i++) assert.equal(lk2.fail('u2').locked, false);
});

test('webhook signature helper verifies HMAC and rejects tampering', () => {
  const body = JSON.stringify({ from_phone: '+91987', text: 'HANDOFF BC-1 123456' });
  const good = signSmsWebhook(DEV_SMS_WEBHOOK_SECRET, body);
  const env = { NODE_ENV: 'test' };
  assert.equal(verifySmsWebhook({ headers: { 'x-webhook-signature': good }, rawBody: body, env }).ok, true);
  assert.equal(verifySmsWebhook({ headers: { 'x-webhook-signature': good }, rawBody: body + ' ', env }).ok, false);
  assert.equal(verifySmsWebhook({ headers: {}, rawBody: body, env }).ok, false);
  assert.equal(verifySmsWebhook({ headers: { 'x-webhook-signature': good }, rawBody: body, env: { NODE_ENV: 'production' } }).ok, false, 'dev secret must not work in production');
});

test('HTTP: login rate limit 429+Retry-After, CORS allowlist, headers, 413 body cap', async (t) => {
  if (!guard(t)) return;
  // login limiter (fresh server with tiny limit for determinism)
  const loginLimiter = createRateLimiter({ limit: 2, windowMs: 60_000 });
  const s2 = createServer(pool, { loginLimiter });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  try {
    const post = () => fetch(`${b2}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@sample-setu', password: 'x' }) });
    assert.equal((await post()).status, 401);
    assert.equal((await post()).status, 401);
    const third = await post();
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
  } finally { s2.close(); }

  // patient-lookup limit
  const lookupLimiter = createRateLimiter({ limit: 2, windowMs: 60_000 });
  const s3 = createServer(pool, { lookupLimiter });
  await new Promise(r => s3.listen(0, '127.0.0.1', r));
  const b3 = `http://127.0.0.1:${s3.address().port}`;
  try {
    for (let i = 0; i < 2; i++) assert.equal((await fetch(`${b3}/api/patient-lookup?specimen_id=BC-1&patient_code=PAT-1`)).status, 404);
    const r = await fetch(`${b3}/api/patient-lookup?specimen_id=BC-1&patient_code=PAT-1`);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally { s3.close(); }

  // security headers on all responses
  const hres = await fetch(`${base}/health`);
  assert.equal(hres.status, 200);
  assert.equal(hres.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(hres.headers.get('x-frame-options'), 'DENY');
  assert.equal(hres.headers.get('referrer-policy'), 'no-referrer');
  assert.match(hres.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(hres.headers.get('strict-transport-security'), null, 'HSTS only for prod/https');

  // CORS: allowed origin echoed, disallowed origin gets no ACAO (and 403)
  const okCors = await fetch(`${base}/health`, { headers: { Origin: DEV_CORS_ORIGINS[0] } });
  assert.equal(okCors.headers.get('access-control-allow-origin'), DEV_CORS_ORIGINS[0]);
  const badCors = await fetch(`${base}/health`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(badCors.status, 403);
  assert.equal(badCors.headers.get('access-control-allow-origin'), null);

  // 100 KB body cap on a JSON endpoint
  const big = JSON.stringify({ events: [], padding: 'x'.repeat(120 * 1024) });
  const bigRes = await fetch(`${base}/api/sync/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
  assert.equal(bigRes.status, 413);
});

test('HTTP: SMS webhook unsigned/tampered 401; pathologist 2FA lockout after 5 failures', async (t) => {
  if (!guard(t)) return;
  const raw = JSON.stringify({ from_phone: '+919876543211', text: 'HANDOFF BC-00001 123456' });
  const unsigned = await fetch(`${base}/api/sms/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
  assert.equal(unsigned.status, 401);
  const tampered = await fetch(`${base}/api/sms/inbound`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Signature': signSmsWebhook(DEV_SMS_WEBHOOK_SECRET, raw + 'tamper') }, body: raw });
  assert.equal(tampered.status, 401);
  const signed = await fetch(`${base}/api/sms/inbound`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Signature': signSmsWebhook(DEV_SMS_WEBHOOK_SECRET, raw) }, body: raw });
  assert.notEqual(signed.status, 401, 'valid signature must get past signature verification');

  // 2FA brute force: build an AUTHORISED-ready specimen, then fail 5 times → 429 2fa-locked
  let st = { ...D.emptyState(), nextSeq: 6100 };
  const created = D.createSpecimen(st, { patCode: 'PAT-9901', testType: 'Complete Blood Count', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 5 },
    D.ROLES.collector.actor, 'collector');
  st = created.state; const id = created.specimen.id;
  let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcAccept(st, id, D.ROLES.labtech.actor, 'labtech');
  st = D.enterResult(st, id, 'Hb 11.0 g/dL', D.ROLES.labtech.actor, 'labtech');
  const c = await pool.connect();
  try { assert.equal((await syncBatch(c, st.ledger)).status, 200); } finally { c.release(); }

  const loginAs = async (email, dev) => (await (await fetch(`${base}/api/auth/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id: dev }) })).json());
  const path = await loginAs('dr.rao@districtlab.sample-setu', 'dev-2fa-lock');
  const attempt = () => fetch(`${base}/api/specimens/${id}/authorise`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${path.token}` },
    body: JSON.stringify({ totp_2fa_code: '000000', device_id: path.device.device_id }) });
  for (let i = 0; i < 4; i++) assert.equal((await attempt()).status, 403, `attempt ${i + 1}`);
  const fifth = await attempt();
  assert.equal(fifth.status, 429, '5th consecutive failure locks the pathologist');
  const body = await fifth.json();
  assert.equal(body.reason, '2fa-locked');
  assert.ok(Number(fifth.headers.get('retry-after')) > 0);
  // even a correct code is refused while locked
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  const good = D.hotpCode(hexToBytes(secretHex), D.totpCounter());
  const locked = await fetch(`${base}/api/specimens/${id}/authorise`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${path.token}` },
    body: JSON.stringify({ totp_2fa_code: good, device_id: path.device.device_id }) });
  assert.equal(locked.status, 429);
});
