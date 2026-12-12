// Stage 10 integration tests — SLA worker, notification outbox, SMS/USSD fallback.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { syncBatch } from '../server/sync.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { runSlaSweep } from '../server/worker.js';
import { notifyForEvents } from '../server/notify.js';
import { signEventCanonical } from '../src/lib/codes.js';
import { signSmsWebhook, DEV_SMS_WEBHOOK_SECRET } from '../server/security.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# worker-alerts tests SKIPPED: ${e.message}`); }
  if (dbOk) {
    await pool.query('TRUNCATE custody_events, specimens, device_keys, exception_alerts, notification_outbox, users RESTART IDENTITY CASCADE');
    await seedUsers(pool);
    server = createServer(pool);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
});
after(async () => { server?.close(); await pool?.end(); });

const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };
async function internalSync(events, opts = {}) {
  const c = await pool.connect();
  try { return await syncBatch(c, events, opts); } finally { c.release(); }
}
const H = 3600e3;
function craftChain(seqBase, pat, { dispatchAgoH = null, excursion = false } = {}) {
  const st = { ...D.emptyState(), nextSeq: seqBase, ledger: [], specimens: [] };
  const id = D.specimenIdFor(seqBase);
  const t0 = Date.now();
  const ev = (type, payload, agoH, actor = 'A', role = 'collector') =>
    D.appendEvent(st, { specimenId: id, type, actor, role, ts: new Date(t0 - agoH * H).toISOString(), payload });
  ev('COLLECTED', `Complete Blood Count · Dharampur CHC · 5mL (min 3) · cold pack ✓ · pack 4.0°C · seal intact · patient ${pat} · → District Lab`, dispatchAgoH != null ? dispatchAgoH + 1 : 8);
  ev('OTP_ISSUED', 'Handoff stage 1 TOTP issued', dispatchAgoH != null ? dispatchAgoH + 0.9 : 7.9);
  ev('HANDOFF_TO_COURIER', '2-party handoff verified · dispatched, now with Ravi · → District Lab', dispatchAgoH ?? 7, 'Ravi', 'courier');
  if (excursion) ev('TEMP_EXCURSION', '11.4°C — OUTSIDE 2–8°C cold chain! Specimen flagged', (dispatchAgoH ?? 7) - 0.5, 'Ravi', 'courier');
  return { st, id, pat };
}

test('runSlaSweep flags SLA warning/breach + excursion + QC reject; second sweep creates zero duplicates', async (t) => {
  if (!guard(t)) return;
  // Build one continuous chain in a single domain state.
  let st = { ...D.emptyState(), nextSeq: 4100 };
  const t0 = Date.now();
  const mkSpec = (pat, { dispatchAgoH, excursion = false, reject = false }) => {
    const created = D.createSpecimen(st, { patCode: pat, testType: 'Complete Blood Count', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 5 },
      D.ROLES.collector.actor, 'collector');
    st = created.state;
    const id = created.specimen.id;
    // Backdate this specimen's COLLECTED event only if it is still the chain head's
    // predecessor-safe position: events appended after it hash over it, so adjust
    // ts now (before successors) and re-hash — same trick as seedState.
    const backdate = (ev, agoH) => { ev.ts = new Date(t0 - agoH * H).toISOString(); ev.hash = D.hashEvent(ev); };
    backdate(st.ledger[st.ledger.length - 1], dispatchAgoH + 1);
    let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
    backdate(st.ledger[st.ledger.length - 1], dispatchAgoH + 0.9);
    st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
    backdate(st.ledger[st.ledger.length - 1], dispatchAgoH);
    // dispatched_at on the projection derives from HANDOFF device_ts via syncBatch.
    if (excursion) st = D.recordTemp(st, id, 11.4, D.ROLES.courier.actor, 'courier');
    if (reject) {
      let o2 = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o2.state;
      st = D.acceptHandoff(st, id, o2.otp, D.ROLES.labtech.actor, 'labtech');
      st = D.qcReject(st, id, 'Temperature excursion', D.ROLES.labtech.actor, 'labtech');
    }
    st.nextSeq = created.specimen.id ? st.nextSeq : st.nextSeq;
    return id;
  };
  const idWarn = mkSpec('PAT-9101', { dispatchAgoH: 7 });
  const idBreach = mkSpec('PAT-9102', { dispatchAgoH: 25 });
  const idExc = mkSpec('PAT-9103', { dispatchAgoH: 2, excursion: true });
  const idRej = mkSpec('PAT-9104', { dispatchAgoH: 3, reject: true });
  const r = await internalSync(st.ledger);
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const now = Date.now();
  const s1 = await runSlaSweep(pool, { now });
  assert.ok(s1.alertsCreated >= 4, JSON.stringify(s1));
  const alerts = (await pool.query('SELECT specimen_id, alert_type, severity FROM exception_alerts ORDER BY specimen_id, alert_type')).rows;
  const has = (id, ty) => alerts.some(a => a.specimen_id === id && a.alert_type === ty);
  assert.ok(has(idWarn, 'SLA_WARNING'));
  assert.ok(has(idBreach, 'SLA_BREACH'));
  assert.ok(has(idExc, 'COLD_CHAIN_EXCURSION'));
  assert.ok(has(idRej, 'QC_REJECTED'));
  const notifs1 = (await pool.query('SELECT count(*)::int AS n FROM notification_outbox')).rows[0].n;
  assert.ok(notifs1 >= 4);
  const supNotifs = (await pool.query(`SELECT count(*)::int AS n FROM notification_outbox WHERE recipient_role='SUPERVISOR_MO'`)).rows[0].n;
  assert.ok(supNotifs >= 4);

  const s2 = await runSlaSweep(pool, { now });
  assert.equal(s2.alertsCreated, 0, JSON.stringify(s2));
  const notifs2 = (await pool.query('SELECT count(*)::int AS n FROM notification_outbox')).rows[0].n;
  assert.equal(notifs2, notifs1, 'second sweep must not duplicate notifications');
});

test('RECOLLECTION_ORDERED and REASSIGNED enqueue PHC_STAFF + LAB/COURIER notifications', async (t) => {
  if (!guard(t)) return;
  let st = { ...D.emptyState(), nextSeq: 4200 };
  const created = D.createSpecimen(st, { patCode: 'PAT-9201', testType: 'Sputum AFB', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 6 },
    D.ROLES.collector.actor, 'collector');
  st = created.state; const id = created.specimen.id;
  let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcReject(st, id, 'Insufficient volume', D.ROLES.labtech.actor, 'labtech');
  const before = st.ledger.length;
  const rec = D.orderRecollection(st, id, D.ROLES.supervisor.actor, 'supervisor');
  st = rec.state;
  const freshId = rec.specimen.id;
  st = D.reassign(st, freshId, { toLab: 'Mission Hospital Lab' }, D.ROLES.supervisor.actor, 'supervisor');

  const r = await internalSync(st.ledger, { afterCommit: (c, rows) => notifyForEvents(c, rows) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows } = await pool.query('SELECT recipient_role, recipient_target, body FROM notification_outbox WHERE template IN (\'recollection_ordered\',\'reassigned_to_lab\',\'reassigned_to_courier\')');
  const recol = rows.find(x => x.recipient_role === 'PHC_STAFF');
  assert.ok(recol, JSON.stringify(rows));
  assert.ok(recol.body.includes(freshId), recol.body);
  assert.ok(recol.body.includes(id), recol.body);
  const lab = rows.find(x => x.recipient_role === 'LAB_TECH');
  assert.ok(lab && lab.body.includes('Mission Hospital Lab'), JSON.stringify(rows));
});

test('SMS inbound: valid courier HANDOFF commits; unknown phone / wrong TOTP rejected; DELAY appends', async (t) => {
  if (!guard(t)) return;
  let st = { ...D.emptyState(), nextSeq: 4300 };
  const created = D.createSpecimen(st, { patCode: 'PAT-9301', testType: 'Malaria Smear + RDT', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 3 },
    D.ROLES.collector.actor, 'collector');
  st = created.state; const id = created.specimen.id;
  assert.equal((await internalSync(st.ledger)).status, 200);
  const sms = (from_phone, text, { signature = true, secret = DEV_SMS_WEBHOOK_SECRET } = {}) => {
    const raw = JSON.stringify({ from_phone, text });
    const headers = { 'Content-Type': 'application/json' };
    if (signature) headers['X-Webhook-Signature'] = signSmsWebhook(secret, raw);
    return fetch(`${base}/api/sms/inbound`, { method: 'POST', headers, body: raw })
      .then(async r => ({ status: r.status, body: await r.json() }));
  };

  // Stage 12: unsigned / tampered signatures rejected before any user lookup
  assert.equal((await sms('+919876543211', `HANDOFF ${id} 123456`, { signature: false })).status, 401);
  assert.equal((await sms('+919876543211', `HANDOFF ${id} 123456`, { secret: 'wrong-secret' })).status, 401);

  const unknown = await sms('+919000000000', `HANDOFF ${id} 123456`);
  assert.equal(unknown.status, 401);

  const wrongTotp = await sms('+919876543211', `HANDOFF ${id} 000000`);
  assert.equal(wrongTotp.status, 403, JSON.stringify(wrongTotp.body));

  const code = D.totpCode(D.handoffSecretBytes(id, 1));
  const ok = await sms('+919876543211', `HANDOFF ${id} ${code}`);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.body.sms, /OK/);
  let rows = (await pool.query(`SELECT event_type FROM custody_events WHERE specimen_id=$1 AND event_type='HANDOFF_TO_COURIER'`, [id])).rows;
  assert.equal(rows.length, 1);

  // DELAY from the same courier (now in transit)
  const delay = await sms('+919876543211', `DELAY ${id} BREAKDOWN near Kusumpur bridge`);
  assert.equal(delay.status, 200, JSON.stringify(delay.body));
  rows = (await pool.query(`SELECT payload_json FROM custody_events WHERE specimen_id=$1 AND event_type='DELAY_REPORTED'`, [id])).rows;
  assert.equal(rows.length, 1);
  assert.match(rows[0].payload_json.text, /Vehicle breakdown/);
  assert.match(rows[0].payload_json.text, /Kusumpur bridge/);

  // unknown command → 400
  assert.equal((await sms('+919876543211', 'HELLO')).status, 400);
});
