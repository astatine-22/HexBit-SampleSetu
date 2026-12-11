// Seed 6 facility-scoped demo accounts (idempotent). Run: npm run db:seed
// Demo password for every account: Demo@1234 (documented in README — demo only).
import { randomBytes, scryptSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createPool } from './index.js';

export const DEMO_PASSWORD = 'Demo@1234';
// Demo-only 2FA secret (hex) for the seeded pathologist; production would
// encrypt per-user at rest and enrol via QR onboarding.
export const PATHOLOGIST_TOTP_SECRET_HEX = '5a1e2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8';

export const DEMO_ACCOUNTS = [
  { user_id: 'u-asha-phc',    email: 'asha.verma@dharampur.sample-setu', phone: '+919876543210',  role: 'PHC_STAFF',     facility_id: 'Dharampur CHC',     district_id: 'Chhattisgarh', feRole: 'collector' },
  { user_id: 'u-ravi-courier',email: 'ravi.kumar@sample-setu', phone: '+919876543211',            role: 'COURIER',       facility_id: 'COURIER_ROUTE_1', district_id: 'Chhattisgarh', feRole: 'courier' },
  { user_id: 'u-meena-lab',   email: 'meena.joshi@districtlab.sample-setu', phone: '+919876543212', role: 'LAB_TECH',    facility_id: 'District Lab',    district_id: 'Chhattisgarh', feRole: 'labtech' },
  { user_id: 'u-rao-path',    email: 'dr.rao@districtlab.sample-setu', phone: '+919876543213',    role: 'PATHOLOGIST',   facility_id: 'District Lab',    district_id: 'Chhattisgarh', feRole: 'pathologist', totp: true },
  { user_id: 'u-tigga-mo',    email: 'dr.tigga@dharampur.sample-setu', phone: '+919876543214',    role: 'SUPERVISOR_MO', facility_id: 'Dharampur CHC',   district_id: 'Chhattisgarh', feRole: 'supervisor' },
  { user_id: 'u-das-admin',   email: 'k.das@district.sample-setu', phone: '+919876543215',        role: 'DISTRICT_ADMIN',facility_id: 'District Quality Cell', district_id: 'Chhattisgarh', feRole: 'auditor' },
];

export function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
}

export async function seedUsers(pool) {
  let inserted = 0;
  for (const a of DEMO_ACCOUNTS) {
    const r = await pool.query(
      `INSERT INTO users (user_id, email, password_hash, role, facility_id, district_id, totp_2fa_secret, phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id) DO UPDATE SET phone = EXCLUDED.phone`,
      [a.user_id, a.email, hashPassword(DEMO_PASSWORD), a.role, a.facility_id, a.district_id,
       a.totp ? PATHOLOGIST_TOTP_SECRET_HEX : null, a.phone || null]);
    inserted += r.command === 'INSERT' ? 1 : 0;
  }
  return inserted;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const pool = createPool();
  try {
    const n = await seedUsers(pool);
    console.log(`seeded ${n} new user(s) (${DEMO_ACCOUNTS.length} demo accounts total, password: ${DEMO_PASSWORD})`);
  } finally { await pool.end(); }
}
