// Stage 3 — unified phone-or-email login, single-use invites, auto PAT tokens.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/lib/domain.js';
import { hexToBytes } from '../src/lib/sha256.js';
import { createPool, createServer } from '../server/index.js';
import { seedUsers, DEMO_PASSWORD } from '../server/seed.js';
import { migrate } from '../server/migrate.js';
import { verifyJwt, hashInviteCode } from '../server/auth.js';
import { createRateLimiter } from '../server/security.js';

const URL_DB = process.env.DATABASE_URL || 'postgresql://sample_setu:sample_setu@127.0.0.1:5433/sample_setu';
let pool, dbOk = false, base, server;

before(async () => {
  pool = createPool(URL_DB);
  try { await pool.query('SELECT 1'); dbOk = true; }
  catch (e) { console.log(`# invites-auth tests SKIPPED: ${e.message}`); }
  if (dbOk) {
    await migrate(pool, { log: () => {} });
    await seedUsers(pool);
    server = createServer(pool, { loginLimiter: createRateLimiter({ limit: 10000, windowMs: 60_000 }) });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
});
after(async () => { server?.close(); await pool?.end(); });

const guard = (t) => { if (!dbOk) { t.skip('Postgres not running'); return false; } return true; };
async function reset(t) {
  if (!guard(t)) return false;
  await pool.query('TRUNCATE custody_events, specimens, device_keys, users RESTART IDENTITY CASCADE');
  await pool.query('DELETE FROM staff_invites');
  await seedUsers(pool);
  return true;
}
async function call(method, path, body, token) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const login = (identifier, password = DEMO_PASSWORD, device_id = `dev-${Math.random().toString(36).slice(2)}`) =>
  call('POST', '/api/auth/login', { identifier, password, device_id });
const legacyLogin = (email, password = DEMO_PASSWORD, device_id = `dev-${Math.random().toString(36).slice(2)}`) =>
  call('POST', '/api/auth/login', { email, password, device_id });

test('login accepts email or phone; password check; pathologist TOTP step-up', async (t) => {
  if (!await reset(t)) return;

  const byEmail = await login('asha.verma@dharampur.sample-setu');
  assert.equal(byEmail.status, 200, JSON.stringify(byEmail.body));
  assert.equal(byEmail.body.user.role, 'PHC_STAFF');
  assert.equal(byEmail.body.requires_2fa, false);

  const byPhone = await login('9876543210');
  assert.equal(byPhone.status, 200, JSON.stringify(byPhone.body));
  assert.equal(byPhone.body.user.facility_id, 'Dharampur CHC');

  const byIntlPhone = await login('+91 98765 43210');
  assert.equal(byIntlPhone.status, 200, JSON.stringify(byIntlPhone.body));

  const legacy = await legacyLogin('asha.verma@dharampur.sample-setu');
  assert.equal(legacy.status, 200, 'legacy {email} must stay backward-compatible');

  const wrong = await login('9876543210', 'wrong-password');
  assert.equal(wrong.status, 401);

  const path = await login('dr.rao@districtlab.sample-setu');
  assert.equal(path.status, 200, JSON.stringify(path.body));
  assert.equal(path.body.requires_2fa, true);
  assert.ok(path.body.token, 'pathologist token is held behind the frontend TOTP step-up');
  const secretHex = (await pool.query("SELECT totp_2fa_secret FROM users WHERE user_id='u-rao-path'")).rows[0].totp_2fa_secret;
  const code = D.hotpCode(hexToBytes(secretHex), D.totpCounter());
  const good = await call('POST', '/api/auth/step-up', { totp_2fa_code: code }, path.body.token);
  assert.equal(good.status, 200, JSON.stringify(good.body));
  const bad = await call('POST', '/api/auth/step-up', { totp_2fa_code: '000000' }, path.body.token);
  assert.equal(bad.status, 403);
  assert.match(bad.body.error, /totp_2fa_code/);
});

test('single-use invite: admin creates, preview is read-only, activation locks role/facility, replay 410', async (t) => {
  if (!await reset(t)) return;
  const admin = (await legacyLogin('k.das@district.sample-setu')).body;
  const supervisor = (await legacyLogin('dr.tigga@dharampur.sample-setu')).body;
  const courier = (await legacyLogin('ravi.kumar@sample-setu')).body;

  assert.equal((await call('POST', '/api/admin/invites', { name:'X', phone:'+919800000001', role:'LAB_TECH', facility_id:'District Lab' })).status, 401);
  assert.equal((await call('POST', '/api/admin/invites', { name:'X', phone:'+919800000001', role:'LAB_TECH', facility_id:'District Lab' }, courier.token)).status, 403);
  const escalation = await call('POST', '/api/admin/invites',
    { name:'Escalate', phone:'+919800000002', role:'DISTRICT_ADMIN', facility_id:'District Quality Cell' }, supervisor.token);
  assert.equal(escalation.status, 403);
  const otherFacility = await call('POST', '/api/admin/invites',
    { name:'Other PHC', phone:'+919800000003', role:'PHC_STAFF', facility_id:'Kusumpur PHC' }, supervisor.token);
  assert.equal(otherFacility.status, 403);
  const ownFacility = await call('POST', '/api/admin/invites',
    { name:'Dharampur Nurse', phone:'+919800000004', role:'PHC_STAFF', facility_id:'Dharampur CHC' }, supervisor.token);
  assert.equal(ownFacility.status, 200, JSON.stringify(ownFacility.body));
  const ownActivated = await call('POST', '/api/auth/activate',
    { code: ownFacility.body.code, password: 'PHCNurse@123', device_id: 'dev-own-phc' });
  assert.equal(ownActivated.status, 200, JSON.stringify(ownActivated.body));
  assert.match(ownActivated.body.user.email, /@staff\.sample-setu$/, 'phone-only invite gets a synthetic login email');
  const phoneOnly = await login('9800000004', 'PHCNurse@123');
  assert.equal(phoneOnly.status, 200, JSON.stringify(phoneOnly.body));
  assert.equal(phoneOnly.body.user.role, 'PHC_STAFF');
  assert.equal(phoneOnly.body.user.facility_id, 'Dharampur CHC');

  const inv = await call('POST', '/api/admin/invites',
    { name:'New Lab Tech', phone:'+919800000005', email:'new.tech@example.in', role:'LAB_TECH', facility_id:'District Lab' }, admin.token);
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.match(inv.body.code, /^[A-Z2-9]{8}$/);
  assert.equal(inv.body.role, 'LAB_TECH');

  const preview = await call('GET', `/api/auth/invite/${inv.body.code}`);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body, { name:'New Lab Tech', role:'LAB_TECH', facility_id:'District Lab' });
  assert.equal(preview.body.phone, undefined, 'preview must not leak phone/email');
  assert.equal((await call('GET', '/api/auth/invite/NOPE2345')).status, 404);

  // Role/facility in the activation body must be ignored; the invite is the lock.
  const activated = await call('POST', '/api/auth/activate', {
    code: inv.body.code, password: 'NewTech@123', device_id: 'dev-new-tech',
    role: 'DISTRICT_ADMIN', facility_id: 'Hacked Facility',
  });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.user.role, 'LAB_TECH');
  assert.equal(activated.body.user.facility_id, 'District Lab');
  const claims = verifyJwt(activated.body.token);
  assert.equal(claims.role, 'LAB_TECH');
  assert.equal(claims.facility_id, 'District Lab');
  assert.ok(activated.body.device.secret_hex);

  const replay = await call('POST', '/api/auth/activate', {
    code: inv.body.code, password: 'NewTech@123', device_id: 'dev-new-tech-2',
  });
  assert.equal(replay.status, 410);
  assert.equal((await call('GET', `/api/auth/invite/${inv.body.code}`)).status, 410);

  const expiredCode = 'EXPIRED9';
  await pool.query(
    `INSERT INTO staff_invites (code_hash,name,phone,email,role,facility_id,district_id,expires_at)
     VALUES ($1,'Expired Tech','+919800000006',NULL,'LAB_TECH','District Lab','Chhattisgarh',NOW() - INTERVAL '1 hour')`,
    [hashInviteCode(expiredCode)]);
  assert.equal((await call('GET', `/api/auth/invite/${expiredCode}`)).status, 410);
  assert.equal((await call('POST', '/api/auth/activate', { code: expiredCode, password: 'Expired@123', device_id: 'dev-expired' })).status, 410);
});

test('pathologist invite returns TOTP setup secret; auto-generated PAT stores encrypted PII', async (t) => {
  if (!await reset(t)) return;
  const admin = (await legacyLogin('k.das@district.sample-setu')).body;
  const phc = (await legacyLogin('asha.verma@dharampur.sample-setu')).body;

  const inv = await call('POST', '/api/admin/invites',
    { name:'Dr. New Path', phone:'+919800000007', email:'new.path@example.in', role:'PATHOLOGIST', facility_id:'District Lab' }, admin.token);
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  const activated = await call('POST', '/api/auth/activate', {
    code: inv.body.code, password: 'NewPath@123', device_id: 'dev-new-path',
  });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.match(activated.body.totp_setup_secret, /^[0-9a-f]{64}$/);
  assert.equal(activated.body.requires_2fa, true);

  const pathLogin = await login('new.path@example.in', 'NewPath@123', 'dev-new-path-login');
  assert.equal(pathLogin.status, 200);
  assert.equal(pathLogin.body.requires_2fa, true);
  const totp = D.hotpCode(hexToBytes(activated.body.totp_setup_secret), D.totpCounter());
  assert.equal((await call('POST', '/api/auth/step-up', { totp_2fa_code: totp }, pathLogin.body.token)).status, 200);

  // Auto-generated PAT-xxxx token (collision-aware), then the existing encrypted-PII flow.
  const used = ['PAT-1000', 'PAT-2222'];
  let i = 0;
  const seq = [0, 0.5, 0.9];
  const generated = D.generatePatientCode(used, () => seq[Math.min(i++, seq.length - 1)]);
  assert.match(generated, /^PAT-\d{4}$/);
  assert.ok(!used.includes(generated));

  const stored = await call('POST', '/api/patients/pii',
    { patient_code: generated, pii: { name: 'Sunita Devi', phone: '+919800000008' } }, phc.token);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  const raw = (await pool.query('SELECT encrypted_pii FROM patient_pii WHERE patient_code=$1', [generated])).rows[0].encrypted_pii;
  assert.match(raw, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
  assert.ok(!raw.includes('Sunita'));
  const read = await call('GET', `/api/patients/${generated}/pii`, undefined, pathLogin.body.token);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.pii.name, 'Sunita Devi');
});
