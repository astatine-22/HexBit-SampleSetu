// sample_setu sync & read API — Node built-in http + pg (minimal deps).
// Run: DATABASE_URL=postgres://user:pass@host:5433/db npm run server
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { syncBatch, canonicalOf } from './sync.js';
import { hashEvent, GENESIS } from '../src/lib/domain.js';
import { sha256Hex } from '../src/lib/sha256.js';
import { hmacHex } from './auth.js';
import { runSlaSweep, startWorker } from './worker.js';
import { notifyForEvents } from './notify.js';
import { storePatientPII, getPatientPII } from './privacy.js';
import { buildFhirReport, recordAndDispatchExport } from './interop.js';
import { verifyTotp, DELAY_REASONS } from '../src/lib/domain.js';
import { signJwt, verifyJwt, verifyPassword, provisionDevice } from './auth.js';

export const DATABASE_URL = process.env.DATABASE_URL ||
  'postgresql://sample_setu:sample_setu@127.0.0.1:5433/sample_setu';

export function createPool(url = DATABASE_URL) {
  return new pg.Pool({ connectionString: url });
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(data);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 5_000_000) throw new Error('body too large'); }
  return raw ? JSON.parse(raw) : {};
}
async function userFromRequest(pool, req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const claims = verifyJwt(m[1]);
  if (!claims) return null;
  const user = (await pool.query('SELECT user_id, email, role, facility_id, district_id, totp_2fa_secret, active FROM users WHERE user_id=$1', [claims.user_id])).rows[0];
  if (!user || !user.active) return null;
  return user;
}
const publicUser = u => ({ user_id: u.user_id, email: u.email, role: u.role, facility_id: u.facility_id, district_id: u.district_id });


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

export function createServer(pool) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'OPTIONS') { sendJson(res, 204, {}); return; }
      if (req.method === 'GET' && url.pathname === '/health') { sendJson(res, 200, { ok: true }); return; }

      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const user = (await pool.query('SELECT * FROM users WHERE email=$1', [b.email || ''])).rows[0];
        if (!user || !user.active || !verifyPassword(b.password || '', user.password_hash)) {
          sendJson(res, 401, { error: 'invalid email/password' }); return;
        }
        const dev = await provisionDevice(pool, { user_id: user.user_id, facility_id: user.facility_id, device_id: b.device_id || undefined });
        if (dev.error) { sendJson(res, dev.status || 403, { error: dev.error }); return; }
        sendJson(res, 200, { token: signJwt(user), user: publicUser(user), device: { device_id: dev.device_id, secret_hex: dev.secret_hex } });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid token' }); return; }
        sendJson(res, 200, { user: publicUser(user) });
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
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 5_000_000) { sendJson(res, 413, { error: 'body too large' }); return; } }
        let parsed;
        try { parsed = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        const client = await pool.connect();
        try {
          const auth = { user: { user_id: user.user_id, role: user.role, facility_id: user.facility_id }, totpSecretHex: user.totp_2fa_secret };
          const { status, body } = await syncBatch(client, parsed.events, { auth, totpCode: parsed.totp_2fa_code ?? parsed.totpCode ?? null, afterCommit: (c, rows) => notifyForEvents(c, rows) });
          sendJson(res, status, body);
        } finally { client.release(); }
        return;
      }



      // ---- Stage 11: DPDP encrypted PII endpoints ----
      if (req.method === 'POST' && url.pathname === '/api/patients/pii') {
        const user = await userFromRequest(pool, req);
        if (!user) { sendJson(res, 401, { error: 'missing/invalid Bearer token' }); return; }
        if (!['PHC_STAFF', 'SUPERVISOR_MO'].includes(user.role)) { sendJson(res, 403, { error: 'only PHC_STAFF / SUPERVISOR_MO may record patient PII' }); return; }
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        const patient_code = String(b.patient_code || b.patientCode || '').toUpperCase();
        const pii = b.pii && typeof b.pii === 'object' ? b.pii
          : Object.fromEntries(Object.entries(b).filter(([k]) => !['patient_code', 'patientCode'].includes(k)));
        if (!patient_code || !Object.keys(pii).length) { sendJson(res, 400, { error: 'patient_code and pii fields required' }); return; }
        const stored = await storePatientPII(pool, { patient_code, facility_id: user.facility_id || 'UNKNOWN', pii });
        sendJson(res, 200, { stored: true, patient_code: stored.patient_code, facility_id: stored.facility_id });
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
          const { status, body } = await syncBatch(client, wires, { auth, afterCommit: (c, rows) => notifyForEvents(c, rows) });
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
          const { status, body } = await syncBatch(client, [wire], { auth, totpCode: b.totp_2fa_code ?? b.totpCode ?? null, afterCommit: (c, rows) => notifyForEvents(c, rows) });
          if (status !== 200) { sendJson(res, status, { error: body.rejected?.map(r => r.reason).join('; ') || 'rejected', ...body }); return; }
          sendJson(res, 200, { ok: true, specimen_id: id, status: action === 'enter-result' ? 'RESULT_LOCKED' : 'AUTHORISED', event_hash: wire.event_hash, ...body });
        } finally { client.release(); }
        return;
      }

      // ---- Stage 9: server-enforced patient lookup gate (no auth; no PII leak) ----
      if ((req.method === 'GET' && url.pathname === '/api/patient-lookup') ||
          (req.method === 'POST' && url.pathname === '/api/patient-lookup')) {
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
        let b; try { b = await readJson(req); } catch { sendJson(res, 400, { sms: 'sample_setu: invalid request' }); return; }
        const phone = String(b.from_phone || b.fromPhone || '').trim();
        const text = String(b.text || '').trim();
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
          const { status, body } = await syncBatch(client, [wire], { auth, afterCommit: (c, rows) => notifyForEvents(c, rows) });
          if (status !== 200) { smsReply(status === 422 ? 409 : status, body.rejected?.map(r => r.reason).join('; ') || 'rejected'); return; }
          smsReply(200, `OK ${id} ${wire.event_type} recorded.`);
        } finally { client.release(); }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/specimens') {
        const { rows } = await pool.query('SELECT * FROM specimens ORDER BY specimen_id ASC');
        sendJson(res, 200, { specimens: rows });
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

      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const pool = createPool();
  const server = createServer(pool).listen(port, '127.0.0.1', () => {
    console.log(`sample_setu sync API on http://127.0.0.1:${port} (db ${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')})`);
  });
  const worker = startWorker(pool);
  const shutdown = async () => { worker.stop(); server.close(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
