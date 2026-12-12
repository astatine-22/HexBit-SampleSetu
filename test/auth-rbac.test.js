// Stage 8 integration tests — real Postgres (sample-setu-pg :5433) + real HTTP API.
// Skips honestly if Postgres is unreachable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { syncBatch } from '../server/sync.js';
import { createPool, createServer } from '../server/index.js';
import { createRateLimiter } from '../server/security.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { verifyJwt } from '../server/auth.js';
import { signEventCanonical, dispatchQrPayloadFor, assessDispatchScan } from '../src/lib/codes.js';
import { hexToBytes } from '../src/lib/sha256.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; } catch (e) { console.log(`# auth-rbac tests SKIPPED: ${e.message}`); }
  if (dbOk) {
    await seedUsers(pool);
    server = createServer(pool, { loginLimiter: createRateLimiter({ limit: 1000, windowMs: 60_000 }) });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
});
after(async () => { server?.close(); await pool?.end(); });

async function reset(t) {
  if (!dbOk) { t.skip('Postgres not running'); return false; }
  await pool.query('TRUNCATE custody_events, specimens, device_keys');
  await seedUsers(pool);
  return true;
}
const login = async (email, device_id) => {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id }) });
  return { status: r.status, body: await r.json() };
};
const sign = (events, sess) => events.map(e => ({ ...e, device_id: sess.device.device_id, signature: signEventCanonical(e, sess.device.secret_hex) }));
const post = async (sess, events, extra = {}) => {
  const r = await fetch(`${base}/api/sync/events`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(sess?.token ? { Authorization: `Bearer ${sess.token}` } : {}) },
    body: JSON.stringify({ events, ...extra }) });
  return { status: r.status, body: await r.json() };
};
const internalSync = async (events) => {
  const c = await pool.connect();
  try { return await syncBatch(c, events); } finally { c.release(); }
};

/** Journey builder (internal sync): returns domain state whose ledger is in DB. */
async function journeyToReceived(pat, { seqBase = 1000, baseLedger = [] } = {}) {
  // Global seq continues from baseLedger length; specimen IDs from seqBase.
  let st = { ...D.emptyState(), nextSeq: seqBase, ledger: structuredClone(baseLedger), specimens: [] };
  const { state: s1, specimen } = D.createSpecimen(st,
    { patCode: pat, testType: 'Complete Blood Count', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 5 },
    D.ROLES.collector.actor, 'collector');
  st = s1;
  let o = D.generateOtp(st, specimen.id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, specimen.id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, specimen.id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, specimen.id, o.otp, D.ROLES.labtech.actor, 'labtech');
  const r = await internalSync(st.ledger);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { st, id: specimen.id };
}
const appendForged = (st, type, actor, role, payload) => {
  const c = structuredClone(st);
  return D.appendEvent(c, { specimenId: c.specimens[0].id, type, actor, role, payload });
};

test('login issues valid JWT + unique per-device secret; wrong password 401; /me works', async (t) => {
  if (!await reset(t)) return;
  const a = await login('dr.rao@districtlab.sample-setu', 'dev-path-A');
  assert.equal(a.status, 200);
  const claims = verifyJwt(a.body.token);
  assert.ok(claims); assert.equal(claims.role, 'PATHOLOGIST'); assert.equal(claims.facility_id, 'District Lab');
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
  const b = await login('dr.rao@districtlab.sample-setu', 'dev-path-B');
  assert.notEqual(a.body.device.secret_hex, b.body.device.secret_hex, 'per-device secrets must differ');
  const a2 = await login('dr.rao@districtlab.sample-setu', 'dev-path-A');
  assert.equal(a2.body.device.secret_hex, a.body.device.secret_hex, 'same device re-login returns same secret');
  const bad = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'dr.rao@districtlab.sample-setu', password: 'wrong' }) });
  assert.equal(bad.status, 401);
  const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${a.body.token}` } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.role, 'PATHOLOGIST');
  const meAnon = await fetch(`${base}/api/auth/me`);
  assert.equal(meAnon.status, 401);
});

test('route verification key: shared 64-hex from login, /api/devices/route-key auth, cross-device v:2 verification', async (t) => {
  if (!await reset(t)) return;
  const phc = await login('asha.verma@dharampur.sample-setu', 'dev-route-phc');
  const courier = await login('ravi.kumar@sample-setu', 'dev-route-courier');
  assert.equal(phc.status, 200);
  assert.equal(courier.status, 200);
  assert.match(phc.body.route_key_hex, /^[0-9a-f]{64}$/);
  assert.equal(phc.body.route_key_hex, courier.body.route_key_hex, 'shared route key must match across devices');

  const anon = await fetch(`${base}/api/devices/route-key`);
  assert.equal(anon.status, 401);
  const rk = await fetch(`${base}/api/devices/route-key`, { headers: { Authorization: `Bearer ${phc.body.token}` } });
  assert.equal(rk.status, 200);
  const rkBody = await rk.json();
  assert.equal(rkBody.route_key_hex, phc.body.route_key_hex);

  const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${phc.body.token}` } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).route_key_hex, phc.body.route_key_hex, '/me hydrates the route key');

  const text = dispatchQrPayloadFor({
    pkgId: 'PKG-9001', ids: ['BC-00410', 'BC-00411'], dispatcher: 'Asha Verma',
    fromFacility: 'Dharampur CHC', toLab: 'District Lab', signKey: phc.body.route_key_hex,
  });
  const onSecondDevice = assessDispatchScan(text, { myFacility: 'District Lab', myRole: 'labtech', signKey: courier.body.route_key_hex });
  assert.equal(onSecondDevice.ok, true, onSecondDevice.reason);
  const wrongKey = assessDispatchScan(text, { myFacility: 'District Lab', myRole: 'labtech', signKey: 'ff'.repeat(32) });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.verdict, 'bad-signature');
});

test('RBAC: cross-role and wrong-facility events get 403', async (t) => {
  if (!await reset(t)) return;
  const { st, id } = await journeyToReceived('PAT-8001');
  const courier = (await login('ravi.kumar@sample-setu', 'dev-courier-rbac')).body;
  const labtech = (await login('meena.joshi@districtlab.sample-setu', 'dev-lab-rbac')).body;

  // wrong-lab lab technician (created here, facility = Mission Hospital Lab)
  await pool.query(
    `INSERT INTO users (user_id,email,password_hash,role,facility_id,district_id) VALUES ('u-lab2','lab2@mission.sample-setu',
       (SELECT password_hash FROM users WHERE user_id='u-meena-lab'),'LAB_TECH','Mission Hospital Lab','Chhattisgarh')
     ON CONFLICT (user_id) DO NOTHING`);
  const wrongLab = (await login('lab2@mission.sample-setu', 'dev-lab2-rbac')).body;

  // COURIER trying QC_ACCEPTED → 403
  let ev = appendForged(st, 'QC_ACCEPTED', D.ROLES.courier.actor, 'courier', 'courier jumps QC');
  let r = await post(courier, sign([ev], courier));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.rejected[0].reason, /LAB_TECH/);

  // wrong-lab LAB_TECH trying QC_REJECTED → 403 facility
  ev = appendForged(st, 'QC_REJECTED', 'Lab2', 'labtech', 'wrong lab rejects');
  r = await post(wrongLab, sign([ev], wrongLab));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.rejected[0].reason, /Mission Hospital Lab.*District Lab|assigned lab/);

  // LAB_TECH trying REPORT_AUTHORISED → 403 (pathologist only), even at right lab
  ev = appendForged(st, 'REPORT_AUTHORISED', D.ROLES.labtech.actor, 'labtech', 'lab tech self-authorises');
  r = await post(labtech, sign([ev], labtech));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.rejected[0].reason, /PATHOLOGIST/);

  // no token at all → 401
  r = await post(null, [ev]);
  assert.equal(r.status, 401);
  // projection untouched by all of the above
  const { rows } = await pool.query('SELECT status FROM specimens WHERE specimen_id=$1', [id]);
  assert.equal(rows[0].status, 'RECEIVED');
});

test('revoking a device blocks its subsequent syncs (admin-only revoke)', async (t) => {
  if (!await reset(t)) return;
  const { st } = await journeyToReceived('PAT-8002');
  const courier = (await login('ravi.kumar@sample-setu', 'dev-courier-revoke')).body;
  const admin = (await login('k.das@district.sample-setu', 'dev-admin-1')).body;

  // courier temp reading syncs fine before revocation
  let ev = appendForged(st, 'TEMP_OK', D.ROLES.courier.actor, 'courier', '4.4°C — within 2–8°C');
  let r = await post(courier, sign([ev], courier));
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // courier cannot revoke own/other devices
  let rr = await fetch(`${base}/api/devices/revoke`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${courier.token}` },
    body: JSON.stringify({ device_id: courier.device.device_id }) });
  assert.equal(rr.status, 403);

  // district admin revokes the lost courier device
  rr = await fetch(`${base}/api/devices/revoke`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ device_id: courier.device.device_id }) });
  assert.equal(rr.status, 200);
  assert.equal((await rr.json()).revoked, 1);

  // subsequent sync from revoked device → 403
  const st2 = structuredClone(st);
  D.appendEvent(st2, { specimenId: st2.specimens[0].id, type: 'TEMP_OK', actor: D.ROLES.courier.actor, role: 'courier', payload: '4.6°C — within 2–8°C' });
  const ev2 = st2.ledger[st2.ledger.length - 1];
  r = await post(courier, sign([ev2], courier));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.rejected[0].reason, /REVOKED/);
});

test('pathologist 2FA: missing/invalid/replayed code 403, valid code authorises', async (t) => {
  if (!await reset(t)) return;
  const { st, id } = await journeyToReceived('PAT-8003');
  let s2 = D.qcAccept(structuredClone(st), id, D.ROLES.labtech.actor, 'labtech');
  s2 = D.enterResult(structuredClone(s2), id, 'Hb 9.1 g/dL', D.ROLES.labtech.actor, 'labtech');
  const newEvents = s2.ledger.slice(st.ledger.length);
  assert.equal((await internalSync(newEvents)).status, 200);

  const path = (await login('dr.rao@districtlab.sample-setu', 'dev-path-2fa')).body;
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  assert.ok(secretHex);
  const codeNow = () => D.hotpCode(hexToBytes(secretHex), D.totpCounter());

  const forged = structuredClone(s2);
  const ev = D.appendEvent(forged, { specimenId: id, type: 'REPORT_AUTHORISED', actor: D.ROLES.pathologist.actor, role: 'pathologist', payload: 'signed off' });
  const signedEv = sign([ev], path)[0];

  let r = await post(path, [signedEv]);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.rejected[0].reason, /2fa/i);

  r = await post(path, [signedEv], { totp_2fa_code: '000000' });
  assert.equal(r.status, 403, JSON.stringify(r.body));

  const good = codeNow();
  r = await post(path, [signedEv], { totp_2fa_code: good });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.inserted, 1);
  let { rows } = await pool.query('SELECT status FROM specimens WHERE specimen_id=$1', [id]);
  assert.equal(rows[0].status, 'AUTHORISED');

  // replay: same code again on a second specimen's authorisation → 403
  const j2 = await journeyToReceived('PAT-8004', { seqBase: 2000, baseLedger: forged.ledger });
  let s3 = D.qcAccept(structuredClone(j2.st), j2.id, D.ROLES.labtech.actor, 'labtech');
  s3 = D.enterResult(structuredClone(s3), j2.id, 'Hb 10.0 g/dL', D.ROLES.labtech.actor, 'labtech');
  assert.equal((await internalSync(s3.ledger.slice(j2.st.ledger.length))).status, 200);
  const ev2 = D.appendEvent(structuredClone(s3), { specimenId: j2.id, type: 'REPORT_AUTHORISED', actor: D.ROLES.pathologist.actor, role: 'pathologist', payload: 'second sign-off' });
  // if the 30s window rolled over between the two, compute fresh-then-replay within one window:
  const replayCode = D.totpCounter() === D.totpCounter(Date.now()) ? good : codeNow();
  const r2 = await post(path, sign([ev2], path), { totp_2fa_code: replayCode });
  if (replayCode === good) {
    assert.equal(r2.status, 403, JSON.stringify(r2.body));
  } else {
    assert.equal(r2.status, 200, 'window rolled — fresh code legitimately succeeds');
  }
  ({ rows } = await pool.query('SELECT status FROM specimens WHERE specimen_id=$1', [j2.id]));
  assert.ok(['AUTHORISED', 'RESULT_LOCKED'].includes(rows[0].status));
});

function courierChainForScan(pat, seqBase = 900) {
  let st = { ...D.emptyState(), nextSeq: seqBase };
  const created = D.createSpecimen(st, {
    patCode: pat, testType: 'Complete Blood Count', phc: 'Dharampur CHC',
    packTemp: '4', sealIntact: true, coldPackOk: true, volumeMl: 5,
  }, D.ROLES.collector.actor, 'collector');
  st = created.state;
  const id = created.specimen.id;
  const o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector');
  st = D.acceptHandoff(o.state, id, o.otp, D.ROLES.courier.actor, 'courier');
  return { st, id };
}
function scanPacket(id, overrides = {}) {
  return {
    qrVerified: true, checkedTubes: [id], missingTubes: [],
    payload: { v: 2, pkg: `PKG-${id.slice(-4)}`, ids: [id], from: 'Dharampur CHC', to: 'District Lab', dt: new Date().toISOString(), tmp: '2-8C' },
    ...overrides,
  };
}

test('COURIER with QR + matching barcode can commit RECEIVED_AT_LAB; missing barcode is 403', async (t) => {
  if (!await reset(t)) return;
  const courier = (await login('ravi.kumar@sample-setu', 'dev-courier-scan-ok')).body;
  const { st, id } = courierChainForScan('PAT-9501');
  assert.equal((await internalSync(st.ledger)).status, 200);
  const received = D.completeCourierScanHandoff(st, id, D.ROLES.courier.actor, 'courier', scanPacket(id), { mode: 'RECEIVED' });
  const ev = received.ledger[received.ledger.length - 1];
  const wire = { ...ev, device_id: courier.device.device_id, signature: signEventCanonical(ev, courier.device.secret_hex) };
  const ok = await post(courier, [wire]);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.inserted, 1);
  const row = (await pool.query('SELECT status FROM specimens WHERE specimen_id=$1', [id])).rows[0];
  assert.equal(row.status, 'RECEIVED');
});

test('COURIER RECEIVED_AT_LAB without barcode_verified is rejected 403', async (t) => {
  if (!await reset(t)) return;
  const courier = (await login('ravi.kumar@sample-setu', 'dev-courier-scan-bad')).body;
  const { st, id } = courierChainForScan('PAT-9502');
  assert.equal((await internalSync(st.ledger)).status, 200);
  const received = D.completeCourierScanHandoff(st, id, D.ROLES.courier.actor, 'courier', scanPacket(id), { mode: 'RECEIVED' });
  const ev = structuredClone(received.ledger[received.ledger.length - 1]);
  delete ev.payload_json.barcode_verified;
  const wire = { ...ev, device_id: courier.device.device_id, signature: signEventCanonical(ev, courier.device.secret_hex) };
  const bad = await post(courier, [wire]);
  assert.equal(bad.status, 403, JSON.stringify(bad.body));
  assert.match(bad.body.rejected[0].reason, /verified QR|barcode/i);
});
