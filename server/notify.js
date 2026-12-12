// Notification gateway: transactional outbox + provider adapters.
// - No provider env vars  → LOCAL_OUTBOX simulator (deterministic, never fails): marks SENT.
// - MSG91_AUTH_KEY set    → POST to MSG91 flow API (MSG91_API_URL override).
// - TWILIO_ACCOUNT_SID+TOKEN → POST Twilio Messages API (form-encoded, Basic auth).
// Queuing is always a DB insert first (outbox pattern): dispatch can be retried
// by re-running dispatchOutbox() without ever losing a notification.

export const MAX_RETRIES = 5;
export const BASE_BACKOFF_MS = 5000;

const SMS_ACTION_CODES = [
  'TEMP_EXCURSION', 'COLD_CHAIN_EXCURSION', 'QC_REJECTED', 'SLA_WARNING', 'SLA_BREACH',
  'RECOLLECTION_ORDERED', 'REASSIGNED', 'RESULT_LOCKED', 'REPORT_AUTHORISED',
];
const SMS_ACTION_SET = new Set(SMS_ACTION_CODES);

/** TRAI DLT-safe SMS formatter (CR-23).
 *  Outbound SMS carries only the specimen barcode + a machine action code.
 *  Patient tokens, phone numbers, test/disease names and free-text notes are
 *  deliberately discarded — the facility portal holds the contextual detail. */
export function sanitizeSmsBody(body, { specimenId } = {}) {
  const raw = String(body || '');
  const candidate = String(specimenId || '').trim().toUpperCase();
  const extracted = raw.toUpperCase().match(/\bBC-\d{5}\b/)?.[0] || null;
  const sid = /^BC-\d{5}$/.test(candidate) ? candidate : extracted;

  let action = raw.toUpperCase().match(/\b([A-Z][A-Z_]{3,40})\b/)?.[1] || null;
  if (action && !SMS_ACTION_SET.has(action)) action = null;
  if (!action) {
    if (/excursion|cold[\s-]*chain/i.test(raw)) action = 'TEMP_EXCURSION';
    else if (/qc[\s-]*reject|rejected\s+at\s+lab/i.test(raw)) action = 'QC_REJECTED';
    else if (/sla[\s-]*breach|breach/i.test(raw)) action = 'SLA_BREACH';
    else if (/sla[\s-]*warn|sla\s+warning/i.test(raw)) action = 'SLA_WARNING';
    else if (/recollection/i.test(raw)) action = 'RECOLLECTION_ORDERED';
    else if (/reassign/i.test(raw)) action = 'REASSIGNED';
    else if (/result\s+locked/i.test(raw)) action = 'RESULT_LOCKED';
    else if (/authoris/i.test(raw)) action = 'REPORT_AUTHORISED';
    else action = 'ACTION_REQUIRED';
  }

  return sid
    ? `sample_setu: Action required for specimen ${sid} (${action}). Open facility portal.`
    : `sample_setu: Action required (${action}). Open facility portal.`;
}


/** Exponential backoff: base * 2^retryCount, capped at 2 hours. */
export function computeBackoffMs(retryCount, baseMs = BASE_BACKOFF_MS, capMs = 2 * 3600_000) {
  return Math.min(capMs, baseMs * Math.pow(2, Math.max(0, retryCount)));
}

async function dispatchViaProvider(row) {
  const body = row.channel === 'SMS' ? sanitizeSmsBody(row.body) : row.body;
  if (process.env.MSG91_AUTH_KEY) {
    const url = process.env.MSG91_API_URL || 'https://api.msg91.com/api/v5/flow/';
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authkey: process.env.MSG91_AUTH_KEY },
      body: JSON.stringify({ flow_id: process.env.MSG91_FLOW_ID || '', recipients: [{ mobile: String(row.recipient_target).replace(/^\+/, '') }] }),
    });
    if (!resp.ok) throw new Error(`MSG91 HTTP ${resp.status}`);
    return `msg91-${row.notif_id}`;
  }
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const form = new URLSearchParams({ To: row.recipient_target, From: process.env.TWILIO_FROM_NUMBER || '', Body: body });
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!resp.ok) throw new Error(`Twilio HTTP ${resp.status}`);
    const j = await resp.json().catch(() => ({}));
    return j.sid || `twilio-${row.notif_id}`;
  }
  // LOCAL_OUTBOX simulator — deterministic offline/dev behaviour.
  return `local-${row.notif_id}`;
}

/** Queue one outbox row, then attempt immediate dispatch. Returns the row. */
export async function queueNotification(client, { alertId = null, recipientRole, recipientTarget, channel = 'IN_APP', template, body }) {
  const safeBody = channel === 'SMS' ? sanitizeSmsBody(body) : body;
  const ins = await client.query(
    `INSERT INTO notification_outbox (alert_id, recipient_role, recipient_target, channel, template, body)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [alertId, recipientRole, recipientTarget, channel, template, safeBody]);
  const row = ins.rows[0];
  try {
    const ref = await dispatchViaProvider(row);
    const done = await client.query(
      `UPDATE notification_outbox SET status='SENT', provider_ref=$1, sent_at=NOW() WHERE notif_id=$2 RETURNING *`,
      [ref, row.notif_id]);
    return done.rows[0];
  } catch (e) {
    const backoff = computeBackoffMs(0);
    const failed = await client.query(
      `UPDATE notification_outbox SET status='FAILED', retry_count=1, last_error=$1,
         next_retry_at = NOW() + ($2::int * INTERVAL '1 millisecond') WHERE notif_id=$3 RETURNING *`,
      [String(e?.message || 'dispatch failed').slice(0, 500), backoff, row.notif_id]);
    return failed.rows[0];
  }
}

/** Retry dispatch for QUEUED/FAILED rows whose backoff has elapsed.
 *  Increments retry_count; DEAD_LETTER at maxRetries. `now` and `maxRetries`
 *  are injectable for deterministic tests. */
export async function dispatchOutbox(client, limitOrOpts = 50, maybeOpts = {}) {
  const opts = typeof limitOrOpts === 'object' && limitOrOpts !== null ? limitOrOpts : maybeOpts;
  const limit = typeof limitOrOpts === 'number' ? limitOrOpts : (opts.limit || 50);
  const { maxRetries = MAX_RETRIES, now = () => Date.now(), baseMs = BASE_BACKOFF_MS, dispatchFn = dispatchViaProvider } = opts;
  const nowIso = new Date(now()).toISOString();
  const { rows } = await client.query(
    `SELECT * FROM notification_outbox
     WHERE status IN ('QUEUED','FAILED') AND next_retry_at <= $1
     ORDER BY notif_id ASC LIMIT $2`, [nowIso, limit]);
  let sent = 0, failed = 0, deadLettered = 0;
  for (const row of rows) {
    try {
      const outbound = row.channel === 'SMS' ? { ...row, body: sanitizeSmsBody(row.body) } : row;
      const ref = await dispatchFn(outbound);
      await client.query(
        `UPDATE notification_outbox SET status='SENT', provider_ref=$1, sent_at=$2, last_error=NULL WHERE notif_id=$3`,
        [ref, nowIso, row.notif_id]);
      sent++;
    } catch (e) {
      const retryCount = (row.retry_count || 0) + 1;
      const err = String(e?.message || 'dispatch failed').slice(0, 500);
      if (retryCount >= maxRetries) {
        await client.query(
          `UPDATE notification_outbox SET status='DEAD_LETTER', retry_count=$1, last_error=$2 WHERE notif_id=$3`,
          [retryCount, err, row.notif_id]);
        deadLettered++;
      } else {
        const backoff = computeBackoffMs(retryCount - 1, baseMs);
        await client.query(
          `UPDATE notification_outbox SET status='FAILED', retry_count=$1, last_error=$2,
             next_retry_at = $3::timestamptz + ($4::int * INTERVAL '1 millisecond') WHERE notif_id=$5`,
          [retryCount, err, nowIso, backoff, row.notif_id]);
        failed++;
      }
    }
  }
  return { attempted: rows.length, sent, failed, deadLettered };
}

/** Idempotently raise an exception alert; notify only when newly created. */
export async function raiseAlert(client, { specimenId, alertType, severity, message, recipientRole = 'SUPERVISOR_MO', recipientTarget = 'Dharampur CHC (MO)', channel = 'IN_APP', template, body }) {
  const ins = await client.query(
    `INSERT INTO exception_alerts (specimen_id, alert_type, severity, message)
     VALUES ($1,$2,$3,$4) ON CONFLICT (specimen_id, alert_type) DO NOTHING RETURNING alert_id`,
    [specimenId, alertType, severity, message]);
  if (!ins.rowCount) return { created: false, alertId: null, notification: null };
  const alertId = ins.rows[0].alert_id;
  const notification = await queueNotification(client, {
    alertId, recipientRole, recipientTarget, channel,
    template: template || alertType.toLowerCase(), body: body || message,
  });
  return { created: true, alertId, notification };
}

/** Post-commit hooks after a successful syncBatch (runs on the same client). */
export async function notifyForEvents(client, insertedEvents) {
  const result = { alerts: 0, notifications: 0 };
  const byId = (id) => insertedEvents.filter(e => e.specimen_id === id);
  for (const ev of insertedEvents) {
    const text = ev.payload_json?.text || ev.payloadText || '';
    if (ev.event_type === 'TEMP_EXCURSION') {
      const r = await raiseAlert(client, {
        specimenId: ev.specimen_id, alertType: 'COLD_CHAIN_EXCURSION', severity: 'CRITICAL',
        message: `Cold-chain excursion on ${ev.specimen_id}: ${text}`,
        body: `sample_setu ALERT ${ev.specimen_id}: temp excursion (${text}). Quarantine & recollect.`,
      });
      if (r.created) { result.alerts++; result.notifications++; }
    } else if (ev.event_type === 'QC_REJECTED') {
      const r = await raiseAlert(client, {
        specimenId: ev.specimen_id, alertType: 'QC_REJECTED', severity: 'HIGH',
        message: `QC rejected ${ev.specimen_id}: ${text}`,
        body: `sample_setu ALERT ${ev.specimen_id}: QC rejected (${text}). MO to order recollection.`,
      });
      if (r.created) { result.alerts++; result.notifications++; }
    } else if (ev.event_type === 'RECOLLECTION_ORDERED') {
      const fresh = insertedEvents.find(e => e.event_type === 'COLLECTED' && (e.payload_json?.text || '').includes(`RECOLLECTION of ${ev.specimen_id}`));
      const newId = fresh ? fresh.specimen_id : '(pending)';
      const phc = fresh ? (fresh.payload_json?.text || '').match(/\u00b7\s*([^·]+?)\s*\u00b7/)?.[1] || 'PHC' : 'PHC';
      await queueNotification(client, {
        alertId: null, recipientRole: 'PHC_STAFF', recipientTarget: phc.trim(), channel: 'IN_APP',
        template: 'recollection_ordered',
        body: `sample_setu: Recollection ordered. New tube ${newId} replaces ${ev.specimen_id}. Reason: ${text}`,
      });
      result.notifications++;
    } else if (ev.event_type === 'REASSIGNED') {
      const labM = text.match(/lab\s+[^→]+→\s*([^\s·]+(?:\s(?:Hospital|College|District)\sLab)?)/);
      const courierM = text.match(/courier\s*[→:-]\s*([^\s·]+(?:\s*\([^)]*\))?)/i);
      if (labM) {
        await queueNotification(client, { alertId: null, recipientRole: 'LAB_TECH', recipientTarget: labM[1].trim(), channel: 'IN_APP',
          template: 'reassigned_to_lab', body: `sample_setu: ${ev.specimen_id} reassigned to ${labM[1].trim()}. ${text}` });
        result.notifications++;
      }
      if (courierM) {
        await queueNotification(client, { alertId: null, recipientRole: 'COURIER', recipientTarget: courierM[1].trim(), channel: 'IN_APP',
          template: 'reassigned_to_courier', body: `sample_setu: ${ev.specimen_id} reassigned to courier ${courierM[1].trim()}. ${text}` });
        result.notifications++;
      }
      void byId;
    }
  }
  return result;
}
