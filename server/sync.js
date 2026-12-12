// Idempotent custody-event sync — verifies hash chain, rejects tampering and
// forbidden transitions, flags clock skew, updates the specimens projection,
// all inside one DB transaction. Reuses the frontend's canonical hashing
// (src/lib/domain.js hashEvent) so device and server agree byte-for-byte.
import { hashEvent, GENESIS, PHCS, hotpCode, totpCounter } from '../src/lib/domain.js';
import { hexToBytes } from '../src/lib/sha256.js';
import { hmacHex, safeEqualHex } from './auth.js';

/** Canonical string an event signature covers — identical to the client's
 *  codes.signEventCanonical (== domain.hashEvent's canonical order). */
export function canonicalOf(n) {
  return [n.specimen_id, n.event_type, n.actor_id, n.role, n.device_ts, n.payloadText, n.prev_hash].join('|');
}
// Replay guard for pathologist 2FA: a (user, counter) pair may authorise once.
const usedTotpCounters = new Set();
export function resetUsedTotpCounters() { usedTotpCounters.clear(); }

function rbacReason(user, n, projEntry) {
  const t = n.event_type, role = user.role, fac = user.facility_id;
  const lab = projEntry?.assigned_lab || parseAssignedLab(n, null);
  const deny = (why) => `${role} at ${fac}: ${why}`;
  switch (t) {
    case 'COLLECTED': case 'PRESEAL_CONFIRMED': {
      if (role !== 'PHC_STAFF') return deny(`only PHC_STAFF may ${t}`);
      const phc = PHCS.find(x => n.payloadText.includes(x));
      if (phc && fac !== phc) return deny(`facility ${fac} != specimen PHC ${phc}`);
      return null;
    }
    case 'HANDOFF_TO_COURIER': case 'DELAY_REPORTED':
      if (role !== 'COURIER') return deny(`only COURIER may ${t}`);
      if (t === 'HANDOFF_TO_COURIER' && n.payload_json?.to && projEntry?.assigned_lab
          && String(n.payload_json.to).toLowerCase() !== String(projEntry.assigned_lab).toLowerCase()) {
        return deny(`packet destination ${n.payload_json.to} != assigned lab ${projEntry.assigned_lab}`);
      }
      return null;
    case 'RECEIVED_AT_LAB': {
      if (role === 'LAB_TECH') {
        const targetLab = lab || (n.payloadText.match(/\bat\s+([^·]+)/)?.[1]?.trim());
        if (targetLab && fac !== targetLab) return deny(`facility ${fac} != assigned lab ${targetLab}`);
        return null;
      }
      if (role === 'COURIER') {
        const p = n.payload_json || {};
        const matched = Array.isArray(p.matched_tubes) ? p.matched_tubes.map(x => String(x).toUpperCase()) : [];
        if (p.qr_verified !== true || p.barcode_verified !== true || !matched.includes(String(n.specimen_id).toUpperCase())) {
          return deny('COURIER RECEIVED_AT_LAB requires verified QR + matching tube barcode');
        }
        if (p.to && projEntry?.assigned_lab && String(p.to).toLowerCase() !== String(projEntry.assigned_lab).toLowerCase()) {
          return deny(`packet destination ${p.to} != assigned lab ${projEntry.assigned_lab}`);
        }
        return null;
      }
      return deny('only LAB_TECH or verified COURIER may RECEIVED_AT_LAB');
    }
    case 'QC_ACCEPTED': case 'QC_REJECTED': case 'RESULT_LOCKED': {
      if (role !== 'LAB_TECH') return deny(`only LAB_TECH may ${t}`);
      const targetLab = lab || (n.payloadText.match(/\bat\s+([^·]+)/)?.[1]?.trim());
      if (targetLab && fac !== targetLab) return deny(`facility ${fac} != assigned lab ${targetLab}`);
      return null;
    }
    case 'REPORT_AUTHORISED': {
      if (role !== 'PATHOLOGIST') return deny('only PATHOLOGIST may REPORT_AUTHORISED');
      if (lab && fac !== lab) return deny(`facility ${fac} != assigned lab ${lab}`);
      return null;
    }
    case 'RECOLLECTION_ORDERED': case 'REASSIGNED':
      return role === 'SUPERVISOR_MO' ? null : deny(`only SUPERVISOR_MO may ${t}`);
    case 'OTP_ISSUED':
      return (role === 'PHC_STAFF' || role === 'COURIER') ? null : deny('only PHC_STAFF/COURIER may issue handoff OTPs');
    case 'OTP_REJECTED': case 'OTP_EXPIRED':
      return (role === 'COURIER' || role === 'LAB_TECH') ? null : deny(`only receiving COURIER/LAB_TECH may log failed OTP attempts`);
    case 'TEMP_OK': case 'TEMP_EXCURSION':
      return ['PHC_STAFF', 'COURIER', 'LAB_TECH'].includes(role) ? null : deny(`role may not record temperatures`);
    case 'QUARANTINED':
      return ['LAB_TECH', 'PATHOLOGIST', 'SUPERVISOR_MO', 'DISTRICT_ADMIN'].includes(role) ? null : deny('role may not quarantine');
    default:
      return deny(`unknown event_type ${t} is not permitted`);
  }
}

function totp2faReason(auth, code) {
  if (!code) return 'totp_2fa_code required for REPORT_AUTHORISED';
  if (!auth.totpSecretHex) return 'pathologist has no 2FA secret enrolled';
  let secret;
  try { secret = hexToBytes(auth.totpSecretHex); } catch { return 'invalid enrolled 2FA secret'; }
  const nowC = totpCounter(Date.now());
  for (const d of [-1, 0, 1]) {
    if (hotpCode(secret, nowC + d) === String(code).trim()) {
      const key = `${auth.user.user_id}:${nowC + d}`;
      if (usedTotpCounters.has(key)) return '2FA code already used — replay refused';
      usedTotpCounters.add(key);
      return null;
    }
  }
  return 'invalid totp_2fa_code';
}

export const SKEW_THRESHOLD_MS = Number(process.env.SKEW_THRESHOLD_MS || 24 * 3600 * 1000);

// Event type -> projection status it produces (null = status unchanged).
export const STATUS_BY_TYPE = {
  COLLECTED: 'COLLECTED',
  HANDOFF_TO_COURIER: 'WITH_COURIER',
  RECEIVED_AT_LAB: 'RECEIVED',
  QC_ACCEPTED: 'QC_ACCEPTED',
  QC_REJECTED: 'REJECTED',
  RESULT_LOCKED: 'RESULT_LOCKED',
  REPORT_AUTHORISED: 'AUTHORISED',
  QUARANTINED: 'QUARANTINED',
};
// Status-changing transitions that are forbidden from terminal states, and
// their required predecessor (mirrors the client state machine hard locks).
const REQUIRES = {
  QC_ACCEPTED: 'RECEIVED',
  RESULT_LOCKED: 'QC_ACCEPTED',
  REPORT_AUTHORISED: 'RESULT_LOCKED',
};
const TERMINAL = ['REJECTED', 'QUARANTINED', 'AUTHORISED'];

function payloadTextOf(raw) {
  const p = raw.payload_json ?? raw.payload ?? raw.payload_text ?? '';
  if (typeof p === 'string') return { text: p, json: { text: p } };
  if (p && typeof p === 'object') {
    if (typeof p.text === 'string') return { text: p.text, json: p };
    return { text: JSON.stringify(p), json: p };
  }
  return { text: String(p ?? ''), json: { text: String(p ?? '') } };
}

/** Accept both wire styles: API fields (event_hash…) and frontend ledger fields (hash…). */
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const event_hash = raw.event_hash ?? raw.hash;
  const prev_hash = raw.prev_hash ?? raw.prevHash;
  const specimen_id = raw.specimen_id ?? raw.specimenId;
  const seq = raw.seq;
  const event_type = raw.event_type ?? raw.type;
  const actor_id = raw.actor_id ?? raw.actor;
  const role = raw.role;
  const tsRaw = raw.device_ts ?? raw.ts;
  if (!event_hash || !prev_hash || !specimen_id || !Number.isInteger(seq) ||
      !event_type || !actor_id || !role || !tsRaw) return null;
  const d = new Date(tsRaw);
  if (Number.isNaN(d.getTime())) return null;
  const { text, json } = payloadTextOf(raw);
  return {
    event_hash, prev_hash, specimen_id, seq, event_type, actor_id, role,
    device_ts: d.toISOString(), payloadText: text, payload_json: json,
    signature: raw.signature ?? raw.otpHash ?? raw.otp_hash ?? event_hash,
    device_id: raw.device_id ?? raw.deviceId ?? null,
  };
}

export function verifyEventHash(n) {
  return hashEvent({
    specimenId: n.specimen_id, type: n.event_type, actor: n.actor_id,
    role: n.role, ts: n.device_ts, payload: n.payloadText, prevHash: n.prev_hash,
  }) === n.event_hash;
}

function parseAssignedLab(n, current) {
  if (n.event_type === 'COLLECTED') {
    const m = n.payloadText.match(/→\s*([^\s·]+(?:\s(?:Hospital|College|District)\sLab)?)\s*$/);
    return m ? m[1].trim() : 'District Lab';
  }
  if (n.event_type === 'REASSIGNED') {
    const m = n.payloadText.match(/lab\s+[^→]+→\s*([^\s·]+(?:\s(?:Hospital|College|District)\sLab)?)/);
    return m ? m[1].trim() : current;
  }
  return current;
}
function parseRecollectionOf(n) {
  const m = n.payloadText.match(/RECOLLECTION of\s+(\S+)/);
  return m ? m[1] : null;
}

/**
 * Sync one batch inside a transaction on `client` (a pg client).
 * Returns { status, body } — body always { inserted, duplicates, rejected, clockSkewFlags }.
 * Any validation failure rolls back the whole batch (nothing half-applied).
 */
export async function syncBatch(client, rawEvents, { now = Date.now(), skewThresholdMs = SKEW_THRESHOLD_MS, auth = null, totpCode = null, afterCommit = null } = {}) {
  const body = { inserted: 0, duplicates: 0, rejected: [], clockSkewFlags: 0 };
  const fail = async (reason, event_hash, status = 422) => {
    await client.query('ROLLBACK');
    body.rejected.push({ event_hash: event_hash ?? null, reason });
    return { status, body };
  };
  if (!Array.isArray(rawEvents)) { body.rejected.push({ event_hash: null, reason: 'events must be an array' }); return { status: 400, body }; }

  const normalized = [];
  for (const raw of rawEvents) {
    const n = normalizeEvent(raw);
    if (!n) { body.rejected.push({ event_hash: raw?.event_hash ?? raw?.hash ?? null, reason: 'malformed event (missing/invalid fields)' }); continue; }
    normalized.push(n);
  }
  if (body.rejected.length) return { status: 422, body };

  // Tamper check BEFORE touching the DB.
  for (const n of normalized) {
    if (!verifyEventHash(n)) {
      body.rejected.push({ event_hash: n.event_hash, reason: 'event_hash mismatch — payload/fields altered after signing' });
    }
  }
  if (body.rejected.length) return { status: 422, body };

  normalized.sort((a, b) => a.seq - b.seq);

  await client.query('BEGIN');
  try {
    // Idempotent dedupe by event_hash (already stored, or repeated in batch).
    const hashes = normalized.map(n => n.event_hash);
    const existing = hashes.length
      ? new Set((await client.query('SELECT event_hash FROM custody_events WHERE event_hash = ANY($1::text[])', [hashes])).rows.map(r => r.event_hash))
      : new Set();
    const seenInBatch = new Set();
    const fresh = [];
    for (const n of normalized) {
      if (existing.has(n.event_hash) || seenInBatch.has(n.event_hash)) body.duplicates++;
      else { seenInBatch.add(n.event_hash); fresh.push(n); }
    }

    const insertedRows = [];
    // Auth mode: resolve every fresh event's device key up front.
    let deviceById = new Map();
    if (auth && fresh.length) {
      const devIds = [...new Set(fresh.map(n => n.device_id).filter(Boolean))];
      if (devIds.length) {
        for (const r of (await client.query('SELECT device_id, secret_hex, status FROM device_keys WHERE device_id = ANY($1::text[])', [devIds])).rows)
          deviceById.set(r.device_id, r);
      }
    }

    if (fresh.length) {
      // Chain continuity + seq contiguity from the DB head.
      const first = fresh[0];
      let expectedPrev = null, expectedSeq = first.seq, prevDeviceTs = null;
      if (first.seq === 1) expectedPrev = GENESIS;
      else {
        const prevRow = (await client.query('SELECT event_hash, device_ts FROM custody_events WHERE seq = $1', [first.seq - 1])).rows[0];
        if (prevRow) { expectedPrev = prevRow.event_hash; prevDeviceTs = prevRow.device_ts; }
      }
      if (expectedPrev === null) return await fail(`broken prev_hash link: no predecessor for seq ${first.seq}`, first.event_hash);

      // Projection state (DB + evolving within batch) for transition guards.
      const ids = [...new Set(fresh.map(n => n.specimen_id))];
      const proj = new Map();
      if (ids.length) {
        for (const r of (await client.query('SELECT specimen_id, status, assigned_lab, recollection_of FROM specimens WHERE specimen_id = ANY($1::text[])', [ids])).rows)
          proj.set(r.specimen_id, { status: r.status, assigned_lab: r.assigned_lab, recollection_of: r.recollection_of });
      }

      for (const n of fresh) {
        if (n.seq !== expectedSeq) return await fail(`seq gap: expected ${expectedSeq}, got ${n.seq} (out-of-order batches are sorted, gaps are not)`, n.event_hash);
        if (n.prev_hash !== expectedPrev) return await fail(`broken prev_hash link at seq ${n.seq}`, n.event_hash);

        if (auth) {
          if (!n.device_id) return await fail('device_id required on every synced event', n.event_hash, 403);
          const dev = deviceById.get(n.device_id);
          if (!dev) return await fail(`unknown device_id ${n.device_id}`, n.event_hash, 403);
          if (dev.status === 'REVOKED') return await fail(`device ${n.device_id} is REVOKED`, n.event_hash, 403);
          if (!safeEqualHex(hmacHex(dev.secret_hex, canonicalOf(n)), n.signature))
            return await fail('event signature verification failed (device HMAC mismatch)', n.event_hash, 403);
          const rbac = rbacReason(auth.user, n, proj.get(n.specimen_id));
          if (rbac) return await fail(rbac, n.event_hash, 403);
          if (n.event_type === 'REPORT_AUTHORISED') {
            const why = totp2faReason(auth, totpCode);
            if (why) return await fail(why, n.event_hash, 403);
          }
        }

        const target = STATUS_BY_TYPE[n.event_type] ?? null;
        const cur = proj.get(n.specimen_id);
        const curStatus = cur?.status ?? null;
        if (target && TERMINAL.includes(curStatus) && ['AUTHORISED', 'RESULT_LOCKED', 'QC_ACCEPTED'].includes(target))
          return await fail(`forbidden transition: ${curStatus} specimen cannot move to ${target} (event ${n.event_type})`, n.event_hash);
        if (target && REQUIRES[target] && curStatus !== REQUIRES[target])
          return await fail(`forbidden transition: ${target} requires ${REQUIRES[target]} first (current: ${curStatus ?? 'none'})`, n.event_hash);

        const skew = (prevDeviceTs && new Date(n.device_ts) < new Date(prevDeviceTs)) ||
                     Math.abs(now - new Date(n.device_ts).getTime()) > skewThresholdMs;
        if (skew) body.clockSkewFlags++;

        const ins = await client.query(
          `INSERT INTO custody_events (event_hash, prev_hash, specimen_id, seq, event_type, actor_id, role, device_ts, payload_json, signature, clock_skew_flagged)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (event_hash) DO NOTHING RETURNING event_hash`,
          [n.event_hash, n.prev_hash, n.specimen_id, n.seq, n.event_type, n.actor_id, n.role, n.device_ts, n.payload_json, n.signature, !!skew]);
        if (ins.rowCount === 0) { body.duplicates++; }
        else { body.inserted++; insertedRows.push(n); }

        // Projection upsert — derived here, inside the same transaction.
        const nextStatus = target ?? curStatus ?? 'COLLECTED';
        const assignedLab = parseAssignedLab(n, cur?.assigned_lab ?? null);
        const recol = parseRecollectionOf(n) ?? cur?.recollection_of ?? null;
        const dispatchedAt = n.event_type === 'HANDOFF_TO_COURIER' ? n.device_ts : null;
        await client.query(
          `INSERT INTO specimens (specimen_id, status, assigned_lab, recollection_of, last_event_hash, last_seq, dispatched_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (specimen_id) DO UPDATE SET status=EXCLUDED.status, assigned_lab=EXCLUDED.assigned_lab,
             recollection_of=EXCLUDED.recollection_of, last_event_hash=EXCLUDED.last_event_hash,
             last_seq=EXCLUDED.last_seq, dispatched_at=COALESCE(EXCLUDED.dispatched_at, specimens.dispatched_at), updated_at=NOW()`,
          [n.specimen_id, nextStatus, assignedLab, recol, n.event_hash, n.seq, dispatchedAt]);
        proj.set(n.specimen_id, { status: nextStatus, assigned_lab: assignedLab, recollection_of: recol });

        expectedPrev = n.event_hash; expectedSeq++; prevDeviceTs = n.device_ts;
      }
    }
    await client.query('COMMIT');
    if (afterCommit && insertedRows.length) {
      try { body.notifications = await afterCommit(client, insertedRows); } catch { /* notification failures never fail a committed sync */ }
    }
    return { status: 200, body };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    if (e.code === '23505') { // unique (specimen_id, seq) with a different hash
      body.rejected.push({ event_hash: null, reason: `conflicting event for (specimen_id, seq): ${e.detail || e.message}` });
      return { status: 422, body };
    }
    throw e;
  }
}
