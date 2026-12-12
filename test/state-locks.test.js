// Stage 9 integration tests — dedicated action endpoints (409 hard locks) +
// server-enforced patient lookup gate, against real Postgres + HTTP API.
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
const ids = {}; // status -> {id, pat}

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# state-locks tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await pool.query('TRUNCATE custody_events, specimens, device_keys');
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
  if (!evs.length) return { status: 200, body: { inserted: 0 } };
  const r = await internalSync(evs);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  syncedCount = chain.ledger.length;
  return r;
}
const login = async (email, device_id) => {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id }) });
  assert.equal(r.status, 200);
  return r.json();
};
const postAction = async (sess, id, action, body) => {
  const r = await fetch(`${base}/api/specimens/${id}/${action}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(sess?.token ? { Authorization: `Bearer ${sess.token}` } : {}) },
    body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const lookup = async (id, pat) => {
  const r = await fetch(`${base}/api/patient-lookup?specimen_id=${id}&patient_code=${pat}`);
  return { status: r.status, body: await r.json() };
};
const countEvents = async (id) =>
  (await pool.query('SELECT count(*)::int AS n FROM custody_events WHERE specimen_id=$1', [id])).rows[0].n;
const projStatus = async (id) =>
  (await pool.query('SELECT status FROM specimens WHERE specimen_id=$1', [id])).rows[0]?.status;

/** Advance the shared chain with a new specimen up to the requested status. */
async function build(pat, seqBase, upto) {
  chain.nextSeq = seqBase;
  const created = D.createSpecimen(chain,
    { patCode: pat, testType: 'Complete Blood Count', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 5 },
    D.ROLES.collector.actor, 'collector');
  chain = created.state;
  const id = created.specimen.id;
  if (upto === 'COLLECTED') { await syncNew(); return { id, pat }; }
  let o = D.generateOtp(chain, id, D.ROLES.collector.actor, 'collector'); chain = o.state;
  chain = D.acceptHandoff(chain, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(chain, id, D.ROLES.courier.actor, 'courier'); chain = o.state;
  chain = D.acceptHandoff(chain, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  if (upto === 'RECEIVED') { await syncNew(); return { id, pat }; }
  if (upto === 'QC_ACCEPTED') { chain = D.qcAccept(chain, id, D.ROLES.labtech.actor, 'labtech'); await syncNew(); return { id, pat }; }
  if (upto === 'REJECTED') { chain = D.qcReject(chain, id, 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech'); await syncNew(); return { id, pat }; }
  if (upto === 'QUARANTINED') { chain = D.quarantine(chain, id, D.ROLES.labtech.actor, 'labtech', 'leaking tube'); await syncNew(); return { id, pat }; }
  throw new Error(`unknown upto ${upto}`);
}

test('setup + enter-result 409 on REJECTED/QUARANTINED (terminal), happy path on QC_ACCEPTED', async (t) => {
  if (!guard(t)) return;
  chain = { ...D.emptyState(), nextSeq: 3000 };
  ids.COLLECTED = await build('PAT-9001', 3000, 'COLLECTED');
  ids.QC_ACCEPTED = await build('PAT-9002', 3010, 'QC_ACCEPTED');
  ids.REJECTED = await build('PAT-9003', 3020, 'REJECTED');
  ids.QUARANTINED = await build('PAT-9004', 3030, 'QUARANTINED');
  ids.LOCKED = await build('PAT-9005', 3040, 'QC_ACCEPTED'); // will enter-result via endpoint below

  const lab = await login('meena.joshi@districtlab.sample-setu', 'dev-lab9');
  for (const key of ['REJECTED', 'QUARANTINED']) {
    const { id } = ids[key];
    const before = await countEvents(id);
    const r = await postAction(lab, id, 'enter-result', { result_text: 'should not land', device_id: lab.device.device_id });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'terminal-state');
    assert.equal(r.body.status, key);
    assert.equal(await countEvents(id), before, 'custody_events must be unchanged');
  }
  // not QC-accepted yet (COLLECTED) → qc-not-accepted 409
  {
    const { id } = ids.COLLECTED;
    const before = await countEvents(id);
    const r = await postAction(lab, id, 'enter-result', { result_text: 'too early', device_id: lab.device.device_id });
    assert.equal(r.status, 409); assert.equal(r.body.reason, 'qc-not-accepted');
    assert.equal(await countEvents(id), before);
  }
  // role gate preserved: courier cannot enter-result (403), anon 401
  const courier = await login('ravi.kumar@sample-setu', 'dev-courier9');
  assert.equal((await postAction(courier, ids.LOCKED.id, 'enter-result', { result_text: 'x', device_id: courier.device.device_id })).status, 403);
  assert.equal((await postAction(null, ids.LOCKED.id, 'enter-result', { result_text: 'x', device_id: lab.device.device_id })).status, 401);
  // happy path on QC_ACCEPTED specimen → RESULT_LOCKED via endpoint
  const ok = await postAction(lab, ids.LOCKED.id, 'enter-result', { result_text: 'Hb 9.4 g/dL — low', device_id: lab.device.device_id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'RESULT_LOCKED');
  assert.equal(await projStatus(ids.LOCKED.id), 'RESULT_LOCKED');
  // second enter-result now 409 qc-not-accepted (status RESULT_LOCKED)
  const again = await postAction(lab, ids.LOCKED.id, 'enter-result', { result_text: 'second', device_id: lab.device.device_id });
  assert.equal(again.status, 409); assert.equal(again.body.reason, 'qc-not-accepted');
});

test('authorise 409 on REJECTED/QUARANTINED (terminal) and QC_ACCEPTED (result-not-locked)', async (t) => {
  if (!guard(t)) return;
  const path = await login('dr.rao@districtlab.sample-setu', 'dev-path9');
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  const code = D.hotpCode(hexToBytes(secretHex), D.totpCounter());
  for (const [key, reason] of [['REJECTED', 'terminal-state'], ['QUARANTINED', 'terminal-state'], ['QC_ACCEPTED', 'result-not-locked']]) {
    const { id } = ids[key];
    const before = await countEvents(id);
    const r = await postAction(path, id, 'authorise', { totp_2fa_code: code, device_id: path.device.device_id });
    assert.equal(r.status, 409, `${key}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.reason, reason);
    assert.equal(await countEvents(id), before, `${key} events unchanged`);
  }
  // RESULT_LOCKED specimen without 2FA → 403 (Stage 8 gate inside syncBatch)
  const r = await postAction(path, ids.LOCKED.id, 'authorise', { device_id: path.device.device_id });
  assert.equal(r.status, 403, JSON.stringify(r.body));
});

test('patient-lookup gate: released only when AUTHORISED + code matches; 404 without leaking', async (t) => {
  if (!guard(t)) return;
  for (const key of ['COLLECTED', 'QC_ACCEPTED', 'LOCKED', 'REJECTED', 'QUARANTINED']) {
    const { id, pat } = ids[key];
    const r = await lookup(id, pat);
    assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.released, false, key);
    assert.equal(r.body.report, null, key);
    if (key === 'REJECTED') assert.match(r.body.message, /REJECTED/);
    else if (key === 'QUARANTINED') assert.match(r.body.message, /QUARANTINED/);
    else assert.equal(r.body.message, 'Report not yet authorised');
  }
  // authorise the locked specimen through the endpoint (valid 2FA) → released
  const path = await login('dr.rao@districtlab.sample-setu', 'dev-path9b');
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  const code = D.hotpCode(hexToBytes(secretHex), D.totpCounter());
  const auth = await postAction(path, ids.LOCKED.id, 'authorise', { totp_2fa_code: code, device_id: path.device.device_id });
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  assert.equal(await projStatus(ids.LOCKED.id), 'AUTHORISED');

  const rel = await lookup(ids.LOCKED.id, ids.LOCKED.pat);
  assert.equal(rel.status, 200);
  assert.equal(rel.body.released, true);
  assert.equal(rel.body.status, 'AUTHORISED');
  assert.equal(rel.body.report.result_text, 'Hb 9.4 g/dL — low');
  assert.ok(rel.body.report.result_hash);

  // POST variant works too
  const rp = await fetch(`${base}/api/patient-lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ specimen_id: ids.LOCKED.id, patient_code: ids.LOCKED.pat }) }).then(r => r.json());
  assert.equal(rp.released, true);

  // wrong code / unknown id → 404, no specimen details leaked
  for (const [id, pat] of [[ids.LOCKED.id, 'PAT-WRONG'], ['BC-99999', 'PAT-9005']]) {
    const r = await lookup(id, pat);
    assert.equal(r.status, 404);
    assert.equal(r.body.status, undefined);
    assert.equal(r.body.report, undefined);
  }
});
