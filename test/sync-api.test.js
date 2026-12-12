// Stage 7 integration tests — require local Postgres (Docker):
//   docker run -d --name sample-setu-pg -e POSTGRES_USER=sample_setu \
//     -e POSTGRES_PASSWORD=sample_setu -e POSTGRES_DB=sample_setu -p 5433:5432 postgres:16-alpine
//   psql "$DATABASE_URL" -f server/schema.sql
// If Postgres is unreachable the suite skips (reported, not faked).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { syncBatch, normalizeEvent, verifyEventHash } from '../server/sync.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { signEventCanonical } from '../src/lib/codes.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, client, dbOk = false;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try {
    client = await pool.connect();
    await client.query('SELECT 1');
    dbOk = true;
  } catch (e) {
    console.log(`# sync-api tests SKIPPED credentials/db unavailable: ${e.message}`);
  }
});
after(async () => { try { client?.release(); } catch {} await pool?.end(); });

async function reset(t) {
  if (!dbOk) { t.skip('Postgres not running (see header for docker command)'); return false; }
  await client.query('TRUNCATE custody_events, specimens');
  return true;
}
async function sync(events) {
  const c = await pool.connect();
  try { return await syncBatch(c, events); } finally { c.release(); }
}

/** Build a valid 3-event chain (COLLECTED → HANDOFF) for a fresh specimen. */
function happyChain(pat = 'PAT-7001') {
  let st = { ...D.emptyState(), nextSeq: 700 };
  const { state: s1, specimen } = D.createSpecimen(st,
    { patCode: pat, testType: 'Malaria Smear + RDT', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 3 },
    D.ROLES.collector.actor, 'collector');
  st = s1;
  const o = D.generateOtp(st, specimen.id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, specimen.id, o.otp, D.ROLES.courier.actor, 'courier');
  return { state: st, events: st.ledger, id: specimen.id };
}

test('append-only trigger blocks UPDATE and DELETE', async (t) => {
  if (!await reset(t)) return;
  const { events } = happyChain();
  assert.equal((await sync(events)).body.inserted, 3);
  await assert.rejects(client.query(`UPDATE custody_events SET payload_json='{"x":1}' WHERE seq=1`), /append-only/);
  await assert.rejects(client.query('DELETE FROM custody_events WHERE seq=1'), /append-only/);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM custody_events');
  assert.equal(rows[0].n, 3);
});

test('idempotent sync over HTTP: same batch twice inserts once, duplicates counted', async (t) => {
  if (!await reset(t)) return;
  await seedUsers(pool);
  const server = createServer(pool);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email, device_id) => {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id }) });
    assert.equal(r.status, 200);
    return r.json();
  };
  const signed = (events, secretHex, device_id) => events.map(e => ({ ...e, device_id, signature: signEventCanonical(e, secretHex) }));
  const post = (events, token) => fetch(`${base}/api/sync/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ events }),
  }).then(async r => ({ status: r.status, body: await r.json() }));
  try {
    const { events, id } = happyChain('PAT-7002');
    const phc = await login('asha.verma@dharampur.sample-setu', 'dev-phc-test');
    const courier = await login('ravi.kumar@sample-setu', 'dev-courier-test');
    // unauthenticated request is refused before anything else
    const unauth = await fetch(`${base}/api/sync/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events }) });
    assert.equal(unauth.status, 401);

    const [e1, e2, e3] = events;
    // PHC device posts its two events (deliberately out of order)
    const first = await post(signed([e2, e1], phc.device.secret_hex, phc.device.device_id), phc.token);
    assert.deepEqual({ i: first.body.inserted, d: first.body.duplicates }, { i: 2, d: 0 });
    // Courier device posts the handoff; re-posting is idempotent
    const handoff = signed([e3], courier.device.secret_hex, courier.device.device_id);
    const c1 = await post(handoff, courier.token);
    assert.deepEqual({ i: c1.body.inserted, d: c1.body.duplicates }, { i: 1, d: 0 });
    const c2 = await post(handoff, courier.token);
    assert.deepEqual({ i: c2.body.inserted, d: c2.body.duplicates }, { i: 0, d: 1 });

    const specs = await fetch(`${base}/api/specimens`, { headers: { Authorization: `Bearer ${courier.token}` } }).then(r => r.json());
    const proj = specs.specimens.find(s => s.specimen_id === id);
    assert.equal(proj.status, 'WITH_COURIER');
    assert.equal(proj.last_seq, 3);
    assert.equal(proj.pat_code, 'PAT-7002');
    assert.ok(Array.isArray(proj.events) && proj.events.length === 3);
    const anonSpecs = await fetch(`${base}/api/specimens`);
    assert.equal(anonSpecs.status, 401);
    const head = await fetch(`${base}/api/ledger/head`, { headers: { Authorization: `Bearer ${courier.token}` } });
    assert.equal(head.status, 200);
    const headBody = await head.json();
    assert.equal(headBody.seq, 3);
    assert.match(headBody.prev_hash, /^[0-9a-f]{64}$/);
    assert.equal((await fetch(`${base}/api/ledger/head`)).status, 401);
    const evs = await fetch(`${base}/api/specimens/${id}/events`).then(r => r.json());
    assert.deepEqual(evs.events.map(e => e.seq), [1, 2, 3]);
  } finally { server.close(); }
});

test('tampered payload and broken prev_hash both reject and roll back cleanly', async (t) => {
  if (!await reset(t)) return;
  const { events, id } = happyChain('PAT-7003');
  assert.ok(events.every(e => verifyEventHash(normalizeEvent(e))));

  const tampered = structuredClone(events);
  tampered[1].payload += ' · EDITED';
  const r1 = await sync(tampered);
  assert.equal(r1.status, 422);
  let { rows } = await client.query('SELECT count(*)::int AS n FROM custody_events WHERE specimen_id=$1', [id]);
  assert.equal(rows[0].n, 0, 'tampered batch must roll back');

  const broken = structuredClone(events);
  broken[1].prevHash = 'f'.repeat(64);
  broken[1].hash = D.hashEvent(broken[1]); // hash self-consistent, link broken
  broken[2].prevHash = broken[1].hash;
  broken[2].hash = D.hashEvent(broken[2]);
  const r2 = await sync(broken);
  assert.equal(r2.status, 422);
  assert.match(r2.body.rejected.map(r => r.reason).join(' '), /prev_hash/);
  ({ rows } = await client.query('SELECT count(*)::int AS n FROM custody_events WHERE specimen_id=$1', [id]));
  assert.equal(rows[0].n, 0, 'broken-link batch must roll back');
});

test('clock-skew inversion is flagged and ordering stays by seq', async (t) => {
  if (!await reset(t)) return;
  const t0 = Date.now();
  let st = { ...D.emptyState(), nextSeq: 800, online: true };
  const mk = (type, payload, ts) => D.appendEvent(st, { specimenId: 'BC-00800', type, actor: 'A', role: 'collector', ts: new Date(ts).toISOString(), payload });
  mk('COLLECTED', 'skew test · → District Lab', t0);
  mk('OTP_ISSUED', 'issued', t0 - 3 * 3600e3);            // −3h device clock inversion
  mk('HANDOFF_TO_COURIER', 'handed off', t0 - 2.9 * 3600e3);
  const r = await sync(st.ledger);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.clockSkewFlags >= 1);
  const { rows } = await client.query('SELECT seq, clock_skew_flagged FROM custody_events ORDER BY seq ASC');
  assert.deepEqual(rows.map(x => x.seq), [1, 2, 3]);
  assert.equal(rows[1].clock_skew_flagged, true);
});

test('projection lock: REJECTED specimen rejects subsequent REPORT_AUTHORISED', async (t) => {
  if (!await reset(t)) return;
  let st = { ...D.emptyState(), nextSeq: 900 };
  const { state: s1, specimen } = D.createSpecimen(st,
    { patCode: 'PAT-7004', testType: 'Sputum AFB', phc: 'Dharampur CHC', packTemp: '4.0', sealIntact: true, coldPackOk: true, volumeMl: 6 },
    D.ROLES.collector.actor, 'collector');
  st = s1; const id = specimen.id;
  let o = D.generateOtp(st, id, D.ROLES.collector.actor, 'collector'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.courier.actor, 'courier');
  o = D.generateOtp(st, id, D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, id, o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcReject(st, id, 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech');
  const ok = await sync(st.ledger);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  // Forged authorisation event: structurally valid hash/chain, forbidden transition.
  st = structuredClone(st);
  D.appendEvent(st, { specimenId: id, type: 'REPORT_AUTHORISED', actor: D.ROLES.pathologist.actor, role: 'pathologist', payload: 'forged sign-off' });
  const forged = st.ledger[st.ledger.length - 1];
  const r = await sync([forged]);
  assert.equal(r.status, 422);
  assert.match(r.body.rejected.map(x => x.reason).join(' '), /forbidden transition/);
  const { rows } = await client.query('SELECT status FROM specimens WHERE specimen_id=$1', [id]);
  assert.equal(rows[0].status, 'REJECTED');
});
