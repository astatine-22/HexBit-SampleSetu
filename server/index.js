// sample_setu sync & read API — Node built-in http + pg (minimal deps).
// Run: DATABASE_URL=postgres://user:pass@host:5433/db npm run server
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import pg from 'pg';
import { syncBatch, canonicalOf } from './sync.js';
import { hashEvent, GENESIS, validatePidCheck, CROCKFORD_ALPHABET } from '../src/lib/domain.js';
import { sha256Hex } from '../src/lib/sha256.js';
import { hmacHex } from './auth.js';
import { runSlaSweep, startWorker } from './worker.js';
import { notifyForEvents } from './notify.js';
import { storePatientPII, getPatientPII, listPatientPII } from './privacy.js';
import { buildFhirReport, recordAndDispatchExport } from './interop.js';
import { verifyTotp, DELAY_REASONS } from '../src/lib/domain.js';
import { signJwt, verifyJwt, verifyPassword, provisionDevice, hashPassword, normalizePhone, hashInviteCode, generateInviteCode, verifyTotpSecret, routeVerificationKeyHex } from './auth.js';
import {
  assertProductionConfig, createRateLimiter, createTwoFaLockout, verifySmsWebhook,
  corsOrigins, isOriginAllowed, securityHeaders, MAX_BODY_BYTES,
} from './security.js';
import { createMetrics, queueGauges, renderPrometheus } from './metrics.js';
import { logRequest, newReqId, setLogSink } from './logger.js';
import { validateChatBody, chatCompletion } from './chatbot.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
/** Resolved per call so DIST_DIR can be overridden at runtime (tests/deploys). */
export const distDir = () => process.env.DIST_DIR || path.join(SERVER_DIR, '..', 'dist');
export const DIST_DIR = distDir();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8',
};

/** Serve the built Vite SPA from dist/ (production container). Returns true if handled.
 *  Only pathname-safe joins inside DIST_DIR; API routes never reach here. */
async function serveStatic(req, res, pathname, headersExtra) {
  const DIST_DIR = distDir();
  const indexFile = path.join(DIST_DIR, 'index.html');
  let indexExists = true;
  try { await stat(indexFile); } catch { indexExists = false; }
  if (!indexExists) return false;
  const rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.join(DIST_DIR, path.normalize(rel).replace(/^\/+/, ''));
  if (!target.startsWith(DIST_DIR)) return false; // traversal guard
  let filePath = target, body = null;
  try { body = await readFile(filePath); }
  catch {
    if (!path.extname(rel)) { filePath = indexFile; body = await readFile(indexFile); } // SPA fallback
    else return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const isHashed = /-[A-Za-z0-9_]{8,}\.(js|css)$/.test(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': isHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...HDRS,
    ...headersExtra,
  });
  res.end(body);
  return true;
}

export const DATABASE_URL = process.env.DATABASE_URL ||
  'postgresql://sample_setu:sample_setu@127.0.0.1:5433/sample_setu';

export function createPool(url = DATABASE_URL) {
  return new pg.Pool({ connectionString: url });
}

const ALLOWED_ORIGINS = corsOrigins();
const HDRS = securityHeaders();

function corsHeadersFor(req) {
  const origin = req?.headers?.origin;
  if (origin && isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Webhook-Signature, X-Webhook-Secret, X-Twilio-Signature',
    };
  }
  return {}; // disallowed origin: no ACAO granted
}

function sendJson(res, status, obj, req = null, extraHeaders = {}) {
  const rq = req || res.req || null;
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...HDRS,
    ...corsHeadersFor(rq),
    ...extraHeaders,
  });
  res.end(data);
}

const BODY_TOO_LARGE = Symbol('BODY_TOO_LARGE');
async function readRaw(req, maxBytes = MAX_BODY_BYTES) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) { const e = new Error('payload too large'); e.code = 'BODY_TOO_LARGE'; throw e; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  const raw = await readRaw(req);
  return raw ? JSON.parse(raw) : {};
}
async function userFromRequest(pool, req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const claims = verifyJwt(m[1]);
  if (!claims) return null;
  const user = (await pool.query('SELECT user_id, name, email, phone, role, facility_id, district_id, facility_code, totp_2fa_secret, active, actor_token, hpr_id, languages_known, sms_only, device_channel, allowed_signature_type FROM users WHERE user_id=$1', [claims.user_id])).rows[0];
  if (!user || !user.active) return null;
  return user;
}
const publicUser = u => ({
  user_id: u.user_id, name: u.name || null, email: u.email, phone: u.phone || null, role: u.role,
  facility_id: u.facility_id, district_id: u.district_id, facility_code: u.facility_code || null,
  actor_token: u.actor_token || null, hpr_id: u.hpr_id || null,
  languages_known: u.languages_known || null, sms_only: u.sms_only === true,
  device_channel: u.device_channel || null, allowed_signature_type: u.allowed_signature_type || null,
  totp_enrolled: Boolean(u.totp_2fa_secret),
});

const facilityRoleFor = type => (type === 'PHC' ? 'PHC_STAFF' : type === 'LAB' ? 'LAB_TECH' : null);
const facilityEmailFor = phone => `${String(phone || '').replace(/\D/g, '')}@facility.sample-setu`;
const newFacilityRequestId = () => `REQ-${randomBytes(2).toString('hex').toUpperCase()}`;

/** 3-char Crockford-safe district code: GONDIA → GND, BASTAR → BST. */
function districtFacilityCode(district) {
  const cleaned = String(district || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const safe = [...cleaned].filter(ch => CROCKFORD_ALPHABET.includes(ch)).join('');
  return (safe + 'DST').slice(0, 3);
}
function normalizeGovtFacilityId(raw) {
  return String(raw || '').trim().toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}
function randomCrockfordSuffix(length = 4) {
  const bytes = randomBytes(length);
  return Array.from(bytes, b => CROCKFORD_ALPHABET[b % CROCKFORD_ALPHABET.length]).join('');
}
async function upsertOnboardedFacility(db, { facility_code, facility_name, facility_type, district_block, state = 'Chhattisgarh', hfr_id = null }) {
  const facility_id = `FAC-${facility_code}`;
  await db.query(
    `INSERT INTO facilities
       (facility_id,facility_code,facility_name,facility_type,block_district,state,
        registration_regime,registration_status,last_verified_date,hfr_id,bmw_cbwtf_tieup)
     VALUES ($1,$2,$3,$4,$5,$6,'Public self-registration','Active',$7,$8,'')
     ON CONFLICT (facility_id) DO UPDATE SET
       facility_code=EXCLUDED.facility_code, facility_name=EXCLUDED.facility_name,
       facility_type=EXCLUDED.facility_type, block_district=EXCLUDED.block_district,
       state=EXCLUDED.state, registration_status=EXCLUDED.registration_status,
       last_verified_date=EXCLUDED.last_verified_date, hfr_id=EXCLUDED.hfr_id`,
    [facility_id, facility_code, facility_name, facility_type, district_block, state,
     new Date().toISOString().slice(0, 10), hfr_id]);
}

async function allocateFacilityCode(pool, facilityType, district) {
  const prefix = facilityType === 'LAB' ? 'L' : 'R';
  const districtCode = districtFacilityCode(district);
  for (let i = 0; i < 60; i++) {
    const code = `${prefix}-${districtCode}-${randomCrockfordSuffix(4)}`;
    const used = await pool.query('SELECT 1 FROM facility_requests WHERE facility_code=$1 LIMIT 1', [code]);
    if (!used.rowCount) return code;
  }
  // Fallback keeps the required shape even in an extraordinarily crowded demo.
  return `${prefix}-${districtCode}-${randomCrockfordSuffix(4)}`;
}


async function chainHead(pool) {
  const r = await pool.query('SELECT COALESCE(MAX(seq),0)::int AS maxseq FROM custody_events');
  const seq = r.rows[0].maxseq + 1;
  if (seq === 1) return { seq, prev: GENESIS };
  const prev = (await pool.query('SELECT event_hash FROM custody_events WHERE seq=$1', [seq - 1])).rows[0].event_hash;
  return { seq, prev };
}
async function deviceForUser(pool, user, device_id) {
  if (!device_id) return { error: 'device_id required' };
  const dev = (await pool.query('SELECT * FROM device_keys WHERE device_id=$1', [device_id])).rows[0];
  if (!dev) return { error: `unknown device_id ${device_id}` };
  if (dev.status === 'REVOKED') return { error: `device ${device_id} is REVOKED` };
  if (dev.user_id && dev.user_id !== user.user_id) return { error: 'device does not belong to authenticated user' };
  return { dev };
}
function signedWireEvent({ seq, prev, id, type, actor, role, payloadText, payloadJson, device, ts: tsIn = null }) {
  const ts = tsIn ? new Date(tsIn).toISOString() : new Date().toISOString();
  const ev = { specimenId: id, type, actor, role, ts, payload: payloadText, prevHash: prev };
  const event_hash = hashEvent(ev);
  const n = { specimen_id: id, event_type: type, actor_id: actor, role, device_ts: ts, payloadText, prev_hash: prev };
  return {
    event_hash, prev_hash: prev, specimen_id: id, seq, event_type: type,
    actor_id: actor, role, device_ts: ts, payload_json: payloadJson,
    signature: hmacHex(device.secret_hex, canonicalOf(n)), device_id: device.device_id,
  };
}
const TERMINAL = ['REJECTED', 'QUARANTINED', 'AUTHORISED'];
const STAFF_ROLES = new Set(['PHC_STAFF','COURIER','LAB_TECH','PATHOLOGIST','SUPERVISOR_MO','DISTRICT_ADMIN']);

export function createServer(pool, opts = {}) {
  const nowFn = opts.now || (() => Date.now());
  const metrics = opts.metrics || createMetrics();
  const startedAt = nowFn();
  if (opts.logSink) setLogSink(opts.logSink);
  const loginLimiter = opts.loginLimiter || createRateLimiter({ limit: 10, windowMs: 15 * 60_000, now: nowFn });
  const lookupLimiter = opts.lookupLimiter || createRateLimiter({ limit: 20, windowMs: 5 * 60_000, now: nowFn });
  const smsLimiter = opts.smsLimiter || createRateLimiter({ limit: 30, windowMs: 5 * 60_000, now: nowFn });
  const chatLimiter = opts.chatLimiter || createRateLimiter({ limit: 20, windowMs: 5 * 60_000, now: nowFn });
  const twoFa = opts.twoFaLockout || createTwoFaLockout({ now: nowFn });
  const env = opts.env || process.env;
  const routeKeyHex = routeVerificationKeyHex(env);
  const sseClients = new Set();
  const broadcastUpdate = (rows) => {
    const payload = `event: update\ndata: ${JSON.stringify({ count: rows?.length || 0, at: new Date().toISOString() })}\n\n`;
    for (const client of sseClients) { try { client.write(payload); } catch { sseClients.delete(client); } }
  };
  const afterCommitNotify = (c, rows) => {
    broadcastUpdate(rows);
    return notifyForEvents(c, rows);
  };

  const clientIp = (req) => (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket?.remoteAddress || 'unknown';
  const tooMany = (res, req, retryAfterSec, body) => sendJson(res, 429, body, req, { 'Retry-After': String(retryAfterSec) });

  return http.createServer(async (req, res) => {
    const reqId = newReqId();
    const t0 = nowFn();
    res.on('finish', () => {
      const path = (() => { try { return new URL(req.url, 'http://127.0.0.1').pathname; } catch { return req.url; } })();
      logRequest({ req_id: reqId, method: req.method, path, status: res.statusCode, duration_ms: nowFn() - t0 });
      metrics.inc('http_requests_total', { method: req.method, status: res.statusCode });
      if (res.statusCode === 403) metrics.inc('http_403_total');
      if (res.statusCode === 409) metrics.inc('http_409_total');
      if (res.statusCode === 429) metrics.inc('http_429_total');
    });
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const origin = req.headers.origin;
      if (origin && !isOriginAllowed(origin, ALLOWED_ORIGINS)) {
        sendJson(res, 403, { error: 'origin not allowed' }, req);
        return;
      }
      if (req.method === 'OPTIONS') { sendJson(res, 204, {}, req); return; }
      // Liveness: no DB call, always fast.
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
        sendJson(res, 200, { ok: true, service: 'sample_setu', uptime_s: Math.round((nowFn() - startedAt) / 1000) });
        return;
      }
      // Readiness: real Postgres probe.
      if (req.method === 'GET' && url.pathname === '/readyz') {
        try {
          await pool.query('SELECT 1');
          sendJson(res, 200, { ok: true, db: 'up' });
        } catch {
          sendJson(res, 503, { ok: false, db: 'down' });
        }
        return;
      }
      // Prometheus metrics (+ JSON when requested).
      if (req.method === 'GET' && url.pathname === '/metrics') {
        let gauges = { outbox: {}, lims: {} };
        try { gauges = await queueGauges(pool); } catch { /* DB down → counters only */ }
        if (String(req.headers.accept || '').includes('application/json')) {
          sendJson(res, 200, { counters: metrics.snapshot(), gauges, uptime_s: Math.round((nowFn() - startedAt) / 1000) });
          return;
        }
        const text = renderPrometheus({ counters: metrics.snapshot(), gauges, uptimeS: (nowFn() - startedAt) / 1000 });
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', ...HDRS, ...corsHeadersFor(req) });
        res.end(text);
        return;
      }

      // ---- Stage 16: public system status + one-time bootstrap ----
      if (req.method === 'GET' && url.pathname === '/api/system/status') {
        let count = 0;
        try { count = (await pool.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count; }
        catch { count = 0; }
        sendJson(res, 200, {
          initialized: count > 0,
          autoApproveFacilities: env.AUTO_APPROVE_FACILITIES === 'true',
          demoMode: env.DEMO_MODE === 'true',
        });
        return;
      }

      // ---- Stage 1: public reference catalog + facility directory (no PII) ----
      if (req.method === 'GET' && url.pathname === '/api/catalog') {
        const rows = (await pool.query('SELECT rule_json, catalog_version FROM test_catalog ORDER BY test_id')).rows;
        const reasons = (await pool.query(
          'SELECT code, reason, applies_to, system_flag_behaviour, required_decision_maker, required_follow_up FROM rejection_reasons ORDER BY code')).rows;
        sendJson(res, 200, {
          catalogVersion: rows[0]?.catalog_version || '2026.12-r1',
          tests: rows.map(r => r.rule_json),
          rejectionReasons: reasons,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/facilities') {
        const rows = (await pool.query(
          `SELECT facility_id, facility_code, facility_name, facility_type, block_district, state,
                  registration_regime, registration_status, last_verified_date, hfr_id, bmw_cbwtf_tieup, created_at
             FROM facilities ORDER BY facility_id`)).rows;
        sendJson(res, 200, { facilities: rows });
        return;
      }

      // ---- Help chatbot: grounded answers about the portal (no PII, no live lookups) ----
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        // Rate limit first so abuse costs nothing upstream; the provider key
        // never leaves this process (read from env, not the request).
        const cl = chatLimiter.hit(`chat:ip:${clientIp(req)}`);
        if (!cl.allowed) { tooMany(res, req, cl.retryAfterSec, { error: 'too many chat messages — try again later' }); return; }
        let b; try { b = await readJson(req); }
        catch (e) { sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: e.code === 'BODY_TOO_LARGE' ? 'payload too large' : 'invalid JSON' }); return; }
        const v = validateChatBody(b);
        if (!v.ok) { sendJson(res, 400, { error: v.error }); return; }
        try {
          const { reply } = await chatCompletion({ env, message: v.message, history: v.history, lang: v.lang, fetchImpl: opts.chatFetch || null });
          sendJson(res, 200, { reply });
        } catch (e) {
          if (e.code === 'CHAT_NOT_CONFIGURED') { sendJson(res, 503, { error: 'chat assistant is not configured on this server (missing CHATBOT_API_KEY)' }); return; }
          if (e.code === 'CHAT_UPSTREAM') { sendJson(res, 502, { error: 'chat assistant is temporarily unavailable — please try again shortly' }); return; }
          sendJson(res, 500, { error: 'chat assistant failed' });
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/bootstrap') {
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        // Lock permanently after the first user, even if this request's payload
        // is otherwise invalid.
        let preCount = 0;
        try { preCount = (await pool.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count; }
        catch { preCount = 0; }
        if (preCount > 0) { sendJson(res, 409, { error: 'instance already initialized' }); return; }
        const name = String(b.name || '').trim();
        const phone = normalizePhone(b.phone);
        const email = String(b.email || '').trim().toLowerCase();
        const password = String(b.password || '');
        const district_id = String(b.district_id || '').trim();
        const facility_id = String(b.facility_id || '').trim();
        if (!name || !phone || !email || !password || !district_id || !facility_id) {
          sendJson(res, 400, { error: 'name, phone, email, password, district_id and facility_id required' }); return;
        }
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { sendJson(res, 400, { error: 'invalid email' }); return; }
        if (password.length < 8) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
        const client = await pool.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
          const count = (await client.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count;
          if (count > 0) { await client.query('ROLLBACK'); sendJson(res, 409, { error: 'instance already initialized' }); return; }
          const exists = (await client.query('SELECT user_id FROM users WHERE lower(email)=lower($1) OR phone=$2 LIMIT 1', [email, phone])).rows[0];
          if (exists) { await client.query('ROLLBACK'); sendJson(res, 409, { error: 'account already exists' }); return; }
          const user_id = `u-${randomBytes(6).toString('hex')}`;
          const facility_code = await allocateFacilityCode(client, 'PHC', district_id || facility_id);
          await client.query(
            `INSERT INTO users (user_id,name,email,password_hash,role,facility_id,district_id,facility_code,phone,active)
             VALUES ($1,$2,$3,$4,'DISTRICT_ADMIN',$5,$6,$7,$8,TRUE)`,
            [user_id, name, email, hashPassword(password), facility_id, district_id, facility_code, phone]);
          const dev = await provisionDevice(client, { user_id, facility_id, device_id: b.device_id || undefined });
          if (dev.error) { await client.query('ROLLBACK'); sendJson(res, dev.status || 403, { error: dev.error }); return; }
          const userRow = { user_id, name, email, phone, role: 'DISTRICT_ADMIN', facility_id, district_id, facility_code };
          await client.query('COMMIT'); committed = true;
          sendJson(res, 200, {
            initialized: true, user: publicUser(userRow), token: signJwt(userRow),
            device: { device_id: dev.device_id, secret_hex: dev.secret_hex },
            route_key_hex: routeKeyHex,
          });
        } catch (e) {
          if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
          sendJson(res, 500, { error: e.code === '23505' ? 'account already exists' : 'bootstrap failed' });
        } finally { try { client.release(); } catch {} }
        return;
      }

      // Public facility onboarding (PHC head → PHC_STAFF, lab head → LAB_TECH).
      // Pending requests never touch users until a District Admin approves them.
      if (req.method === 'POST' && url.pathname === '/api/facilities/register') {
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const facility_type = String(b.facility_type || '').trim().toUpperCase();
        const facility_name = String(b.facility_name || '').trim();
        const district_block = String(b.district_block || '').trim();
        const providedFacilityCode = normalizeGovtFacilityId(
          b.facility_code ?? b.facilityCode ?? b.govt_id ?? b.govtId ?? b.hfr_id ?? b.hfrId,
        );
        const head_name = String(b.head_name || '').trim();
        const phone = normalizePhone(b.phone);
        const password = String(b.password || '');
        if (!['PHC', 'LAB'].includes(facility_type)) { sendJson(res, 400, { error: 'facility_type must be PHC or LAB' }); return; }
        if (!facility_name || !district_block || !head_name || !phone || !password) {
          sendJson(res, 400, { error: 'facility_name, district_block, head_name, phone and password required' }); return;
        }
        if (password.length < 8) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
        const facility_code = providedFacilityCode || await allocateFacilityCode(pool, facility_type, district_block);
        const role = facilityRoleFor(facility_type);
        const existing = (await pool.query('SELECT user_id FROM users WHERE phone=$1 LIMIT 1', [phone])).rows[0];
        if (existing) { sendJson(res, 409, { error: 'phone number already registered' }); return; }
        const password_hash = hashPassword(password);
        if (env.AUTO_APPROVE_FACILITIES === 'true') {
          const client = await pool.connect();
          let committed = false;
          try {
            await client.query('BEGIN');
            const again = (await client.query('SELECT user_id FROM users WHERE phone=$1 LIMIT 1', [phone])).rows[0];
            if (again) { await client.query('ROLLBACK'); sendJson(res, 409, { error: 'phone number already registered' }); return; }
            const user_id = `u-${randomBytes(6).toString('hex')}`;
            const email = facilityEmailFor(phone);
            await client.query(
              `INSERT INTO users (user_id,name,email,password_hash,role,facility_id,district_id,facility_code,phone,active)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)`,
              [user_id, head_name, email, password_hash, role, facility_name, district_block, facility_code, phone]);
            const dev = await provisionDevice(client, { user_id, facility_id: facility_name, device_id: b.device_id || undefined });
            if (dev.error) { await client.query('ROLLBACK'); sendJson(res, dev.status || 403, { error: dev.error }); return; }
            await upsertOnboardedFacility(client, {
              facility_code, facility_name, facility_type, district_block,
              state: b.state || 'Chhattisgarh',
              hfr_id: providedFacilityCode && !/^[RL]-[A-Z0-9]{3}-[0-9A-HJKMNP-TV-Z]{4}$/.test(providedFacilityCode) ? providedFacilityCode : null,
            });
            const userRow = { user_id, name: head_name, email, phone, role, facility_id: facility_name, district_id: district_block, facility_code };
            await client.query('COMMIT'); committed = true;
            sendJson(res, 201, {
              status: 'APPROVED', user: publicUser(userRow), token: signJwt(userRow),
              device: { device_id: dev.device_id, secret_hex: dev.secret_hex },
              facility_id: facility_name, facility_type, facility_code,
              route_key_hex: routeKeyHex,
            });
          } catch (e) {
            if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
            sendJson(res, 500, { error: e.code === '23505' ? 'phone number already registered' : 'facility registration failed' });
          } finally { try { client.release(); } catch {} }
          return;
        }
        let request_id = null, inserted = false;
        for (let i = 0; i < 5 && !inserted; i++) {
          request_id = newFacilityRequestId();
          const r = await pool.query(
            `INSERT INTO facility_requests
               (request_id,facility_type,facility_name,district_block,facility_code,head_name,phone,password_hash)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (request_id) DO NOTHING`,
            [request_id, facility_type, facility_name, district_block, facility_code, head_name, phone, password_hash]);
          inserted = r.rowCount === 1;
        }
        if (!inserted) { sendJson(res, 500, { error: 'could not allocate request id' }); return; }
        sendJson(res, 202, {
          status: 'PENDING_APPROVAL', request_id, facility_type, facility_name, facility_code,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        let b; try { b = await readJson(req); } catch (e) { sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: e.code === 'BODY_TOO_LARGE' ? 'payload too large' : 'invalid JSON' }); return; }
        const identifier = String(b.identifier ?? b.email ?? '').trim();
        const ipKey = `login:ip:${clientIp(req)}`;
        const idKey = `login:id:${identifier.toLowerCase()}`;
        const r1 = loginLimiter.hit(ipKey); const r2 = loginLimiter.hit(idKey);
        if (!r1.allowed || !r2.allowed) { tooMany(res, req, Math.max(r1.retryAfterSec, r2.retryAfterSec), { error: 'too many login attempts — try again later' }); return; }
        if (!identifier || !b.password) { sendJson(res, 400, { error: 'identifier (email or phone) and password required' }); return; }
        const isEmail = identifier.includes('@');
        const phone = isEmail ? '' : normalizePhone(identifier);
        const user = (await pool.query(
          'SELECT * FROM users WHERE lower(email)=lower($1) OR user_id=$1 OR ($2 <> \'\' AND phone=$2) LIMIT 1',
          [identifier, phone])).rows[0];
        if (!user) {
          // A pending/rejected facility head is not a user yet. Reveal the
          // request status only when the supplied password matches its hash.
          if (phone) {
            const request = (await pool.query(
              'SELECT request_id, status, password_hash FROM facility_requests WHERE phone=$1 ORDER BY created_at DESC LIMIT 1',
              [phone])).rows[0];
            if (request && verifyPassword(b.password || '', request.password_hash)) {
              if (request.status === 'PENDING_APPROVAL') {
                sendJson(res, 403, { error: `Registration pending (${request.request_id}) — awaiting District Admin approval.` });
                return;
              }
              if (request.status === 'REJECTED') {
                sendJson(res, 403, { error: `Facility registration (${request.request_id}) was rejected by District Admin.` });
                return;
              }
            }
          }
          sendJson(res, 401, { error: 'invalid credentials' }); return;
        }
        if (!user.active || !verifyPassword(b.password || '', user.password_hash)) {
          sendJson(res, 401, { error: 'invalid credentials' }); return;
        }
        let requires2fa = user.role === 'PATHOLOGIST';
        if (requires2fa && b.totp_2fa_code) {
          if (twoFa.isLocked(user.user_id)) {
            tooMany(res, req, Math.ceil(10 * 60), { error: '2fa-locked — cooldown active', reason: '2fa-locked', requires_2fa: true });
            return;
          }
          if (!verifyTotpSecret(user.totp_2fa_secret, b.totp_2fa_code)) {
            const lk = twoFa.fail(user.user_id);
            if (lk.locked) { tooMany(res, req, lk.retryAfterSec, { error: '2fa-locked — too many failed 2FA attempts', reason: '2fa-locked', requires_2fa: true }); return; }
            sendJson(res, 403, { error: 'invalid totp_2fa_code', requires_2fa: true, remaining2faAttempts: lk.remaining }); return;
          }
          twoFa.succeed(user.user_id);
          requires2fa = false;
        }
        const dev = await provisionDevice(pool, { user_id: user.user_id, facility_id: user.facility_id, device_id: b.device_id || undefined });
        if (dev.error) { sendJson(res, dev.status || 403, { error: dev.error }); return; }
        sendJson(res, 200, {
          token: signJwt(user), user: publicUser(user),
          device: { device_id: dev.device_id, secret_hex: dev.secret_hex },
          requires_2fa: requires2fa,
          totp_enrolled: Boolean(user.totp_2fa_secret),
          route_key_hex: routeKeyHex,
        });
        return;
      }

      // Pathologist login step-up: verifies the 6-digit TOTP against the enrolled secret.
      if (req.method === 'POST' && url.pathname === '/api/auth/step-up') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (user.role !== 'PATHOLOGIST') { sendJson(res, 403, { error: 'step-up is only required for PATHOLOGIST' }); return; }
        if (!user.totp_2fa_secret) { sendJson(res, 409, { error: 'no 2FA secret enrolled — activate a new invite to enrol' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        if (twoFa.isLocked(user.user_id)) { tooMany(res, req, Math.ceil(10 * 60), { error: '2fa-locked — cooldown active', reason: '2fa-locked' }); return; }
        if (!verifyTotpSecret(user.totp_2fa_secret, b.totp_2fa_code ?? b.code)) {
          const lk = twoFa.fail(user.user_id);
          if (lk.locked) { tooMany(res, req, lk.retryAfterSec, { error: '2fa-locked — too many failed 2FA attempts', reason: '2fa-locked' }); return; }
          sendJson(res, 403, { error: 'invalid totp_2fa_code', remaining2faAttempts: lk.remaining }); return;
        }
        twoFa.succeed(user.user_id);
        sendJson(res, 200, { ok: true, user: publicUser(user) });
        return;
      }

      // Single-use invite preview (no secrets, no PII beyond the name the admin typed).
      const inviteMatch = url.pathname.match(/^\/api\/auth\/invite\/([^/]+)$/);
      if (req.method === 'GET' && inviteMatch) {
        const code = decodeURIComponent(inviteMatch[1]);
        const inv = (await pool.query('SELECT * FROM staff_invites WHERE code_hash=$1', [hashInviteCode(code)])).rows[0];
        if (!inv) { sendJson(res, 404, { error: 'invite not found' }); return; }
        if (inv.used_at) { sendJson(res, 410, { error: 'invite already used' }); return; }
        if (new Date(inv.expires_at).getTime() <= nowFn()) { sendJson(res, 410, { error: 'invite expired' }); return; }
        sendJson(res, 200, { name: inv.name, role: inv.role, facility_id: inv.facility_id });
        return;
      }

      // Activate an invite: role/facility are locked by the invite row, never the body.
      if (req.method === 'POST' && url.pathname === '/api/auth/activate') {
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const code = String(b.code || '').trim();
        const password = String(b.password || '');
        const device_id = String(b.device_id || '').trim();
        if (!code || !password || !device_id) { sendJson(res, 400, { error: 'code, password and device_id required' }); return; }
        if (password.length < 8) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
        const codeHash = hashInviteCode(code);
        const client = await pool.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          const inv = (await client.query('SELECT * FROM staff_invites WHERE code_hash=$1 FOR UPDATE', [codeHash])).rows[0];
          if (!inv) { await client.query('ROLLBACK'); sendJson(res, 404, { error: 'invite not found' }); return; }
          if (inv.used_at) { await client.query('ROLLBACK'); sendJson(res, 410, { error: 'invite already used' }); return; }
          if (new Date(inv.expires_at).getTime() <= nowFn()) { await client.query('ROLLBACK'); sendJson(res, 410, { error: 'invite expired' }); return; }
          const email = String(inv.email || `${String(inv.phone).replace(/\D/g, '')}@staff.sample-setu`).toLowerCase();
          const exists = (await client.query('SELECT user_id FROM users WHERE lower(email)=lower($1) OR phone=$2 LIMIT 1', [email, inv.phone])).rows[0];
          if (exists) { await client.query('ROLLBACK'); sendJson(res, 409, { error: 'an account already exists for this phone/email' }); return; }
          const used = await client.query('UPDATE staff_invites SET used_at=NOW() WHERE code_hash=$1 AND used_at IS NULL', [codeHash]);
          if (!used.rowCount) { await client.query('ROLLBACK'); sendJson(res, 410, { error: 'invite already used' }); return; }
          const user_id = `u-${randomBytes(6).toString('hex')}`;
          const totpSecret = inv.role === 'PATHOLOGIST' ? randomBytes(32).toString('hex') : null;
          const facilityType = ['LAB_TECH', 'PATHOLOGIST'].includes(inv.role) ? 'LAB' : 'PHC';
          const facility_code = await allocateFacilityCode(client, facilityType, inv.district_id || inv.facility_id);
          await client.query(
            `INSERT INTO users (user_id,name,email,password_hash,role,facility_id,district_id,facility_code,totp_2fa_secret,phone)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [user_id, inv.name, email, hashPassword(password), inv.role, inv.facility_id, inv.district_id, facility_code, totpSecret, inv.phone]);
          const dev = await provisionDevice(client, { user_id, facility_id: inv.facility_id, device_id });
          if (dev.error) { await client.query('ROLLBACK'); sendJson(res, dev.status || 403, { error: dev.error }); return; }
          const userRow = { user_id, name: inv.name, email, phone: inv.phone, role: inv.role, facility_id: inv.facility_id, district_id: inv.district_id, facility_code };
          await client.query('COMMIT'); committed = true;
          sendJson(res, 200, {
            token: signJwt(userRow), user: publicUser(userRow),
            device: { device_id: dev.device_id, secret_hex: dev.secret_hex },
            requires_2fa: inv.role === 'PATHOLOGIST',
            totp_setup_secret: totpSecret,
            route_key_hex: routeKeyHex,
          });
        } catch {
          if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
          sendJson(res, 500, { error: 'activation failed' });
        } finally { client.release(); }
        return;
      }

      // District admin / supervisor provisions an expiring single-use staff invite.
      if (req.method === 'POST' && url.pathname === '/api/admin/invites') {
        const admin = await userFromRequest(pool, req);
        if (!admin) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        if (!['DISTRICT_ADMIN', 'SUPERVISOR_MO'].includes(admin.role)) {
          sendJson(res, 403, { error: 'only DISTRICT_ADMIN / SUPERVISOR_MO may create invites' }); return;
        }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const name = String(b.name || '').trim();
        const phone = normalizePhone(b.phone);
        const role = String(b.role || '').toUpperCase();
        const facility_id = String(b.facility_id || '').trim();
        const email = b.email ? String(b.email).trim().toLowerCase() : null;
        if (!name || !phone || !STAFF_ROLES.has(role) || !facility_id) {
          sendJson(res, 400, { error: 'name, phone, role and facility_id required' }); return;
        }
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { sendJson(res, 400, { error: 'invalid email' }); return; }
        if (admin.role === 'SUPERVISOR_MO') {
          if (!['PHC_STAFF','COURIER','LAB_TECH'].includes(role)) {
            sendJson(res, 403, { error: 'supervisor may only invite PHC_STAFF / COURIER / LAB_TECH' }); return;
          }
          if (facility_id !== admin.facility_id) {
            sendJson(res, 403, { error: 'supervisor may only invite into their own facility' }); return;
          }
        }
        const district_id = String(b.district_id || admin.district_id || '').trim();
        if (!district_id) { sendJson(res, 400, { error: 'district_id required' }); return; }

        // SMS-only couriers: register the phone directly — no password, invite
        // or device — so a 2G feature phone can use /api/sms/inbound at once.
        if (b.sms_only === true) {
          if (role !== 'COURIER') { sendJson(res, 400, { error: 'sms_only is only valid for COURIER' }); return; }
          const existing = await pool.query('SELECT user_id FROM users WHERE phone=$1 AND active=TRUE LIMIT 1', [phone]);
          if (existing.rows.length) { sendJson(res, 409, { error: 'this phone number is already registered' }); return; }
          const user_id = `u-sms-${randomBytes(6).toString('hex')}`;
          const email = `courier-${phone.replace(/\D/g, '')}-${randomBytes(3).toString('hex')}@sms.sample-setu`;
          const facility_code = await allocateFacilityCode(pool, 'PHC', district_id);
          await pool.query(
            `INSERT INTO users (user_id,name,email,password_hash,role,facility_id,district_id,facility_code,phone,active,sms_only)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,TRUE)`,
            [user_id, name, email, hashPassword(randomBytes(24).toString('hex')), role, facility_id, district_id, facility_code, phone]);
          sendJson(res, 200, {
            sms_only: true,
            name, phone, role, facility_id,
            user: { user_id, name, email, phone, role, facility_id, district_id, facility_code },
            commands: ['HANDOFF <ID> <TOTP>', 'DELAY <ID> BREAKDOWN|ROAD|DELAY|COLDBOX [landmark]'],
            note: 'No password or invite. This number is immediately usable on POST /api/sms/inbound.',
          });
          return;
        }

        const expires_at = new Date(nowFn() + 48 * 3600 * 1000);
        let code = null, inserted = false;
        for (let i = 0; i < 5 && !inserted; i++) {
          code = generateInviteCode();
          const r = await pool.query(
            `INSERT INTO staff_invites (code_hash,name,phone,email,role,facility_id,district_id,expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (code_hash) DO NOTHING`,
            [hashInviteCode(code), name, phone, email, role, facility_id, district_id, expires_at]);
          inserted = r.rowCount === 1;
        }
        if (!inserted) { sendJson(res, 500, { error: 'could not allocate invite code' }); return; }
        sendJson(res, 200, {
          code, name, role, facility_id, district_id,
          expires_at: expires_at.toISOString(),
          note: 'Shown once. Give this code to the staff member; it expires in 48 hours and is single-use.',
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        sendJson(res, 200, { user: publicUser(user), route_key_hex: routeKeyHex });
        return;
      }

      // ---- Stage 16: District Admin facility approval queue ----
      if (req.method === 'GET' && url.pathname === '/api/admin/facility-requests') {
        const admin = await userFromRequest(pool, req);
        if (!admin) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        if (admin.role !== 'DISTRICT_ADMIN') { sendJson(res, 403, { error: 'only DISTRICT_ADMIN may review facility requests' }); return; }
        const { rows } = await pool.query(
          `SELECT request_id, facility_type, facility_name, district_block, facility_code,
                  head_name, phone, status, reviewed_by, reviewed_at, created_at
             FROM facility_requests ORDER BY created_at DESC, request_id ASC`);
        sendJson(res, 200, { requests: rows });
        return;
      }

      const facilityReviewMatch = url.pathname.match(/^\/api\/admin\/facility-requests\/([^/]+)\/(approve|reject)$/);
      if (req.method === 'POST' && facilityReviewMatch) {
        const admin = await userFromRequest(pool, req);
        if (!admin) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        if (admin.role !== 'DISTRICT_ADMIN') { sendJson(res, 403, { error: 'only DISTRICT_ADMIN may review facility requests' }); return; }
        const request_id = decodeURIComponent(facilityReviewMatch[1]);
        const action = facilityReviewMatch[2];
        const client = await pool.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          const reqRow = (await client.query('SELECT * FROM facility_requests WHERE request_id=$1 FOR UPDATE', [request_id])).rows[0];
          if (!reqRow) { await client.query('ROLLBACK'); sendJson(res, 404, { error: 'facility request not found' }); return; }
          if (reqRow.status !== 'PENDING_APPROVAL') {
            await client.query('ROLLBACK');
            sendJson(res, 409, { error: `request already ${reqRow.status.toLowerCase()}`, status: reqRow.status });
            return;
          }
          if (action === 'reject') {
            await client.query(
              "UPDATE facility_requests SET status='REJECTED', reviewed_by=$2, reviewed_at=NOW() WHERE request_id=$1",
              [request_id, admin.email]);
            await client.query('COMMIT'); committed = true;
            sendJson(res, 200, { ok: true, request_id, status: 'REJECTED' });
            return;
          }
          const role = facilityRoleFor(reqRow.facility_type);
          if (!role) { await client.query('ROLLBACK'); sendJson(res, 400, { error: 'invalid facility_type on request' }); return; }
          const exists = (await client.query('SELECT user_id FROM users WHERE phone=$1 LIMIT 1', [reqRow.phone])).rows[0];
          if (exists) { await client.query('ROLLBACK'); sendJson(res, 409, { error: 'phone number already registered' }); return; }
          const user_id = `u-${randomBytes(6).toString('hex')}`;
          const email = facilityEmailFor(reqRow.phone);
          await client.query(
            `INSERT INTO users (user_id,name,email,password_hash,role,facility_id,district_id,facility_code,phone,active)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)`,
            [user_id, reqRow.head_name, email, reqRow.password_hash, role, reqRow.facility_name, reqRow.district_block, reqRow.facility_code, reqRow.phone]);
          await client.query(
            "UPDATE facility_requests SET status='APPROVED', reviewed_by=$2, reviewed_at=NOW() WHERE request_id=$1",
            [request_id, admin.email]);
          await upsertOnboardedFacility(client, {
            facility_code: reqRow.facility_code,
            facility_name: reqRow.facility_name,
            facility_type: reqRow.facility_type,
            district_block: reqRow.district_block,
            state: 'Chhattisgarh',
            hfr_id: /^[RL]-[A-Z0-9]{3}-[0-9A-HJKMNP-TV-Z]{4}$/.test(reqRow.facility_code) ? null : reqRow.facility_code,
          });
          await client.query('COMMIT'); committed = true;
          const userRow = {
            user_id, name: reqRow.head_name, email, phone: reqRow.phone, role,
            facility_id: reqRow.facility_name, district_id: reqRow.district_block,
            facility_code: reqRow.facility_code,
          };
          sendJson(res, 200, {
            ok: true, request_id, user_id, role,
            facility_id: reqRow.facility_name, facility_code: reqRow.facility_code,
            user: publicUser(userRow),
          });
        } catch (e) {
          if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
          sendJson(res, 500, { error: e.code === '23505' ? 'phone number already registered' : 'facility review failed' });
        } finally { try { client.release(); } catch {} }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/devices/route-key') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        sendJson(res, 200, { route_key_hex: routeKeyHex });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/devices/revoke') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        if (!['DISTRICT_ADMIN', 'SUPERVISOR_MO'].includes(user.role)) { sendJson(res, 403, { error: 'only DISTRICT_ADMIN / SUPERVISOR_MO may revoke devices' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const r = await pool.query("UPDATE device_keys SET status='REVOKED', revoked_at=NOW() WHERE device_id=$1 AND status='ACTIVE'", [b.device_id || '']);
        sendJson(res, 200, { revoked: r.rowCount });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/events') {
        let raw;
        try { raw = await readRaw(req); } // 100 KB cap → 413 via BODY_TOO_LARGE
        catch (e) { sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: e.code === 'BODY_TOO_LARGE' ? 'payload too large' : 'invalid body' }); return; }
        let parsed;
        try { parsed = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        const client = await pool.connect();
        try {
          const auth = { user: { user_id: user.user_id, role: user.role, facility_id: user.facility_id }, totpSecretHex: user.totp_2fa_secret };
          const { status, body } = await syncBatch(client, parsed.events, { auth, totpCode: parsed.totp_2fa_code ?? parsed.totpCode ?? null, afterCommit: afterCommitNotify });
          sendJson(res, status, body);
        } finally { client.release(); }
        return;
      }



      // ---- Stage 11/15: DPDP encrypted PII endpoints ----
      // Facility-scoped patient intake roles. COURIER / LAB_TECH / PATHOLOGIST
      // must never enumerate or create patient identities.
      const PATIENT_INTAKE_ROLES = new Set(['PHC_STAFF', 'SUPERVISOR_MO', 'DISTRICT_ADMIN']);
      const patientFacilityFor = (user, requested) => {
        if (user.role === 'DISTRICT_ADMIN') return String(requested || user.facility_id || '').trim();
        return String(user.facility_id || '').trim();
      };

      if (req.method === 'POST' && url.pathname === '/api/patients/pii') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!PATIENT_INTAKE_ROLES.has(user.role)) { sendJson(res, 403, { error: 'only PHC_STAFF / SUPERVISOR_MO / DISTRICT_ADMIN may record patient PII' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const patient_code = String(b.patient_code || b.patientCode || '').toUpperCase();
        const pii = b.pii && typeof b.pii === 'object' ? b.pii
          : Object.fromEntries(Object.entries(b).filter(([k]) => !['patient_code', 'patientCode'].includes(k)));
        if (!patient_code || !Object.keys(pii).length) { sendJson(res, 400, { error: 'patient_code and pii fields required' }); return; }
        const pid = validatePidCheck(patient_code);
        if (!pid.valid) { sendJson(res, 400, { error: pid.reason }); return; }
        const facility_id = patientFacilityFor(user, b.facility_id);
        const stored = await storePatientPII(pool, { patient_code: pid.normalized, facility_id: facility_id || 'UNKNOWN', pii });
        sendJson(res, 200, { stored: true, patient_code: stored.patient_code, facility_id: stored.facility_id, updated_at: stored.updated_at });
        return;
      }

      // Delta sync / facility-scoped patient list (encrypted at rest, decrypted
      // for authorised facility staff only). ?since=ISO&limit=N (default 200, max 500).
      if (req.method === 'GET' && url.pathname === '/api/patients') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!PATIENT_INTAKE_ROLES.has(user.role)) { sendJson(res, 403, { error: 'patient search/list is restricted to PHC_STAFF / SUPERVISOR_MO / DISTRICT_ADMIN' }); return; }
        const facility_id = user.role === 'DISTRICT_ADMIN'
          ? (String(url.searchParams.get('facility_id') || '').trim() || null)
          : String(user.facility_id || '').trim();
        if (user.role !== 'DISTRICT_ADMIN' && !facility_id) { sendJson(res, 403, { error: 'facility scope missing for this account' }); return; }
        const sinceRaw = url.searchParams.get('since');
        if (sinceRaw && !Number.isFinite(Date.parse(sinceRaw))) { sendJson(res, 400, { error: 'since must be an ISO timestamp' }); return; }
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw === null ? 200 : Number(limitRaw);
        if (!Number.isFinite(limit) || limit < 1) { sendJson(res, 400, { error: 'limit must be a positive number' }); return; }
        const out = await listPatientPII(pool, { facility_id, since: sinceRaw || null, limit });
        sendJson(res, 200, { patients: out.patients, nextSince: out.nextSince, count: out.patients.length, limit: out.limit });
        return;
      }

      // Full patient intake (same encrypted store as /api/patients/pii).
      if (req.method === 'POST' && url.pathname === '/api/patients') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!PATIENT_INTAKE_ROLES.has(user.role)) { sendJson(res, 403, { error: 'patient registration is restricted to PHC_STAFF / SUPERVISOR_MO / DISTRICT_ADMIN' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const rawCode = String(b.patient_code || b.patientCode || '').toUpperCase();
        const pid = validatePidCheck(rawCode);
        if (!pid.valid) { sendJson(res, 400, { error: pid.reason }); return; }
        const pii = b.pii && typeof b.pii === 'object' ? b.pii
          : Object.fromEntries(Object.entries(b).filter(([k]) => !['patient_code', 'patientCode', 'facility_id'].includes(k)));
        if (!String(pii.name || '').trim() && !String(pii.maskedName || '').trim()) { sendJson(res, 400, { error: 'patient name required' }); return; }
        const facility_id = patientFacilityFor(user, b.facility_id);
        if (!facility_id) { sendJson(res, 400, { error: 'facility_id required' }); return; }
        const stored = await storePatientPII(pool, { patient_code: pid.normalized, facility_id, pii });
        sendJson(res, 200, { stored: true, patient_code: stored.patient_code, facility_id: stored.facility_id, updated_at: stored.updated_at });
        return;
      }
      const piiMatch = url.pathname.match(/^\/api\/patients\/([^/]+)\/pii$/);
      if (req.method === 'GET' && piiMatch) {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!['SUPERVISOR_MO', 'PATHOLOGIST', 'DISTRICT_ADMIN'].includes(user.role)) {
          sendJson(res, 403, { error: 'PII read restricted to SUPERVISOR_MO / PATHOLOGIST / DISTRICT_ADMIN' }); return;
        }
        let out = null;
        try { out = await getPatientPII(pool, decodeURIComponent(piiMatch[1]).toUpperCase()); }
        catch { sendJson(res, 500, { error: 'decryption failed' }); return; }
        if (!out) { sendJson(res, 404, { error: 'not found' }); return; }
        sendJson(res, 200, out);
        return;
      }

      // ---- Stage 11: FHIR R4 / LIMS export gate (409 unless AUTHORISED) ----
      const fhirMatch = url.pathname.match(/^\/api\/interop\/fhir\/DiagnosticReport\/([^/]+)$/);
      const limsMatch = url.pathname.match(/^\/api\/interop\/lims\/export\/([^/]+)$/);
      const interopMatch = fhirMatch || limsMatch;
      if (interopMatch && (req.method === 'GET' || req.method === 'POST')) {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!['LAB_TECH', 'PATHOLOGIST', 'SUPERVISOR_MO', 'DISTRICT_ADMIN'].includes(user.role)) {
          sendJson(res, 403, { error: 'interop export restricted to LAB_TECH / PATHOLOGIST / SUPERVISOR_MO / DISTRICT_ADMIN' }); return;
        }
        const id = decodeURIComponent(interopMatch[1]);
        const proj = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [id])).rows[0];
        if (!proj) { sendJson(res, 404, { error: 'specimen not found' }); return; }
        if (proj.status !== 'AUTHORISED') {
          sendJson(res, 409, { error: `specimen is ${proj.status} — never export unverified/rejected specimens`, status: proj.status, reason: 'not-authorised' });
          return;
        }
        const built = await buildFhirReport(pool, id);
        const rec = await recordAndDispatchExport(pool, id, built.report);
        if (limsMatch && req.method === 'POST') {
          sendJson(res, 200, { ok: true, specimen_id: id, export_id: rec.export_id, status: rec.status, target: rec.target_url, fhir: built.report });
        } else {
          sendJson(res, 200, { ...built.report, _export: { export_id: rec.export_id, status: rec.status, target: rec.target_url } });
        }
        return;
      }

      // ---- Stage 11: BLE cold-box telemetry ingestion ----
      if (req.method === 'POST' && url.pathname === '/api/telemetry/ble') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!['COURIER', 'PHC_STAFF', 'LAB_TECH'].includes(user.role)) { sendJson(res, 403, { error: 'BLE telemetry requires COURIER / PHC_STAFF / LAB_TECH' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const readings = Array.isArray(b.readings) ? b.readings : [];
        const specimenIds = Array.isArray(b.specimen_ids) ? b.specimen_ids : (b.specimen_id ? [b.specimen_id] : []);
        if (!b.device_id || !specimenIds.length || !readings.length) {
          sendJson(res, 400, { error: 'device_id, specimen_ids[] and readings[] required' }); return;
        }
        const { dev, error: devErr } = await deviceForUser(pool, user, b.device_id);
        if (devErr) { sendJson(res, 403, { error: devErr }); return; }
        const projs = await pool.query('SELECT specimen_id FROM specimens WHERE specimen_id = ANY($1::text[])', [specimenIds]);
        const known = new Set(projs.rows.map(r => r.specimen_id));
        const unknown = specimenIds.filter(s => !known.has(s));
        if (unknown.length) { sendJson(res, 404, { error: 'unknown specimen(s)', unknown }); return; }
        const feRole = { COURIER: 'courier', PHC_STAFF: 'collector', LAB_TECH: 'labtech' }[user.role];
        let { seq, prev } = await chainHead(pool);
        const wires = [];
        let excursions = 0;
        for (const sid of specimenIds) {
          for (const rd of readings) {
            const temp = Number(rd.temp_c);
            if (!Number.isFinite(temp) || !rd.ts) { sendJson(res, 400, { error: 'each reading needs ts and numeric temp_c' }); return; }
            const inRange = temp >= 2 && temp <= 8;
            if (!inRange) excursions++;
            const payloadText = `${temp}°C — ${inRange ? 'within 2–8°C' : 'OUTSIDE 2–8°C cold chain! Specimen flagged'} · BLE sensor ${rd.sensor_id || b.device_id}`;
            const wire = signedWireEvent({ seq, prev, id: sid, type: inRange ? 'TEMP_OK' : 'TEMP_EXCURSION',
              actor: user.email, role: feRole, payloadText, payloadJson: { text: payloadText }, device: dev, ts: rd.ts });
            wires.push(wire);
            prev = wire.event_hash; seq++;
          }
        }
        const client = await pool.connect();
        try {
          const auth = { user: { user_id: user.user_id, role: user.role, facility_id: user.facility_id }, totpSecretHex: user.totp_2fa_secret };
          const { status, body } = await syncBatch(client, wires, { auth, afterCommit: afterCommitNotify });
          sendJson(res, status, { ...body, excursions, events: wires.map(w => w.event_hash) });
        } finally { client.release(); }
        return;
      }

      // ---- Stage 9: dedicated action endpoints (409 hard locks on projection) ----
      const actionMatch = url.pathname.match(/^\/api\/specimens\/([^/]+)\/(enter-result|authorise)$/);
      if (req.method === 'POST' && actionMatch) {
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const needRole = action === 'enter-result' ? 'LAB_TECH' : 'PATHOLOGIST';
        if (user.role !== needRole) { sendJson(res, 403, { error: `only ${needRole} may ${action}` }); return; }
        const proj = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [id])).rows[0];
        if (!proj) { sendJson(res, 404, { error: 'specimen not found' }); return; }
        if (proj.assigned_lab && user.facility_id !== proj.assigned_lab) {
          sendJson(res, 403, { error: `facility ${user.facility_id} != assigned_lab ${proj.assigned_lab}` }); return;
        }
        const { dev, error: devErr } = await deviceForUser(pool, user, b.device_id);
        if (devErr) { sendJson(res, 403, { error: devErr }); return; }
        if (TERMINAL.includes(proj.status)) {
          sendJson(res, 409, { error: `specimen is ${proj.status} — terminal state`, status: proj.status, reason: 'terminal-state' }); return;
        }
        if (action === 'enter-result' && proj.status !== 'QC_ACCEPTED') {
          sendJson(res, 409, { error: `specimen is ${proj.status}, not QC_ACCEPTED`, status: proj.status, reason: 'qc-not-accepted' }); return;
        }
        if (action === 'authorise' && proj.status !== 'RESULT_LOCKED') {
          sendJson(res, 409, { error: `specimen is ${proj.status}, not RESULT_LOCKED`, status: proj.status, reason: 'result-not-locked' }); return;
        }
        if (action === 'enter-result' && !String(b.result_text || b.result || '').trim()) {
          sendJson(res, 400, { error: 'result_text required' }); return;
        }
        if (action === 'authorise' && twoFa.isLocked(user.user_id)) {
          tooMany(res, req, Math.ceil(10 * 60), { error: '2fa-locked — too many failed 2FA attempts, cooldown active', reason: '2fa-locked' });
          return;
        }
        const { seq, prev } = await chainHead(pool);
        let wire;
        if (action === 'enter-result') {
          const resultText = String(b.result_text || b.result).trim();
          const resultHash = sha256Hex(`${id}|${resultText}|${prev}`);
          const payloadText = `Result locked (edit-proof hash ${resultHash.slice(0, 10)}…) — awaiting pathologist authorisation`;
          wire = signedWireEvent({ seq, prev, id, type: 'RESULT_LOCKED', actor: user.email, role: 'labtech',
            payloadText, payloadJson: { text: payloadText, result: resultText, result_hash: resultHash }, device: dev });
        } else {
          const locked = (await pool.query(
            "SELECT payload_json FROM custody_events WHERE specimen_id=$1 AND event_type='RESULT_LOCKED' ORDER BY seq DESC LIMIT 1", [id])).rows[0];
          const prefix = (locked?.payload_json?.text || '').match(/hash\s+([0-9a-f]{10})/)?.[1] || '??????????';
          const payloadText = `Report authorised by ${user.email} · result hash ${prefix}… now releasable to patient`;
          wire = signedWireEvent({ seq, prev, id, type: 'REPORT_AUTHORISED', actor: user.email, role: 'pathologist',
            payloadText, payloadJson: { text: payloadText }, device: dev });
        }
        const client = await pool.connect();
        try {
          const auth = { user: { user_id: user.user_id, role: user.role, facility_id: user.facility_id }, totpSecretHex: user.totp_2fa_secret };
          const { status, body } = await syncBatch(client, [wire], { auth, totpCode: b.totp_2fa_code ?? b.totpCode ?? null, afterCommit: afterCommitNotify });
          if (status !== 200) {
            const errText = body.rejected?.map(r => r.reason).join('; ') || 'rejected';
            if (action === 'authorise' && /2fa/i.test(errText)) {
              const lk = twoFa.fail(user.user_id);
              if (lk.locked) { sendJson(res, 429, { error: '2fa-locked — too many failed 2FA attempts', reason: '2fa-locked' }, req, { 'Retry-After': String(lk.retryAfterSec) }); return; }
              sendJson(res, 403, { error: errText, remaining2faAttempts: lk.remaining }, req); return;
            }
            sendJson(res, status, { error: errText, ...body }); return;
          }
          if (action === 'authorise') twoFa.succeed(user.user_id);
          sendJson(res, 200, { ok: true, specimen_id: id, status: action === 'enter-result' ? 'RESULT_LOCKED' : 'AUTHORISED', event_hash: wire.event_hash, ...body });
        } finally { client.release(); }
        return;
      }

      // ---- Stage 9: server-enforced patient lookup gate (no auth; no PII leak) ----
      if ((req.method === 'GET' && url.pathname === '/api/patient-lookup') ||
          (req.method === 'POST' && url.pathname === '/api/patient-lookup')) {
        const lk = lookupLimiter.hit(`lookup:ip:${clientIp(req)}`);
        if (!lk.allowed) { tooMany(res, req, lk.retryAfterSec, { error: 'too many lookups — try again later' }); return; }
        let specimenId = url.searchParams.get('specimen_id');
        let patientCode = url.searchParams.get('patient_code');
        if (req.method === 'POST') {
          let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
          specimenId = specimenId || b.specimen_id || b.specimenId;
          patientCode = patientCode || b.patient_code || b.patientCode;
        }
        const notFound = () => sendJson(res, 404, { error: 'not_found' });
        if (!specimenId || !patientCode) { notFound(); return; }
        const proj = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [specimenId.toUpperCase()])).rows[0];
        if (!proj) { notFound(); return; }
        const collected = (await pool.query(
          "SELECT payload_json FROM custody_events WHERE specimen_id=$1 AND event_type='COLLECTED' ORDER BY seq ASC LIMIT 1", [proj.specimen_id])).rows[0];
        const realCode = (collected?.payload_json?.text || '').match(/patient\s+(PAT-[A-Z0-9-]+)/i)?.[1];
        if (!realCode || realCode.toUpperCase() !== String(patientCode).toUpperCase()) { notFound(); return; }

        if (proj.status === 'AUTHORISED') {
          const locked = (await pool.query(
            "SELECT payload_json, actor_id, device_ts FROM custody_events WHERE specimen_id=$1 AND event_type='RESULT_LOCKED' ORDER BY seq DESC LIMIT 1", [proj.specimen_id])).rows[0];
          const authorised = (await pool.query(
            "SELECT payload_json, actor_id, device_ts FROM custody_events WHERE specimen_id=$1 AND event_type='REPORT_AUTHORISED' ORDER BY seq DESC LIMIT 1", [proj.specimen_id])).rows[0];
          sendJson(res, 200, {
            released: true, status: 'AUTHORISED', specimen_id: proj.specimen_id,
            report: {
              result_text: locked?.payload_json?.result ?? null,
              result_hash: locked?.payload_json?.result_hash ?? null,
              authorised_by: authorised?.actor_id ?? null,
              authorised_at: authorised?.device_ts ?? null,
            },
            message: null,
          });
          return;
        }
        if (['REJECTED', 'QUARANTINED'].includes(proj.status)) {
          sendJson(res, 200, {
            released: false, status: proj.status, specimen_id: proj.specimen_id, report: null,
            message: proj.status === 'REJECTED'
              ? 'This sample was REJECTED at lab QC — no report exists or ever will for this barcode. A recollection tube is required.'
              : 'This sample was QUARANTINED — no report exists for this barcode. A recollection tube is required.',
          });
          return;
        }
        sendJson(res, 200, { released: false, status: proj.status, specimen_id: proj.specimen_id, report: null, message: 'Report not yet authorised' });
        return;
      }


      // ---- Stage 10: oversight API (alerts/outbox/sweep) ----
      const oversight = async (res) => {
        const u = await userFromRequest(pool, req);
        if (!u) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return null; }
        if (!['SUPERVISOR_MO', 'DISTRICT_ADMIN'].includes(u.role)) { sendJson(res, 403, { error: 'oversight APIs are for SUPERVISOR_MO / DISTRICT_ADMIN' }); return null; }
        return u;
      };
      if (req.method === 'GET' && url.pathname === '/api/alerts') {
        if (!(await oversight(res))) return;
        const { rows } = await pool.query('SELECT * FROM exception_alerts ORDER BY alert_id DESC LIMIT 200');
        sendJson(res, 200, { alerts: rows }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/notifications') {
        if (!(await oversight(res))) return;
        const { rows } = await pool.query('SELECT * FROM notification_outbox ORDER BY notif_id DESC LIMIT 200');
        sendJson(res, 200, { notifications: rows }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worker/sweep') {
        if (!(await oversight(res))) return;
        const result = await runSlaSweep(pool, {});
        sendJson(res, 200, result); return;
      }

      // ---- Stage 10: 2G SMS/USSD fallback (feature-phone gateway webhook) ----
      if (req.method === 'POST' && url.pathname === '/api/sms/inbound') {
        const sk = smsLimiter.hit(`sms:ip:${clientIp(req)}`);
        if (!sk.allowed) { tooMany(res, req, sk.retryAfterSec, { sms: 'sample_setu: too many messages — slow down.' }); return; }
        let raw;
        try { raw = await readRaw(req); }
        catch (e) { sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { sms: e.code === 'BODY_TOO_LARGE' ? 'sample_setu: message too large' : 'sample_setu: invalid request' }); return; }
        let b; try { b = raw ? JSON.parse(raw) : {}; } catch { sendJson(res, 400, { sms: 'sample_setu: invalid request' }); return; }
        const sig = verifySmsWebhook({ headers: req.headers, rawBody: raw, url: `http://${req.headers.host}${url.pathname}`, params: Object.fromEntries(Object.entries(b).map(([k, v]) => [k, String(v)])), env });
        if (!sig.ok) { sendJson(res, 401, { sms: `sample_setu: webhook signature rejected (${sig.reason})` }); return; }
        const phone = String(b.from_phone || b.fromPhone || '').trim();
        const text = String(b.text || '').trim();
        const phoneKey = `sms:phone:${phone}`;
        const pk = smsLimiter.hit(phoneKey);
        if (!pk.allowed) { tooMany(res, req, pk.retryAfterSec, { sms: 'sample_setu: too many messages from this number — slow down.' }); return; }
        const user = phone ? (await pool.query('SELECT * FROM users WHERE phone=$1 AND active=TRUE', [phone])).rows[0] : null;
        if (!user) { sendJson(res, 401, { sms: 'sample_setu: unknown phone number. Ask your facility to register this number.' }); return; }
        const smsReply = (status, msg) => sendJson(res, status, { sms: `sample_setu: ${msg}` });
        const handoffM = text.match(/^HANDOFF\s+(\S+)\s+(\d{6})$/i);
        const delayM = text.match(/^DELAY\s+(\S+)\s+(\S+)(?:\s+(.+))?$/i);
        if (!handoffM && !delayM) { smsReply(400, 'unknown command. Use HANDOFF <ID> <TOTP> or DELAY <ID> <CODE> [landmark].'); return; }
        const id = (handoffM ? handoffM[1] : delayM[1]).toUpperCase();
        const proj = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [id])).rows[0];
        if (!proj) { smsReply(404, `unknown specimen ${id}.`); return; }
        const dev = await provisionDevice(pool, { user_id: user.user_id, facility_id: user.facility_id, device_id: `sms-${user.user_id}` });
        if (dev.error) { smsReply(403, `device ${dev.error}`); return; }
        const auth = { user: { user_id: user.user_id, role: user.role, facility_id: user.facility_id }, totpSecretHex: user.totp_2fa_secret };
        const { seq, prev } = await chainHead(pool);
        let wire = null;
        if (handoffM) {
          let stage = null, type = null, feRole = null, payloadText = null;
          if (proj.status === 'COLLECTED') {
            if (user.role !== 'COURIER') { smsReply(403, 'only couriers can accept PHC handoff.'); return; }
            stage = 1; type = 'HANDOFF_TO_COURIER'; feRole = 'courier';
            payloadText = `2-party TOTP handoff verified · dispatched, now with ${user.email} · → ${proj.assigned_lab || 'District Lab'}`;
          } else if (proj.status === 'WITH_COURIER') {
            if (user.role !== 'LAB_TECH') { smsReply(403, 'only lab technicians can receive specimens.'); return; }
            stage = 2; type = 'RECEIVED_AT_LAB'; feRole = 'labtech';
            payloadText = `Lab receipt verified (TOTP) · received by ${user.email} at ${proj.assigned_lab || user.facility_id || 'District Lab'}`;
          } else { smsReply(409, `${id} is ${proj.status} — handoff not possible.`); return; }
          if (verifyTotp(id, stage, handoffM[2]) !== 'ok') { smsReply(403, 'invalid or expired TOTP. Ask sender to re-issue.'); return; }
          wire = signedWireEvent({ seq, prev, id, type, actor: user.email, role: feRole,
            payloadText, payloadJson: { text: payloadText }, device: dev });
        } else {
          if (user.role !== 'COURIER') { smsReply(403, 'only couriers can report delays.'); return; }
          if (proj.status !== 'WITH_COURIER') { smsReply(409, `${id} is ${proj.status} — delay only possible in transit.`); return; }
          const CODE = { BREAKDOWN: 'Vehicle breakdown', ROAD: 'Road / weather disruption', DELAY: 'Courier delayed at another facility', COLDBOX: 'Cold-box problem' };
          const reason = CODE[delayM[2].toUpperCase()] || DELAY_REASONS.find(r => r.toUpperCase().startsWith(delayM[2].toUpperCase()));
          if (!reason) { smsReply(400, 'unknown reason code. Use BREAKDOWN, ROAD, DELAY or COLDBOX.'); return; }
          const landmark = (delayM[3] || '').trim();
          const payloadText = `${reason}${landmark ? ` near ${landmark}` : ''} · location noted for context only — custody is proven by TOTP+chain, not GPS`;
          wire = signedWireEvent({ seq, prev, id, type: 'DELAY_REPORTED', actor: user.email, role: 'courier',
            payloadText, payloadJson: { text: payloadText }, device: dev });
        }
        const client = await pool.connect();
        try {
          const { status, body } = await syncBatch(client, [wire], { auth, afterCommit: afterCommitNotify });
          if (status !== 200) { smsReply(status === 422 ? 409 : status, body.rejected?.map(r => r.reason).join('; ') || 'rejected'); return; }
          smsReply(200, `OK ${id} ${wire.event_type} recorded.`);
        } finally { client.release(); }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/ledger/head') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        const head = (await pool.query('SELECT seq, event_hash FROM custody_events ORDER BY seq DESC LIMIT 1')).rows[0];
        sendJson(res, 200, head
          ? { seq: head.seq, prev_hash: head.event_hash }
          : { seq: 0, prev_hash: GENESIS });
        return;
      }

      // Server-Sent Events: authenticated live refresh signal after any sync commit.
      if (req.method === 'GET' && url.pathname === '/api/events/stream') {
        const token = String(url.searchParams.get('token') || '').trim();
        const authHeader = req.headers.authorization || (token ? `Bearer ${token}` : '');
        const user = await userFromRequest(pool, { headers: { authorization: authHeader } });
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...HDRS,
          ...corsHeadersFor(req),
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => { try { res.write('event: ping\ndata: {}\n\n'); } catch { /* closed */ } }, 25_000);
        req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
        return;
      }

      const scanVerifyMatch = url.pathname.match(/^\/api\/specimens\/([^/]+)\/scan-verify$/);
      if (req.method === 'POST' && scanVerifyMatch) {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!['COURIER', 'LAB_TECH', 'PATHOLOGIST', 'DISTRICT_ADMIN'].includes(user.role)) {
          sendJson(res, 403, { error: 'scan verification is restricted to courier / lab roles' }); return;
        }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const id = decodeURIComponent(scanVerifyMatch[1]).toUpperCase();
        const barcode = String(b.barcode || b.tube || id).trim().toUpperCase();
        if (barcode !== id) { sendJson(res, 409, { ok: false, match: false, code: 'barcode-mismatch', reason: `Tube barcode ${barcode} does not match ${id}.` }); return; }
        const row = (await pool.query('SELECT * FROM specimens WHERE specimen_id=$1', [id])).rows[0];
        if (!row) { sendJson(res, 404, { ok: false, match: false, code: 'not-found', reason: 'Tube not found on server.' }); return; }
        const events = (await pool.query('SELECT event_type, payload_json FROM custody_events WHERE specimen_id=$1 ORDER BY seq ASC', [id])).rows;
        const collected = events.find(e => e.event_type === 'COLLECTED');
        const collectedText = collected?.payload_json?.text || '';
        const phc = collectedText.split('·')[1]?.trim() || '';
        const packet = b.packet?.payload && typeof b.packet.payload === 'object' ? b.packet.payload : (b.packet || {});
        const ids = Array.isArray(packet.ids) ? packet.ids.map(x => String(x).toUpperCase()) : [];
        if (ids.length && !ids.includes(id)) {
          sendJson(res, 409, { ok: false, match: false, code: 'tube-not-in-packet', reason: `Tube ${id} is not listed in packet ${packet.pkg || '—'}.` }); return;
        }
        if (packet.to && row.assigned_lab && String(packet.to).toLowerCase() !== String(row.assigned_lab).toLowerCase()) {
          sendJson(res, 409, { ok: false, match: false, code: 'wrong-destination', reason: `Packet destination ${packet.to} does not match assigned lab ${row.assigned_lab}.` }); return;
        }
        if (packet.from && phc && String(packet.from).toLowerCase() !== String(phc).toLowerCase()) {
          sendJson(res, 409, { ok: false, match: false, code: 'wrong-origin', reason: `Packet origin ${packet.from} does not match PHC ${phc}.` }); return;
        }
        sendJson(res, 200, { ok: true, match: true, specimen_id: id, status: row.status, assigned_lab: row.assigned_lab || null, phc: phc || null, packet: packet.pkg || null });
        return;
      }

      // ---- Diagnostic To-Do Checklist (clinical task state; RBAC-gated) ----
      // Never touches the hash-chained custody ledger; each row is attributed
      // to the signed-in clinician with a timestamp. COURIER / DISTRICT_ADMIN
      // are refused (clinical test names + unredacted checklist stay clinical).
      const checklistAllowed = (u) => ['LAB_TECH', 'PATHOLOGIST', 'SUPERVISOR_MO'].includes(u.role);
      if (req.method === 'POST' && url.pathname === '/api/checklist') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!checklistAllowed(user)) { sendJson(res, 403, { error: 'diagnostic checklist is restricted to LAB_TECH / PATHOLOGIST / SUPERVISOR_MO' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const specimen_id = String(b.specimen_id || '').trim().toUpperCase();
        const item_id = String(b.item_id || '').trim();
        const kind = b.kind === 'custom' ? 'custom' : 'manual';
        const label = String(b.label || '').trim();
        const done = b.done === true;
        if (!specimen_id || !item_id) { sendJson(res, 400, { error: 'specimen_id and item_id required' }); return; }
        if (kind === 'custom' && !label) { sendJson(res, 400, { error: 'custom checklist items need a label' }); return; }
        if (label.length > 200) { sendJson(res, 400, { error: 'label must be 200 characters or fewer' }); return; }
        if (item_id.length > 80) { sendJson(res, 400, { error: 'item_id must be 80 characters or fewer' }); return; }
        await pool.query(
          `INSERT INTO diagnostic_todo_items
             (specimen_id, item_id, kind, label, done, done_by, done_role, done_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,NOW()),NOW())
           ON CONFLICT (specimen_id, item_id) DO UPDATE SET
             kind=EXCLUDED.kind, label=EXCLUDED.label, done=EXCLUDED.done,
             done_by=EXCLUDED.done_by, done_role=EXCLUDED.done_role,
             done_at=COALESCE(EXCLUDED.done_at, diagnostic_todo_items.done_at),
             updated_at=NOW()`,
          [specimen_id, item_id, kind, label, done, user.email, user.role,
            b.done_at && Number.isFinite(Date.parse(b.done_at)) ? new Date(b.done_at).toISOString() : null]);
        sendJson(res, 200, { ok: true, specimen_id, item_id, done, done_by: user.email, done_role: user.role });
        return;
      }
      const checklistMatch = url.pathname.match(/^\/api\/checklist\/([^/]+)$/);
      if (req.method === 'GET' && checklistMatch) {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!checklistAllowed(user)) { sendJson(res, 403, { error: 'diagnostic checklist is restricted to LAB_TECH / PATHOLOGIST / SUPERVISOR_MO' }); return; }
        const specimen_id = decodeURIComponent(checklistMatch[1]).toUpperCase();
        const { rows } = await pool.query(
          'SELECT item_id, kind, label, done, done_by, done_role, done_at FROM diagnostic_todo_items WHERE specimen_id=$1 ORDER BY id ASC', [specimen_id]);
        sendJson(res, 200, { specimen_id, items: rows });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/specimens') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        const rows = (await pool.query('SELECT * FROM specimens ORDER BY specimen_id ASC')).rows;
        const eventRows = (await pool.query(
          `SELECT event_hash, prev_hash, specimen_id, seq, event_type, actor_id, role, device_ts,
                  payload_json, signature, clock_skew_flagged
             FROM custody_events ORDER BY seq ASC`)).rows;
        const eventsById = new Map();
        for (const e of eventRows) {
          if (!eventsById.has(e.specimen_id)) eventsById.set(e.specimen_id, []);
          eventsById.get(e.specimen_id).push(e);
        }
        const derived = rows.map(row => {
          const events = eventsById.get(row.specimen_id) || [];
          const textOf = e => e?.payload_json?.text || '';
          const collected = events.find(e => e.event_type === 'COLLECTED');
          const handoff = events.find(e => e.event_type === 'HANDOFF_TO_COURIER');
          const received = events.find(e => e.event_type === 'RECEIVED_AT_LAB');
          const locked = [...events].reverse().find(e => e.event_type === 'RESULT_LOCKED');
          const authorised = [...events].reverse().find(e => e.event_type === 'REPORT_AUTHORISED');
          const qcAccept = events.find(e => e.event_type === 'QC_ACCEPTED');
          const qcReject = events.find(e => e.event_type === 'QC_REJECTED');
          const collectedText = textOf(collected);
          const segments = collectedText.split('·').map(x => x.trim());
          const volume = collectedText.match(/([\d.]+)\s*mL/);
          const pat = collectedText.match(/patient\s+(PAT-[A-Z0-9-]+)/i);
          const tempReadings = events
            .filter(e => e.event_type === 'TEMP_OK' || e.event_type === 'TEMP_EXCURSION')
            .map(e => ({ t: e.device_ts, temp: Number((textOf(e).match(/^(-?[\d.]+)°C/) || [])[1]), by: e.actor_id, note: 'server event' }))
            .filter(x => Number.isFinite(x.temp));
          const rejectReason = textOf(qcReject).match(/REJECTED at lab QC\s*[—-]\s*([^·]+)/)?.[1]?.trim() || null;
          return {
            ...row,
            test_type: segments[0] || '',
            phc: segments[1] || '',
            pat_code: pat?.[1] || '',
            volume_ml: volume ? Number(volume[1]) : null,
            seal_intact: /seal broken/i.test(collectedText) ? false : /seal intact/i.test(collectedText) ? true : null,
            collected_at: collected?.device_ts || row.updated_at,
            received_at: received?.device_ts || null,
            courier: handoff?.actor_id || null,
            temp_readings: tempReadings,
            excursion: events.some(e => e.event_type === 'TEMP_EXCURSION'),
            qc: qcReject ? { result: 'REJECT', reason: rejectReason } : qcAccept ? { result: 'ACCEPT' } : null,
            result_text: locked?.payload_json?.result ?? null,
            result_hash: locked?.payload_json?.result_hash ?? null,
            authorised_by: authorised?.actor_id || null,
            authorised_at: authorised?.device_ts || null,
            events,
          };
        });
        let scoped = derived;
        if (user.role === 'LAB_TECH' || user.role === 'PATHOLOGIST') {
          scoped = derived.filter(s => !s.assigned_lab || s.assigned_lab === user.facility_id);
        } else if (user.role === 'SUPERVISOR_MO') {
          scoped = derived.filter(s => !s.phc || s.phc === user.facility_id || s.assigned_lab === user.facility_id);
        }
        sendJson(res, 200, { specimens: scoped });
        return;
      }

      const evMatch = url.pathname.match(/^\/api\/specimens\/([^/]+)\/events$/);
      if (req.method === 'GET' && evMatch) {
        const id = decodeURIComponent(evMatch[1]);
        const { rows } = await pool.query(
          'SELECT event_hash, prev_hash, specimen_id, seq, event_type, actor_id, role, device_ts, server_received_at, payload_json, signature, clock_skew_flagged FROM custody_events WHERE specimen_id = $1 ORDER BY seq ASC', [id]);
        sendJson(res, 200, { specimen_id: id, events: rows });
        return;
      }

      // Non-API GETs: serve the built SPA when dist/ exists (production container).
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        const served = await serveStatic(req, res, url.pathname, corsHeadersFor(req));
        if (served) return;
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (e.code === 'BODY_TOO_LARGE' || e.message === 'body too large') { sendJson(res, 413, { error: 'payload too large' }, req); return; }
      sendJson(res, 500, { error: e.message }, req);
    }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try { assertProductionConfig(); }
  catch (e) { console.error(`[fatal] ${e.message}`); process.exit(1); }
  const port = Number(process.env.PORT || 8787);
  const pool = createPool();
  const host = process.env.HOST || '127.0.0.1'; // 0.0.0.0 inside containers
  const server = createServer(pool).listen(port, host, () => {
    console.log(`sample_setu sync API on http://${host}:${port} (db ${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')})`);
  });
  const worker = startWorker(pool);
  const shutdown = async () => { worker.stop(); server.close(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
