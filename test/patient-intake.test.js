// Stage 15 — typo-proof Crockford PIDs, encrypted patient intake, RBAC, LRU cache.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { createPool, createServer } from '../server/index.js';
import { migrate } from '../server/migrate.js';
import { seedUsers, seedPatients, DEMO_PASSWORD } from '../server/seed.js';
import { buildSeedPatients, assertValidSeedPatients, LEGACY_PATIENT_CODES } from '../server/data/seedPatients.js';
import { createRateLimiter } from '../server/security.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, server;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; }
  catch (e) { console.log(`# patient-intake tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await migrate(pool, { log: () => {} });
  await pool.query('TRUNCATE custody_events, specimens, device_keys, patient_pii, lims_exports, exception_alerts, notification_outbox, users RESTART IDENTITY CASCADE');
  await seedUsers(pool);
  server = createServer(pool, { loginLimiter: createRateLimiter({ limit: 1000, windowMs: 60_000 }) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });
const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };

const login = async (email, device_id) => {
  const r = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: DEMO_PASSWORD, device_id }),
  });
  assert.equal(r.status, 200);
  return r.json();
};
const call = async (method, path, sess, body) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(sess?.token ? { Authorization: `Bearer ${sess.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const testSpec = (patCode, extra = {}) => ({
  patCode, testType: 'Complete Blood Count', phc: 'Rampur PHC', packTemp: '4.0',
  sealIntact: true, coldPackOk: true, volumeMl: 5, ...extra,
});

test('Crockford PIDs: 3-char PHC code, deterministic check char, typo caught, legacy accepted', () => {
  assert.equal(D.phcCodePrefix('Rampur PHC'), 'RMP');
  assert.equal(D.phcCodePrefix('Kusumpur PHC'), 'KSP');
  assert.equal(D.phcCodePrefix('Dharampur CHC'), 'DHR');
  assert.equal(D.phcCodePrefix('Belkheda PHC'), 'BLK');
  assert.equal(D.phcCodePrefix('Unknown PHC'), 'PHC');

  // Documented example is valid; changing K→N (a single-char typo) is refused.
  assert.equal(D.validatePidCheck('PAT-RMP-7K4M9').valid, true);
  const typo = D.validatePidCheck('PAT-RMP-7K4N9');
  assert.equal(typo.valid, false);
  assert.match(typo.reason, /check character/i);

  const pid = D.generateCrockfordPid('Rampur PHC', [], () => 0.5);
  assert.match(pid, /^PAT-RMP-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.equal(pid.length, 13, 'PAT-XXX-XXXXX is 13 chars');
  assert.equal(D.validatePidCheck(pid).valid, true);
  assert.equal(D.validatePidCheck(pid.toLowerCase()).valid, true, 'case-insensitive normalisation');

  // Legacy seeded codes remain clean, non-legacy codes are flagged as such.
  for (const legacy of ['PAT-2214', 'PAT-1987', 'PAT-2301', 'PAT-1755', 'PAT-9601']) {
    const v = D.validatePidCheck(legacy);
    assert.equal(v.valid, true, legacy);
    assert.equal(v.legacy, true, legacy);
  }
  assert.equal(D.validatePidCheck(pid).legacy, false);

  // Generated IDs pass createSpecimen and lookup validation.
  const made = D.createSpecimen(D.seedState(), testSpec(pid), D.ROLES.collector.actor, 'collector');
  assert.equal(made.specimen.patCode, pid);
  assert.equal(D.patientLookup(made.state, made.specimen.id, pid).found, true);
  assert.throws(() => D.createSpecimen(D.seedState(), testSpec('PAT-RMP-7K4N9'), D.ROLES.collector.actor, 'collector'), /check character/i);
});

test('shared/family phone: non-unique allowed; soft duplicate warns without blocking', () => {
  const cached = [
    { code: 'PAT-RMP-7K4M9', name: 'Sunita Devi', phone: '+91 98000 00001', age: '34', sex: 'F', village: 'Kusumpur' },
    { code: 'PAT-RMP-7K4N2', name: 'Ramesh Kumar', phone: '+91 98000 00001', age: '51', sex: 'M', village: 'Kusumpur' },
  ];
  // Same name + same (or missing) phone → soft duplicate.
  assert.equal(D.findSoftDuplicate(cached, { name: 'sunita  devi', phone: '9800000001' })?.code, 'PAT-RMP-7K4M9');
  assert.equal(D.findSoftDuplicate(cached, { name: 'Sunita Devi' })?.code, 'PAT-RMP-7K4M9');
  // Sharing a family phone with a different name must NOT be treated as a duplicate.
  assert.equal(D.findSoftDuplicate(cached, { name: 'Lakshmi Bai', phone: '9800000001' }), null);
  // Detection is advisory only: two registrations with the same phone both succeed locally.
  assert.equal(D.isPatientCode('PAT-RMP-7K4M9'), true);
  assert.equal(D.isPatientCode('PAT-2214'), true);
});

test('offline patient cache is bounded at 500 with LRU order', () => {
  const records = Array.from({ length: 620 }, (_, i) => ({
    code: `PAT-${String(i).padStart(4, '0')}`,
    name: `Patient ${i}`,
    lastUsedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  }));
  const capped = D.capPatientCache(records, D.MAX_CACHED_PATIENTS);
  assert.equal(D.MAX_CACHED_PATIENTS, 500);
  assert.equal(capped.length, 500);
  assert.equal(capped[0].code, 'PAT-0619', 'most recently used patient is first');
  assert.ok(!capped.some(p => p.code === 'PAT-0000'), 'oldest 120 records evicted');
  // Malformed / duplicate records are dropped before the cap.
  assert.equal(D.capPatientCache([{ code: 'NOPE' }, records[0], records[0]], 10).length, 1);
});

test('pending recollection links a new collection cleanly', () => {
  let st = D.seedState();
  let o = D.generateOtp(st, 'BC-00409', D.ROLES.courier.actor, 'courier'); st = o.state;
  st = D.acceptHandoff(st, 'BC-00409', o.otp, D.ROLES.labtech.actor, 'labtech');
  st = D.qcReject(st, 'BC-00409', 'Haemolysed sample', D.ROLES.labtech.actor, 'labtech');
  const made = D.createSpecimen(st, testSpec('PAT-1987', {
    testType: 'Malaria Smear + RDT', volumeMl: 3, recollectionOf: 'BC-00409',
  }), D.ROLES.collector.actor, 'collector');
  assert.equal(made.specimen.recollectionOf, 'BC-00409');
  assert.equal(made.specimen.status, 'COLLECTED');
  const ev = made.state.ledger.find(e => e.type === 'COLLECTED' && e.specimenId === made.specimen.id);
  assert.match(ev.payload, /RECOLLECTION of BC-00409/);
  assert.equal(made.state.specimens.find(s => s.id === 'BC-00409').status, 'REJECTED');
});

test('server RBAC: facility intake/delta allowed; courier/lab/pathologist get 403; PII encrypted at rest', async (t) => {
  if (!guard(t)) return;
  const phc = await login('asha.verma@dharampur.sample-setu', 'dev-intake-phc');
  const mo = await login('dr.tigga@dharampur.sample-setu', 'dev-intake-mo');
  const admin = await login('k.das@district.sample-setu', 'dev-intake-admin');
  const courier = await login('ravi.kumar@sample-setu', 'dev-intake-courier');
  const lab = await login('meena.joshi@districtlab.sample-setu', 'dev-intake-lab');
  const path = await login('dr.rao@districtlab.sample-setu', 'dev-intake-path');

  const code1 = D.generateCrockfordPid('Dharampur CHC', [], () => 0.31);
  const code2 = D.generateCrockfordPid('Dharampur CHC', [code1], () => 0.62);
  const pii1 = {
    name: 'Sunita Devi', age: '34', dob: '1992-04-11', sex: 'F',
    phone: '+919800000001', familyOrAshaPhone: '+919800000001',
    village: 'Kusumpur', bloodGroup: 'B+', abhaId: '12345678901234', consent: true,
  };
  const pii2 = { ...pii1, name: 'Ramesh Kumar', age: '51', sex: 'M' };
  // Scoped staff create into their own facility; shared phone is explicitly allowed.
  for (const [code, pii] of [[code1, pii1], [code2, pii2]]) {
    const r = await call('POST', '/api/patients', phc, { patient_code: code, pii });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.patient_code, code);
    assert.equal(r.body.facility_id, 'Dharampur CHC');
  }

  const dbRows = (await pool.query('SELECT patient_code, encrypted_pii FROM patient_pii WHERE patient_code = ANY($1::text[]) ORDER BY patient_code', [[code1, code2].sort()])).rows;
  assert.equal(dbRows.length, 2);
  for (const row of dbRows) {
    assert.match(row.encrypted_pii, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    assert.ok(!row.encrypted_pii.includes('Sunita'));
    assert.ok(!row.encrypted_pii.includes('Ramesh'));
    assert.ok(!row.encrypted_pii.includes('9800000001'));
    assert.ok(!row.encrypted_pii.includes('12345678901234'));
  }

  // PHC / supervisor / district admin can delta-sync decrypted facility records.
  for (const sess of [phc, mo]) {
    const got = await call('GET', '/api/patients?limit=500', sess);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.ok(got.body.patients.length >= 2);
    assert.match(got.body.nextSince, /^\d{4}-\d{2}-\d{2}T/);
    const names = got.body.patients.map(p => p.pii.name);
    assert.ok(names.includes('Sunita Devi') && names.includes('Ramesh Kumar'));
    assert.ok(got.body.patients.every(p => p.facility_id === 'Dharampur CHC'));
    assert.equal(got.body.patients[0].pii.phone, '+919800000001', 'shared phone returns for both records');
  }
  const adminGot = await call('GET', '/api/patients?limit=500', admin);
  assert.equal(adminGot.status, 200, JSON.stringify(adminGot.body));
  assert.ok(adminGot.body.patients.length >= 2);

  // Bounded delta: limit=1 → one row + resumable nextSince; future since → empty.
  const page1 = await call('GET', '/api/patients?limit=1', phc);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.patients.length, 1);
  assert.equal(page1.body.limit, 1);
  const page2 = await call('GET', `/api/patients?since=${encodeURIComponent(page1.body.nextSince)}&limit=1`, phc);
  assert.equal(page2.status, 200);
  const future = await call('GET', '/api/patients?since=2999-01-01T00:00:00.000Z', phc);
  assert.equal(future.status, 200);
  assert.equal(future.body.patients.length, 0);

  // Explicit denial for non-intake roles on both list and create.
  for (const sess of [courier, lab, path]) {
    assert.equal((await call('GET', '/api/patients', sess)).status, 403);
    assert.equal((await call('POST', '/api/patients', sess, { patient_code: D.generateCrockfordPid('Dharampur CHC'), pii: pii1 })).status, 403);
  }
  assert.equal((await call('GET', '/api/patients', null)).status, 401);
  // Legacy encrypted-PII route remains compatible.
  assert.equal((await call('POST', '/api/patients/pii', courier, { patient_code: code1, pii: pii1 })).status, 403);
  assert.equal((await call('GET', `/api/patients/${code1}/pii`, courier)).status, 403);

  // Migration objects exist.
  const cols = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='patient_pii'")).rows.map(r => r.column_name);
  assert.ok(cols.includes('updated_at'));
  const idx = (await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname='idx_patient_pii_facility_updated'")).rows;
  assert.equal(idx.length, 1);
  const uniquePhone = (await pool.query(
    "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='patient_pii' AND indexdef ILIKE '%phone%'")).rows;
  assert.equal(uniquePhone.length, 0, 'patient_pii must never have a phone UNIQUE index');
});

test('Stage 3: 40 reference patients are deterministic, valid Crockford PIDs, guardian-complete', () => {
  const rows = assertValidSeedPatients(buildSeedPatients());
  assert.equal(rows.length, 40);
  assert.deepEqual(rows.map(r => r.sourceToken), Array.from({ length: 40 }, (_, i) => `PT-${String(i + 1).padStart(3, '0')}`));

  const prefixes = { Semra: 'SMR', Gondpara: 'GND', Pipariya: 'PPR', Mohgaon: 'MHG', Bhakhara: 'BHK' };
  const minorTokens = [];
  for (const [i, row] of rows.entries()) {
    const check = D.validatePidCheck(row.patient_code);
    assert.equal(check.valid, true, `${row.sourceToken} ${row.patient_code}`);
    assert.equal(check.legacy, false);
    assert.equal(row.patient_code.length, 13, 'PAT-XXX-XXXXX is 13 chars');
    assert.equal(row.code, row.patient_code);
    assert.equal(row.phone, `+91 00000 ${String(i + 1).padStart(5, '0')}`);
    assert.equal(row.sex === 'M' || row.sex === 'F', true);
    assert.equal(row.consent, true);
    assert.equal(row.patient_code.slice(4, 7), prefixes[row.facility.split(' ')[0]], `${row.facility} prefix`);
    if (row.minorStatus === 'Minor') {
      minorTokens.push(row.sourceToken);
      assert.ok(row.guardianName && row.guardianName.length > 2, `${row.sourceToken} guardian`);
      assert.ok(Number(row.age) < 18);
    } else {
      assert.equal(row.guardianName, '');
    }
    assert.ok(row.preferredLanguage && row.noticePreference && row.abhaStatus);
  }
  assert.deepEqual(minorTokens, ['PT-003', 'PT-006', 'PT-010', 'PT-013', 'PT-019', 'PT-022', 'PT-027', 'PT-031', 'PT-040']);
  assert.equal(new Set(rows.map(r => r.name)).size, 40, 'names are unique per row');
  assert.equal(new Set(rows.map(r => r.patient_code)).size, 40, 'PIDs are unique per row');
});

test('Stage 3: seedPatients encrypts 40 rows; ACT-COL-01 sees PT-001..PT-008 at Semra', async (t) => {
  if (!guard(t)) return;
  const seeded = await seedPatients(pool);
  assert.equal(seeded, 40);

  const facilities = [...new Set(buildSeedPatients().map(r => r.facility))];
  const rows = (await pool.query(
    'SELECT patient_code, facility_id, encrypted_pii FROM patient_pii WHERE facility_id = ANY($1::text[])',
    [facilities])).rows;
  assert.ok(rows.length >= 40);
  const names = new Set(buildSeedPatients().map(r => r.name));
  for (const row of rows) {
    assert.match(row.encrypted_pii, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    assert.ok(!LEGACY_PATIENT_CODES.includes(row.patient_code), `legacy code ${row.patient_code} must be removed`);
    for (const name of names) assert.ok(!row.encrypted_pii.includes(name), 'plaintext name leaked');
  }
  const legacyRows = (await pool.query(
    "SELECT count(*)::int AS n FROM patient_pii WHERE patient_code IN ('PAT-2214','PAT-1987','PAT-2301','PAT-1755')")).rows[0].n;
  assert.equal(legacyRows, 0);

  const actor = await login('ACT-COL-01', 'dev-actor-col-01');
  assert.equal(actor.user.actor_token, 'ACT-COL-01');
  assert.equal(actor.user.user_id, 'ACT-COL-01');
  assert.equal(actor.user.role, 'PHC_STAFF');
  assert.equal(actor.user.facility_id, 'Semra Rural PHC');
  assert.equal(actor.user.hpr_id, 'SYN-HPR-N01');
  assert.match(actor.user.languages_known, /Chhattisgarhi/);
  assert.equal(actor.user.allowed_signature_type, 'QR-OTP attestation');

  // Sign-in also works by email, and the same actor surface comes back.
  const actorByEmail = await login('act-col-01@sample-setu.in', 'dev-actor-col-01b');
  assert.equal(actorByEmail.user.actor_token, 'ACT-COL-01');

  const listed = await call('GET', '/api/patients?limit=200', actor);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.patients.length, 8, 'Semra has exactly 8 reference patients');
  const tokens = listed.body.patients.map(p => p.pii.sourceToken).sort();
  assert.deepEqual(tokens, Array.from({ length: 8 }, (_, i) => `PT-${String(i + 1).padStart(3, '0')}`));
  for (const p of listed.body.patients) {
    assert.equal(p.facility_id, 'Semra Rural PHC');
    assert.match(p.patient_code, /^PAT-SMR-[0-9A-HJKMNP-TV-Z]{5}$/);
    assert.equal(D.validatePidCheck(p.patient_code).valid, true);
  }
  assert.equal(listed.body.patients.filter(p => p.pii.minorStatus === 'Minor').length, 2, 'PT-003 + PT-006');
});
