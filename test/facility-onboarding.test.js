// Stage 16 — one-time bootstrap + safe PHC/LAB facility onboarding & approval.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, createServer } from '../server/index.js';
import { migrate } from '../server/migrate.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { verifyJwt } from '../server/auth.js';
import { createRateLimiter } from '../server/security.js';
import { ensureTestDb, testDbUrl } from './_db.js';

let URL_DB = testDbUrl();
let pool, dbOk = false, base, autoBase, server, autoServer;

before(async () => {
  try { URL_DB = await ensureTestDb(); } catch (e) { console.log(`# test DB unavailable: ${e.message}`); }
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; }
  catch (e) { console.log(`# facility-onboarding tests SKIPPED: ${e.message}`); }
  if (!dbOk) return;
  await migrate(pool, { log: () => {} });
  const limiter = () => createRateLimiter({ limit: 10000, windowMs: 60_000 });
  server = createServer(pool, {
    loginLimiter: limiter(),
    env: { ...process.env, AUTO_APPROVE_FACILITIES: 'false', DEMO_MODE: 'false' },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  autoServer = createServer(pool, {
    loginLimiter: limiter(),
    env: { ...process.env, AUTO_APPROVE_FACILITIES: 'true', DEMO_MODE: 'true' },
  });
  await new Promise(r => autoServer.listen(0, '127.0.0.1', r));
  autoBase = `http://127.0.0.1:${autoServer.address().port}`;
});
after(async () => { server?.close(); autoServer?.close(); await pool?.end(); });

const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };
async function resetAll(t) {
  if (!guard(t)) return false;
  await pool.query('TRUNCATE custody_events, specimens, device_keys, patient_pii, lims_exports, exception_alerts, notification_outbox, users, staff_invites, facility_requests RESTART IDENTITY CASCADE');
  return true;
}
async function call(method, path, body, token, root = base) {
  const r = await fetch(`${root}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const login = (identifier, password = DEMO_PASSWORD, device_id = `dev-${Math.random().toString(36).slice(2)}`) =>
  call('POST', '/api/auth/login', { identifier, password, device_id });

const FACILITY_BASE = {
  facility_type: 'PHC',
  facility_name: 'Kusumpur PHC',
  district_block: 'Bastar / Dharampur',
  facility_code: 'PHC-BSTR-04',
  head_name: 'Sunita Devi',
  phone: '+919811111111',
  password: 'Facility@123',
};

test('system status + one-time bootstrap locks at 409 after first user', async (t) => {
  if (!await resetAll(t)) return;
  const empty = await call('GET', '/api/system/status');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { initialized: false, autoApproveFacilities: false, demoMode: false });

  const boot = await call('POST', '/api/system/bootstrap', {
    name: 'K. Das', phone: '+919876543299', email: 'first.admin@district.sample-setu',
    password: 'FirstAdmin@123', district_id: 'Chhattisgarh', facility_id: 'District Quality Cell',
    device_id: 'dev-first-admin',
  });
  assert.equal(boot.status, 200, JSON.stringify(boot.body));
  assert.equal(boot.body.initialized, true);
  assert.equal(boot.body.user.role, 'DISTRICT_ADMIN');
  assert.equal(boot.body.user.name, 'K. Das');
  assert.match(boot.body.user.facility_code, /^R-[A-Z0-9]{3}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.ok(boot.body.token);
  assert.ok(boot.body.device.secret_hex);
  assert.equal(verifyJwt(boot.body.token).role, 'DISTRICT_ADMIN');

  const initialized = await call('GET', '/api/system/status');
  assert.equal(initialized.body.initialized, true);
  assert.equal(initialized.body.autoApproveFacilities, false);

  const again = await call('POST', '/api/system/bootstrap', {
    name: 'Second Admin', phone: '+919876543298', email: 'second.admin@district.sample-setu',
    password: 'SecondAdmin@123', district_id: 'Chhattisgarh', facility_id: 'Second Office',
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'instance already initialized');
  assert.equal((await call('POST', '/api/system/bootstrap', {})).status, 409, 'lock applies even to invalid payloads');

  const autoStatus = await call('GET', '/api/system/status', undefined, undefined, autoBase);
  assert.equal(autoStatus.body.initialized, true);
  assert.equal(autoStatus.body.autoApproveFacilities, true);
  assert.equal(autoStatus.body.demoMode, true, 'demoMode only turns on when DEMO_MODE=true');
});

test('pending facility registration stays out of users until District Admin approval', async (t) => {
  if (!await resetAll(t)) return;
  await seedUsers(pool);
  const admin = (await call('POST', '/api/auth/login', { email: 'k.das@district.sample-setu', password: DEMO_PASSWORD, device_id: 'dev-onboard-admin' })).body;
  const courier = (await call('POST', '/api/auth/login', { email: 'ravi.kumar@sample-setu', password: DEMO_PASSWORD, device_id: 'dev-onboard-courier' })).body;
  const phc = (await call('POST', '/api/auth/login', { email: 'asha.verma@dharampur.sample-setu', password: DEMO_PASSWORD, device_id: 'dev-onboard-phc' })).body;

  const reg = await call('POST', '/api/facilities/register', FACILITY_BASE);
  assert.equal(reg.status, 202, JSON.stringify(reg.body));
  assert.equal(reg.body.status, 'PENDING_APPROVAL');
  assert.match(reg.body.request_id, /^REQ-[A-F0-9]{4}$/);
  assert.equal(reg.body.facility_type, 'PHC');
  assert.equal(reg.body.facility_name, 'Kusumpur PHC');

  // Not a user yet — correct password reveals pending status, wrong password does not.
  const pendingLogin = await login('9811111111', 'Facility@123');
  assert.equal(pendingLogin.status, 403, JSON.stringify(pendingLogin.body));
  assert.match(pendingLogin.body.error, new RegExp(`pending \\(${reg.body.request_id}\\)`, 'i'));
  assert.equal((await login('9811111111', 'wrong-password')).status, 401);
  const userRows = (await pool.query('SELECT user_id FROM users WHERE phone=$1', ['+919811111111'])).rows;
  assert.equal(userRows.length, 0);

  const stored = (await pool.query('SELECT * FROM facility_requests WHERE request_id=$1', [reg.body.request_id])).rows[0];
  assert.equal(stored.status, 'PENDING_APPROVAL');
  assert.match(stored.password_hash, /^[0-9a-f]+:[0-9a-f]+$/);
  assert.ok(!stored.password_hash.includes('Facility@123'));

  // Admin queue hides password hashes; non-admins are refused.
  const list = await call('GET', '/api/admin/facility-requests', undefined, admin.token);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const listed = list.body.requests.find(r => r.request_id === reg.body.request_id);
  assert.ok(listed);
  assert.equal(listed.password_hash, undefined);
  assert.equal((await call('GET', '/api/admin/facility-requests', undefined, courier.token)).status, 403);
  assert.equal((await call('GET', '/api/admin/facility-requests')).status, 401);
  assert.equal((await call('POST', `/api/admin/facility-requests/${reg.body.request_id}/approve`, {}, courier.token)).status, 403);
  assert.equal((await call('POST', `/api/admin/facility-requests/${reg.body.request_id}/approve`, {}, phc.token)).status, 403);

  const approved = await call('POST', `/api/admin/facility-requests/${reg.body.request_id}/approve`, {}, admin.token);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.ok, true);
  assert.equal(approved.body.request_id, reg.body.request_id);
  assert.equal(approved.body.role, 'PHC_STAFF');
  assert.equal(approved.body.facility_id, 'Kusumpur PHC');
  assert.equal(approved.body.facility_code, reg.body.facility_code);
  assert.equal(approved.body.user.facility_code, reg.body.facility_code);
  assert.ok(approved.body.user_id);

  const after = (await pool.query('SELECT status, reviewed_by FROM facility_requests WHERE request_id=$1', [reg.body.request_id])).rows[0];
  assert.equal(after.status, 'APPROVED');
  assert.equal(after.reviewed_by, 'k.das@district.sample-setu');
  const facilityRow = (await pool.query('SELECT * FROM facilities WHERE facility_code=$1', [reg.body.facility_code])).rows[0];
  assert.equal(facilityRow?.facility_name, 'Kusumpur PHC');
  assert.equal(facilityRow?.facility_type, 'PHC');
  assert.equal(facilityRow?.registration_status, 'Active');
  assert.equal((await call('POST', `/api/admin/facility-requests/${reg.body.request_id}/approve`, {}, admin.token)).status, 409);

  const phcLogin = await login('9811111111', 'Facility@123', 'dev-new-phc-login');
  assert.equal(phcLogin.status, 200, JSON.stringify(phcLogin.body));
  assert.equal(phcLogin.body.user.role, 'PHC_STAFF');
  assert.equal(phcLogin.body.user.name, 'Sunita Devi');
  assert.equal(phcLogin.body.user.facility_id, 'Kusumpur PHC');
  assert.equal(phcLogin.body.user.district_id, 'Bastar / Dharampur');
  assert.equal(phcLogin.body.user.facility_code, reg.body.facility_code);
  assert.ok(phcLogin.body.device.secret_hex);
  const me = await call('GET', '/api/auth/me', undefined, phcLogin.body.token);
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.name, 'Sunita Devi');
  assert.equal(me.body.user.facility_code, reg.body.facility_code);

  // LAB flow maps to LAB_TECH, not PATHOLOGIST/DISTRICT_ADMIN.
  const labReg = await call('POST', '/api/facilities/register', {
    ...FACILITY_BASE,
    facility_type: 'LAB',
    facility_name: 'Bastar Diagnostic Lab',
    facility_code: 'LAB-BSTR-02',
    head_name: 'Meena Joshi',
    phone: '+919822222222',
  });
  assert.equal(labReg.status, 202, JSON.stringify(labReg.body));
  const labApprove = await call('POST', `/api/admin/facility-requests/${labReg.body.request_id}/approve`, {}, admin.token);
  assert.equal(labApprove.status, 200, JSON.stringify(labApprove.body));
  assert.equal(labApprove.body.role, 'LAB_TECH');
  const labLogin = await login('9822222222', 'Facility@123', 'dev-new-lab-login');
  assert.equal(labLogin.status, 200, JSON.stringify(labLogin.body));
  assert.equal(labLogin.body.user.role, 'LAB_TECH');
  assert.equal(labLogin.body.user.name, 'Meena Joshi');
  assert.equal(labLogin.body.user.facility_id, 'Bastar Diagnostic Lab');
  assert.equal(labLogin.body.user.facility_code, labReg.body.facility_code);

  // Reject path leaves the requester unable to sign in.
  const rejectReg = await call('POST', '/api/facilities/register', {
    ...FACILITY_BASE, facility_name: 'Rejected PHC', phone: '+919833333333', facility_code: 'PHC-REJ-01',
  });
  assert.equal(rejectReg.status, 202);
  const rejected = await call('POST', `/api/admin/facility-requests/${rejectReg.body.request_id}/reject`, {}, admin.token);
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.status, 'REJECTED');
  const rejectedLogin = await login('9833333333', 'Facility@123');
  assert.equal(rejectedLogin.status, 403, JSON.stringify(rejectedLogin.body));
  assert.match(rejectedLogin.body.error, new RegExp(`\\(${rejectReg.body.request_id}\\).*rejected`, 'i'));
  assert.equal((await login('9833333333', 'wrong-password')).status, 401);

  // Validation and phone uniqueness.
  assert.equal((await call('POST', '/api/facilities/register', { ...FACILITY_BASE, facility_type: 'PATHOLOGIST' })).status, 400);
  assert.equal((await call('POST', '/api/facilities/register', { ...FACILITY_BASE, phone: '+919844444444', password: 'short' })).status, 400);
  assert.equal((await call('POST', '/api/facilities/register', { ...FACILITY_BASE, phone: '+919811111111', facility_name: 'Duplicate Phone PHC' })).status, 409);
});

test('facility_code is optional: auto-generates unique Crockford codes or accepts a normalised Govt ID', async (t) => {
  if (!await resetAll(t)) return;
  const base = { ...FACILITY_BASE, district_block: 'Gondia' };
  delete base.facility_code;

  const codes = [];
  for (let i = 0; i < 6; i++) {
    const r = await call('POST', '/api/facilities/register', {
      ...base,
      facility_name: `Gondia PHC ${i + 1}`,
      phone: `+9199000000${String(i).padStart(2, '0')}`,
    });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.match(r.body.facility_code, /^R-GND-[0-9A-HJKMNP-TV-Z]{4}$/, r.body.facility_code);
    codes.push(r.body.facility_code);
  }
  const labAuto = await call('POST', '/api/facilities/register', {
    ...base,
    facility_type: 'LAB',
    facility_name: 'Gondia Auto Lab',
    phone: '+919900000098',
  });
  assert.equal(labAuto.status, 202, JSON.stringify(labAuto.body));
  assert.match(labAuto.body.facility_code, /^L-GND-[0-9A-HJKMNP-TV-Z]{4}$/, labAuto.body.facility_code);
  codes.push(labAuto.body.facility_code);
  assert.equal(new Set(codes).size, codes.length, 'auto-generated R-/L- codes must be unique');
  const stored = (await pool.query(
    'SELECT facility_code FROM facility_requests WHERE facility_code = ANY($1::text[])',
    [codes])).rows.map(r => r.facility_code);
  assert.equal(stored.length, codes.length, 'every generated code persisted in facility_requests');

  // A supplied Govt NIN / HFR ID is normalised and accepted instead of generated.
  const supplied = await call('POST', '/api/facilities/register', {
    ...base,
    facility_type: 'LAB',
    facility_name: 'Gondia Diagnostic Lab',
    facility_code: '  hfr-gnd-001 ',
    phone: '+919900000099',
  });
  assert.equal(supplied.status, 202, JSON.stringify(supplied.body));
  assert.equal(supplied.body.facility_code, 'HFR-GND-001');
  const suppliedRow = (await pool.query(
    "SELECT facility_code FROM facility_requests WHERE facility_name='Gondia Diagnostic Lab'")).rows[0];
  assert.equal(suppliedRow.facility_code, 'HFR-GND-001');
});

test('AUTO_APPROVE_FACILITIES=true creates and signs in the facility head immediately', async (t) => {
  if (!await resetAll(t)) return;
  const status = await call('GET', '/api/system/status', undefined, undefined, autoBase);
  assert.equal(status.body.initialized, false);
  assert.equal(status.body.autoApproveFacilities, true);

  const reg = await call('POST', '/api/facilities/register', {
    ...FACILITY_BASE,
    facility_type: 'LAB',
    facility_name: 'Auto Approved Lab',
    facility_code: undefined,
    phone: '+919855555555',
  }, undefined, autoBase);
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.equal(reg.body.status, 'APPROVED');
  assert.equal(reg.body.user.role, 'LAB_TECH');
  assert.equal(reg.body.user.name, 'Sunita Devi');
  assert.equal(reg.body.user.facility_id, 'Auto Approved Lab');
  assert.match(reg.body.facility_code, /^L-[A-Z0-9]{3}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(reg.body.user.facility_code, reg.body.facility_code);
  assert.equal(verifyJwt(reg.body.token).facility_id, 'Auto Approved Lab');
  assert.ok(reg.body.device.secret_hex);
  const autoFacility = (await pool.query('SELECT facility_name, facility_type FROM facilities WHERE facility_code=$1', [reg.body.facility_code])).rows[0];
  assert.equal(autoFacility?.facility_name, 'Auto Approved Lab');
  assert.equal(autoFacility?.facility_type, 'LAB');

  const me = await call('GET', '/api/auth/me', undefined, reg.body.token, autoBase);
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.role, 'LAB_TECH');
  assert.equal(me.body.user.name, 'Sunita Devi');
  assert.equal(me.body.user.facility_code, reg.body.facility_code);

  const login = await call('POST', '/api/auth/login', {
    identifier: '9855555555', password: 'Facility@123', device_id: 'dev-auto-login',
  }, undefined, autoBase);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.role, 'LAB_TECH');
  assert.equal(login.body.user.facility_code, reg.body.facility_code);
  assert.ok(login.body.device.secret_hex);

  const phoneIntl = await call('POST', '/api/auth/login', {
    identifier: '+91 98555 55555', password: 'Facility@123', device_id: 'dev-auto-login-intl',
  }, undefined, autoBase);
  assert.equal(phoneIntl.status, 200, JSON.stringify(phoneIntl.body));
  assert.equal(phoneIntl.body.user.user_id, reg.body.user.user_id);

  const staffId = await call('POST', '/api/auth/login', {
    identifier: reg.body.user.user_id, password: 'Facility@123', device_id: 'dev-auto-login-staff-id',
  }, undefined, autoBase);
  assert.equal(staffId.status, 200, JSON.stringify(staffId.body));
  assert.equal(staffId.body.user.user_id, reg.body.user.user_id);

  // Pending queue is untouched in auto-approve mode.
  const requests = (await pool.query('SELECT count(*)::int AS n FROM facility_requests')).rows[0].n;
  assert.equal(requests, 0);
});
