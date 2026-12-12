// Stage 11 integration tests — DPDP encrypted PII, FHIR/LIMS gate, BLE telemetry.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { syncBatch } from '../server/sync.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { hexToBytes } from '../src/lib/sha256.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;
let chain, syncedCount = 0;
const ids = {};

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# compliance tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await pool.query('TRUNCATE custody_events, specimens, device_keys, patient_pii, lims_exports, exception_alerts, notification_outbox, users RESTART IDENTITY CASCADE');
  await seedUsers(pool);
  server = createServer(pool);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });

const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };
async function internalSync(events) {
  const c = await pool.connect();
  try { return await syncBatch(c, events); } finally { c.release(); }
}
async function syncNew() {
  const evs = chain.ledger.slice(syncedCount);
  if (evs.length) {
    const r = await internalSync(evs);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    syncedCount = chain.ledger.length;
  }
}
const login = async (email, device_id) => {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id }) });
  assert.equal(r.status, 200);
  return r.json();
};
const call = async (method, path, sess, body) => {
  const r = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(sess?.token ? { Authorization: `Bearer ${sess.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
async function build(pat, seqBase, upto) {
  chain.nextSeq = seqBase;
  const created = D.createSpecimen(chain, { patCode: pat, testType: 'Complete Blood Count', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 5 },
    D.ROLES.collector.actor, 'collector');
  chain = created.state;
  const id = created.specimen.id;
  let o = D.generateOtp(chain, id, D.ROLES.collector.actor, 'collector'); chain = o.state;
  chain = D.acceptHandoff(chain, id, o.otp, D.ROLES.courier.actor, 'courier');
  if (upto === 'WITH_COURIER') { await syncNew(); return { id, pat }; }
  o = D.generateOtp(chain, id, D.ROLES.courier.actor, 'courier'); chain = o.state;
  chain = D.acceptHandoff(chain, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  if (upto === 'QC_ACCEPTED') { chain = D.qcAccept(chain, id, D.ROLES.labtech.actor, 'labtech'); await syncNew(); return { id, pat }; }
  if (upto === 'REJECTED') { chain = D.qcReject(chain, id, 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech'); await syncNew(); return { id, pat }; }
  throw new Error(upto);
}

test('DPDP PII: encrypted at rest, role-gated reads decrypt cleanly', async (t) => {
  if (!guard(t)) return;
  const phc = await login('asha.verma@dharampur.sample-setu', 'dev-pii-phc');
  const courier = await login('ravi.kumar@sample-setu', 'dev-pii-courier');
  const labtech = await login('meena.joshi@districtlab.sample-setu', 'dev-pii-lab');
  const mo = await login('dr.tigga@dharampur.sample-setu', 'dev-pii-mo');
  const path = await login('dr.rao@districtlab.sample-setu', 'dev-pii-path');

  const pii = { name: 'Kamla Bai', phone: '+919876511122', abha_id: '91-2345-6789-0123', village: 'Kusumpur' };
  const stored = await call('POST', '/api/patients/pii', phc, { patient_code: 'PAT-9601', pii });
  assert.equal(stored.status, 200, JSON.stringify(stored.body));

  const { rows } = await pool.query('SELECT encrypted_pii FROM patient_pii WHERE patient_code=$1', ['PAT-9601']);
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].encrypted_pii.includes('Kamla'), 'raw DB row must not contain plaintext name');
  assert.ok(!rows[0].encrypted_pii.includes('9876511122'), 'raw DB row must not contain plaintext phone');
  assert.ok(!rows[0].encrypted_pii.includes('ABHA'), 'raw DB row must not contain plaintext ABHA');
  assert.match(rows[0].encrypted_pii, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/, 'iv:tag:ciphertext hex format');

  // write gate: courier/labtech cannot POST PII
  assert.equal((await call('POST', '/api/patients/pii', courier, { patient_code: 'PAT-9602', pii })).status, 403);
  assert.equal((await call('POST', '/api/patients/pii', labtech, { patient_code: 'PAT-9602', pii })).status, 403);
  // read gate: courier/labtech 403, anon 401
  assert.equal((await call('GET', '/api/patients/PAT-9601/pii', courier)).status, 403);
  assert.equal((await call('GET', '/api/patients/PAT-9601/pii', labtech)).status, 403);
  assert.equal((await call('GET', '/api/patients/PAT-9601/pii', null)).status, 401);

  for (const sess of [mo, path]) {
    const got = await call('GET', '/api/patients/PAT-9601/pii', sess);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body.pii, pii);
    assert.equal(got.body.facility_id, 'Dharampur CHC');
  }
});

test('FHIR/LIMS gate: 409 unless AUTHORISED; final DiagnosticReport only for authorised', async (t) => {
  if (!guard(t)) return;
  chain = { ...D.emptyState(), nextSeq: 5000 };
  ids.REJECTED = await build('PAT-9701', 5000, 'REJECTED');
  ids.QC_ACCEPTED = await build('PAT-9702', 5010, 'QC_ACCEPTED');
  ids.AUTH = await build('PAT-9703', 5020, 'QC_ACCEPTED');

  const lab = await login('meena.joshi@districtlab.sample-setu', 'dev-lab11');
  const path = await login('dr.rao@districtlab.sample-setu', 'dev-path11');
  const courier = await login('ravi.kumar@sample-setu', 'dev-courier11');

  // authorise the AUTH specimen through the dedicated endpoints (stores result server-side)
  const er = await call('POST', `/api/specimens/${ids.AUTH.id}/enter-result`, lab, { result_text: 'Hb 9.4 g/dL — low', device_id: lab.device.device_id });
  assert.equal(er.status, 200, JSON.stringify(er.body));
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  const code = D.hotpCode(hexToBytes(secretHex), D.totpCounter());
  const au = await call('POST', `/api/specimens/${ids.AUTH.id}/authorise`, path, { totp_2fa_code: code, device_id: path.device.device_id });
  assert.equal(au.status, 200, JSON.stringify(au.body));

  for (const key of ['REJECTED', 'QC_ACCEPTED']) {
    const id = ids[key].id;
    const g = await call('GET', `/api/interop/fhir/DiagnosticReport/${id}`, path);
    assert.equal(g.status, 409, `${key}: ${JSON.stringify(g.body)}`);
    assert.equal(g.body.reason, 'not-authorised');
    assert.equal(g.body.status, key);
    const p = await call('POST', `/api/interop/lims/export/${id}`, path, {});
    assert.equal(p.status, 409, `${key} export`);
  }
  // courier is not an interop role at all
  assert.equal((await call('GET', `/api/interop/fhir/DiagnosticReport/${ids.AUTH.id}`, courier)).status, 403);

  const fhir = await call('GET', `/api/interop/fhir/DiagnosticReport/${ids.AUTH.id}`, path);
  assert.equal(fhir.status, 200, JSON.stringify(fhir.body).slice(0, 200));
  assert.equal(fhir.body.resourceType, 'DiagnosticReport');
  assert.equal(fhir.body.status, 'final');
  assert.equal(fhir.body.subject.identifier.value, 'PAT-9703');
  assert.equal(fhir.body.conclusion, 'Hb 9.4 g/dL — low');
  assert.equal(fhir.body.specimen[0].reference, `Specimen/${ids.AUTH.id}`);
  assert.ok(fhir.body.identifier.some(i => i.system.includes('custody-head-hash') && i.value));

  const exp = await call('POST', `/api/interop/lims/export/${ids.AUTH.id}`, path, {});
  assert.equal(exp.status, 200, JSON.stringify(exp.body));
  assert.ok(exp.body.export_id);
  const { rows } = await pool.query('SELECT format, status, target_url FROM lims_exports WHERE specimen_id=$1 ORDER BY export_id DESC LIMIT 1', [ids.AUTH.id]);
  assert.equal(rows[0].format, 'FHIR_R4');
  assert.equal(rows[0].status, 'SENT'); // LOCAL_LIMS simulator
});

test('BLE telemetry: 9.6°C reading appends TEMP_EXCURSION + alert + supervisor notification', async (t) => {
  if (!guard(t)) return;
  const spec = await build('PAT-9801', 5030, 'WITH_COURIER');
  const courier = await login('ravi.kumar@sample-setu', 'dev-ble-courier');
  const ble = async (body, sess = courier) => call('POST', '/api/telemetry/ble', sess, body);

  //.unknown device → 403
  let r = await ble({ device_id: 'dev-nope', specimen_ids: [spec.id], readings: [{ ts: new Date().toISOString(), temp_c: 9.6, sensor_id: 'BLE-07' }] });
  assert.equal(r.status, 403, JSON.stringify(r.body));

  r = await ble({ device_id: courier.device.device_id, specimen_ids: [spec.id],
    readings: [{ ts: new Date().toISOString(), temp_c: 9.6, sensor_id: 'BLE-07' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.excursions, 1);
  assert.equal(r.body.inserted, 1);

  const evs = (await pool.query(`SELECT event_type, payload_json FROM custody_events WHERE specimen_id=$1 AND event_type='TEMP_EXCURSION'`, [spec.id])).rows;
  assert.equal(evs.length, 1);
  assert.match(evs[0].payload_json.text, /9\.6°C/);
  assert.match(evs[0].payload_json.text, /BLE sensor BLE-07/);

  const alerts = (await pool.query(`SELECT * FROM exception_alerts WHERE specimen_id=$1 AND alert_type='COLD_CHAIN_EXCURSION'`, [spec.id])).rows;
  assert.equal(alerts.length, 1);
  const notifs = (await pool.query(`SELECT * FROM notification_outbox WHERE alert_id=$1`, [alerts[0].alert_id])).rows;
  assert.ok(notifs.some(n => n.recipient_role === 'SUPERVISOR_MO'), JSON.stringify(notifs));

  // in-range reading → TEMP_OK, no new excursion alert
  r = await ble({ device_id: courier.device.device_id, specimen_ids: [spec.id],
    readings: [{ ts: new Date().toISOString(), temp_c: 5.0, sensor_id: 'BLE-07' }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.excursions, 0);
  const oks = (await pool.query(`SELECT count(*)::int AS n FROM custody_events WHERE specimen_id=$1 AND event_type='TEMP_OK'`, [spec.id])).rows[0].n;
  assert.equal(oks, 1);
});
