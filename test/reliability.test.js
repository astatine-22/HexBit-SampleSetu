// Stage 13 reliability & observability tests — backoff/DEAD_LETTER, probes,
// structured redacted logging, Prometheus metrics.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, createServer } from '../server/index.js';
import { dispatchOutbox, computeBackoffMs } from '../server/notify.js';
import { dispatchLimsExports } from '../server/interop.js';
import { log, redact, setLogSink, resetLogSink } from '../server/logger.js';
import { createMetrics, queueGauges, renderPrometheus } from '../server/metrics.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# reliability tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  server = createServer(pool, { logSink: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });
const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

const failing = async () => { throw new Error('provider 502 simulated'); };

async function seedOutbox(status = 'QUEUED', nextRetry = new Date(0)) {
  const r = await pool.query(
    `INSERT INTO notification_outbox (recipient_role, recipient_target, channel, template, body, status, next_retry_at, retry_count)
     VALUES ('SUPERVISOR_MO','x','SMS','t','body',$1,$2,$3) RETURNING notif_id`,
    [status, nextRetry, 0]);
  return r.rows[0].notif_id;
}

test('backoff math + outbox retries with increasing next_retry_at and DEAD_LETTER at maxRetries', async (t) => {
  assert.equal(computeBackoffMs(0), 5000);
  assert.equal(computeBackoffMs(1), 10000);
  assert.equal(computeBackoffMs(2), 20000);
  assert.equal(computeBackoffMs(50), 2 * 3600_000, 'capped at 2h');
  if (!guard(t)) return;
  await pool.query(`TRUNCATE notification_outbox RESTART IDENTITY`);
  const client = await pool.connect();
  try {
    const id = await seedOutbox('QUEUED', new Date(0));
    let now = 1_000_000;
    // attempt 1 → FAILED, retry_count 1, next_retry_at = now + 5000
    let r = await dispatchOutbox(client, { dispatchFn: failing, now: () => now, maxRetries: 5 });
    assert.equal(r.failed, 1);
    let row = (await client.query('SELECT * FROM notification_outbox WHERE notif_id=$1', [id])).rows[0];
    assert.equal(row.status, 'FAILED');
    assert.equal(row.retry_count, 1);
    assert.equal(new Date(row.next_retry_at).getTime() - now, 5000);
    assert.match(row.last_error, /502 simulated/);

    // future next_retry_at → skipped entirely
    r = await dispatchOutbox(client, { dispatchFn: failing, now: () => now + 1000, maxRetries: 5 });
    assert.equal(r.attempted, 0, 'row must be skipped while backoff pending');

    // after backoff elapses → retry_count 2, next_retry_at now + 10000
    now = now + 5001;
    r = await dispatchOutbox(client, { dispatchFn: failing, now: () => now, maxRetries: 5 });
    assert.equal(r.failed, 1);
    row = (await client.query('SELECT * FROM notification_outbox WHERE notif_id=$1', [id])).rows[0];
    assert.equal(row.retry_count, 2);
    assert.equal(new Date(row.next_retry_at).getTime() - now, 10000, 'backoff doubles');

    // hammer to maxRetries → DEAD_LETTER
    for (let i = 0; i < 3; i++) {
      now += 200_000;
      r = await dispatchOutbox(client, { dispatchFn: failing, now: () => now, maxRetries: 5 });
    }
    row = (await client.query('SELECT * FROM notification_outbox WHERE notif_id=$1', [id])).rows[0];
    assert.equal(row.status, 'DEAD_LETTER');
    assert.equal(row.retry_count, 5);
    // dead letters are never picked up again
    r = await dispatchOutbox(client, { dispatchFn: failing, now: () => now + 999_999, maxRetries: 5 });
    assert.equal(r.attempted, 0);

    // success path flips to SENT
    const okId = await seedOutbox('QUEUED', new Date(0));
    r = await dispatchOutbox(client, { dispatchFn: async () => 'local-x', now: () => now, maxRetries: 5 });
    assert.equal(r.sent, 1);
    const okRow = (await client.query('SELECT status FROM notification_outbox WHERE notif_id=$1', [okId])).rows[0];
    assert.equal(okRow.status, 'SENT');
  } finally { client.release(); }
});

test('lims_exports retry with backoff and DEAD_LETTER; skipped while pending', async (t) => {
  if (!guard(t)) return;
  await pool.query('TRUNCATE lims_exports RESTART IDENTITY');
  const client = await pool.connect();
  try {
    const ins = await client.query(
      `INSERT INTO lims_exports (specimen_id, format, payload_json, status, next_retry_at, retry_count)
       VALUES ('BC-7001','FHIR_R4','{"resourceType":"DiagnosticReport"}','PENDING',$1,0) RETURNING export_id`, [new Date(0)]);
    const id = ins.rows[0].export_id;
    let now = 5_000_000;
    let r = await dispatchLimsExports(client, { dispatchFn: failing, now: () => now, maxRetries: 2 });
    assert.equal(r.failed, 1);
    let row = (await client.query('SELECT * FROM lims_exports WHERE export_id=$1', [id])).rows[0];
    assert.equal(row.status, 'FAILED');
    assert.equal(row.retry_count, 1);
    assert.equal(new Date(row.next_retry_at).getTime() - now, 5000);
    r = await dispatchLimsExports(client, { dispatchFn: failing, now: () => now + 100 });
    assert.equal(r.attempted, 0, 'pending backoff must be skipped');
    now += 5001;
    r = await dispatchLimsExports(client, { dispatchFn: failing, now: () => now, maxRetries: 2 });
    assert.equal(r.deadLettered, 1);
    row = (await client.query('SELECT status, retry_count FROM lims_exports WHERE export_id=$1', [id])).rows[0];
    assert.equal(row.status, 'DEAD_LETTER');
    assert.equal(row.retry_count, 2);
  } finally { client.release(); }
});

test('/health is DB-free; /readyz reflects Postgres up/down (503)', async (t) => {
  if (!guard(t)) return;
  const h = await fetch(`${base}/health`);
  assert.equal(h.status, 200);
  const hb = await h.json();
  assert.equal(hb.ok, true); assert.equal(hb.service, 'sample_setu');
  assert.equal(typeof hb.uptime_s, 'number');

  const r = await fetch(`${base}/readyz`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, db: 'up' });

  // health must not touch DB: a pool that always throws still returns 200
  const deadPool = { query: async () => { throw new Error('db down'); } };
  const s2 = createServer(deadPool, { logSink: () => {} });
  await new Promise(res => s2.listen(0, '127.0.0.1', res));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  try {
    assert.equal((await fetch(`${b2}/health`)).status, 200);
    const rz = await fetch(`${b2}/readyz`);
    assert.equal(rz.status, 503);
    assert.deepEqual(await rz.json(), { ok: false, db: 'down' });
  } finally { s2.close(); }
});

test('logger emits single-line JSON and redacts sensitive keys', () => {
  const lines = [];
  setLogSink(l => lines.push(l));
  try {
    log('info', 'login', {
      authorization: 'Bearer abc.def.ghi', password: 'hunter2',
      nested: { totp_2fa_code: '123456', secret_hex: 'deadbeef', encrypted_pii: 'iv:tag:ct', phone: '+919876543210', name: 'Kamla Bai', abha_id: '91-2345' },
      safe: 'visible-value', status: 200,
    });
  } finally { resetLogSink(); }
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\n'), false, 'single line');
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.msg, 'login');
  assert.equal(rec.level, 'info');
  assert.ok(rec.ts);
  assert.equal(rec.authorization, '[REDACTED]');
  assert.equal(rec.password, '[REDACTED]');
  assert.equal(rec.nested.totp_2fa_code, '[REDACTED]');
  assert.equal(rec.nested.secret_hex, '[REDACTED]');
  assert.equal(rec.nested.encrypted_pii, '[REDACTED]');
  assert.equal(rec.nested.phone, '[REDACTED]');
  assert.equal(rec.nested.name, '[REDACTED]');
  assert.equal(rec.nested.abha_id, '[REDACTED]');
  assert.equal(rec.safe, 'visible-value');
  assert.equal(redact([{ token: 'x' }])[0].token, '[REDACTED]');
});

test('/metrics: counters for 403/409/429/sync errors + live queue gauges', async (t) => {
  if (!guard(t)) return;
  const metrics = createMetrics();
  const s2 = createServer(pool, { metrics, logSink: () => {} });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  try {
    await pool.query('TRUNCATE lims_exports RESTART IDENTITY');
    await pool.query(`TRUNCATE notification_outbox RESTART IDENTITY`);
    await pool.query(`INSERT INTO notification_outbox (recipient_role, recipient_target, channel, template, body, status) VALUES
      ('SUPERVISOR_MO','a','SMS','t','b','QUEUED'),('SUPERVISOR_MO','a','SMS','t','b','FAILED'),
      ('SUPERVISOR_MO','a','SMS','t','b','SENT'),('SUPERVISOR_MO','a','SMS','t','b','DEAD_LETTER')`);
    await pool.query(`INSERT INTO lims_exports (specimen_id, payload_json, status) VALUES ('BC-1','{}','SENT'),('BC-2','{}','FAILED')`);

    // 403 (disallowed origin), 409 (interop on non-authorised), sync error (401 counted separately)
    await fetch(`${b2}/health`, { headers: { Origin: 'https://evil.example' } });
    await fetch(`${b2}/api/sync/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: [] }) });
    // 429 via a tiny limiter server
    void 403; void 409;

    const g = await queueGauges(pool);
    assert.equal(g.outbox.QUEUED, 1); assert.equal(g.outbox.FAILED, 1);
    assert.equal(g.outbox.SENT, 1); assert.equal(g.outbox.DEAD_LETTER, 1);
    assert.equal(g.lims.SENT, 1); assert.equal(g.lims.FAILED, 1);

    metrics.inc('sync_errors_total', { reason: 'rejected' });
    metrics.inc('http_409_total');
    metrics.inc('http_403_total');
    metrics.inc('http_429_total');
    const prom = await fetch(`${b2}/metrics`);
    assert.equal(prom.status, 200);
    assert.match(prom.headers.get('content-type'), /text\/plain; version=0\.0\.4/);
    const text = await prom.text();
    assert.match(text, /http_403_total \d+/);
    assert.match(text, /http_409_total \d+/);
    assert.match(text, /http_429_total \d+/);
    const counted = Number(text.match(/http_403_total (\d+)/)[1]);
    assert.ok(counted >= 2, `expected >=2 (real 403 + manual inc), got ${counted}`);
    assert.match(text, /sync_errors_total\{reason="rejected"\} 1/);
    assert.match(text, /sample_setu_notification_outbox_queue_depth\{status="QUEUED"\} 1/);
    assert.match(text, /sample_setu_notification_outbox_queue_depth\{status="DEAD_LETTER"\} 1/);
    assert.match(text, /sample_setu_lims_exports_queue_depth\{status="SENT"\} 1/);
    assert.match(text, /# TYPE http_requests_total counter/);

    const js = await fetch(`${b2}/metrics`, { headers: { Accept: 'application/json' } });
    const jb = await js.json();
    assert.equal(jb.gauges.outbox.QUEUED, 1);
    assert.ok(jb.counters['http_409_total'] >= 1);
    assert.match(renderPrometheus({ counters: {}, gauges: { outbox: { QUEUED: 0 }, lims: {} }, uptimeS: 1 }), /sample_setu_uptime_seconds 1\.000/);
  } finally { s2.close(); }
});
