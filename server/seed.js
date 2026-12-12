// Seed 6 facility-scoped demo accounts + 23 reference actors (ACT-*) and,
// separately, the 40 deterministic reference patients (PT-001…PT-040).
// Run: npm run db:seed. Demo password for every account: Demo@1234.
import { pathToFileURL } from 'node:url';
import { createPool } from './index.js';
import { hashPassword } from './auth.js';
import { storePatientPII } from './privacy.js';
import referenceCatalog from '../src/lib/referenceCatalog.json' with { type: 'json' };
import seedOperations from './data/seedOperations.json' with { type: 'json' };
import { buildSeedPatients, assertValidSeedPatients, LEGACY_PATIENT_CODES } from './data/seedPatients.js';
export { hashPassword };

export const DEMO_PASSWORD = 'Demo@1234';
// Demo-only 2FA secret (hex) for the seeded pathologist; production would
// encrypt per-user at rest and enrol via QR onboarding.
export const PATHOLOGIST_TOTP_SECRET_HEX = '5a1e2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8';

export const DEMO_ACCOUNTS = [
  { user_id: 'u-asha-phc',    name: 'Asha Verma',   email: 'asha.verma@dharampur.sample-setu', phone: '+919876543210',  role: 'PHC_STAFF',     facility_id: 'Dharampur CHC',     district_id: 'Chhattisgarh', facility_code: 'R-DHR-0001', feRole: 'collector' },
  { user_id: 'u-ravi-courier',name: 'Ravi Kumar',   email: 'ravi.kumar@sample-setu', phone: '+919876543211',            role: 'COURIER',       facility_id: 'COURIER_ROUTE_1', district_id: 'Chhattisgarh', facility_code: 'R-CRG-0001', feRole: 'courier' },
  { user_id: 'u-meena-lab',   name: 'Meena Joshi',  email: 'meena.joshi@districtlab.sample-setu', phone: '+919876543212', role: 'LAB_TECH',    facility_id: 'District Lab',    district_id: 'Chhattisgarh', facility_code: 'L-DST-0001', feRole: 'labtech' },
  { user_id: 'u-rao-path',    name: 'Dr. S. Rao',   email: 'dr.rao@districtlab.sample-setu', phone: '+919876543213',    role: 'PATHOLOGIST',   facility_id: 'District Lab',    district_id: 'Chhattisgarh', facility_code: 'L-DST-0001', feRole: 'pathologist', totp: true },
  { user_id: 'u-tigga-mo',    name: 'Dr. P. Tigga', email: 'dr.tigga@dharampur.sample-setu', phone: '+919876543214',    role: 'SUPERVISOR_MO', facility_id: 'Dharampur CHC',   district_id: 'Chhattisgarh', facility_code: 'R-DHR-0001', feRole: 'supervisor' },
  { user_id: 'u-das-admin',   name: 'K. Das',       email: 'k.das@district.sample-setu', phone: '+919876543215',        role: 'DISTRICT_ADMIN',facility_id: 'District Quality Cell', district_id: 'Chhattisgarh', facility_code: 'R-DQC-0001', feRole: 'auditor' },
];

/** Workbook role labels → platform RBAC roles. */
const ACTOR_ROLE_MAP = {
  'PHC Collector': 'PHC_STAFF',
  'Supervising Clinician': 'SUPERVISOR_MO',
  'Courier': 'COURIER',
  'Lab Technician': 'LAB_TECH',
  'Pathologist': 'PATHOLOGIST',
  'Programme Admin': 'DISTRICT_ADMIN',
};

/** Synthetic staff names for the 23 reference actors (never real people). */
const ACTOR_NAMES = {
  'ACT-ADM-01': 'Kavita Sinha',
  'ACT-ADM-02': 'Rakesh Dubey',
  'ACT-CLN-01': 'Dr. Sushil Netam',
  'ACT-CLN-02': 'Dr. Vaishali Deshmukh',
  'ACT-CLN-03': 'Dr. Anil Kumbhare',
  'ACT-COL-01': 'Meera Dhruw',
  'ACT-COL-02': 'Lalita Sori',
  'ACT-COL-03': 'Rupali Meshram',
  'ACT-COL-04': 'Sachin Gawande',
  'ACT-COL-05': 'Tara Baghel',
  'ACT-CUR-01': 'Birju Kaushal',
  'ACT-CUR-02': 'Vijay Mankar',
  'ACT-CUR-03': 'Dinesh Uikey',
  'ACT-CUR-04': 'Sunil Raut',
  'ACT-CUR-05': 'Prakash Yadav',
  'ACT-CUR-06': 'Ashok Sahu',
  'ACT-PAT-01': 'Dr. A. Karkare',
  'ACT-PAT-02': 'Dr. M. Deshpande',
  'ACT-PAT-03': 'Dr. P. Nagpure',
  'ACT-TEC-01': 'Sharda Tiwari',
  'ACT-TEC-02': 'Komal Verma',
  'ACT-TEC-03': 'Nitin Bhandari',
  'ACT-TEC-04': 'Pooja Markam',
};

const ACTOR_FACILITY_STATE = new Map((referenceCatalog.facilities || []).map(f => [f.facility_id, f.state || 'Chhattisgarh']));

/** Build the 23 deterministic ACT-* accounts from server/data/seedOperations.json. */
export function buildActorAccounts() {
  return (seedOperations.actors || []).map((a, index) => {
    const role = ACTOR_ROLE_MAP[a.role];
    if (!role) throw new Error(`unknown actor role: ${a.role}`);
    const facilityCode = a.primary_facility;
    const facilityName = (referenceCatalog.facilities || [])
      .find(f => f.facility_id === facilityCode)?.facility_name || facilityCode;
    const token = a.actor_token;
    return {
      user_id: token,
      actor_token: token,
      name: ACTOR_NAMES[token] || `Synthetic Staff ${index + 1}`,
      email: `${token.toLowerCase()}@sample-setu.in`,
      phone: `+91 00000 1${String(index + 1).padStart(4, '0')}`,
      role,
      facility_id: facilityName,
      district_id: ACTOR_FACILITY_STATE.get(facilityCode) || 'Chhattisgarh',
      facility_code: facilityCode,
      hpr_id: a.hpr_id || null,
      languages_known: a.languages_known || null,
      sms_only: /^yes$/i.test(String(a.sms_only || '').trim()),
      device_channel: a.device_channel || null,
      allowed_signature_type: a.allowed_signature_type || null,
    };
  });
}

export async function seedReferenceData(pool) {
  for (const f of referenceCatalog.facilities || []) {
    await pool.query(
      `INSERT INTO facilities
         (facility_id,facility_code,facility_name,facility_type,block_district,state,
          registration_regime,registration_status,last_verified_date,hfr_id,bmw_cbwtf_tieup)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (facility_id) DO UPDATE SET
         facility_code=EXCLUDED.facility_code, facility_name=EXCLUDED.facility_name,
         facility_type=EXCLUDED.facility_type, block_district=EXCLUDED.block_district,
         state=EXCLUDED.state, registration_regime=EXCLUDED.registration_regime,
         registration_status=EXCLUDED.registration_status,
         last_verified_date=EXCLUDED.last_verified_date, hfr_id=EXCLUDED.hfr_id,
         bmw_cbwtf_tieup=EXCLUDED.bmw_cbwtf_tieup`,
      [f.facility_id, f.facility_id, f.facility_name, f.facility_type, f.block_district, f.state,
       f.registration_regime, f.registration_status, f.last_verified_date, f.hfr_id, f.bmw_cbwtf_tieup]);
  }
  for (const t of referenceCatalog.tests || []) {
    await pool.query(
      `INSERT INTO test_catalog
         (test_id,test_name,discipline,specimen_type,temp_min_c,temp_max_c,
          max_hours_cold_box,max_hours_room_temp,min_volume_ml,recommended_volume_ml,
          sensitive_category,notifiable_flag,rule_json,catalog_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (test_id) DO UPDATE SET
         test_name=EXCLUDED.test_name, discipline=EXCLUDED.discipline,
         specimen_type=EXCLUDED.specimen_type, temp_min_c=EXCLUDED.temp_min_c,
         temp_max_c=EXCLUDED.temp_max_c, max_hours_cold_box=EXCLUDED.max_hours_cold_box,
         max_hours_room_temp=EXCLUDED.max_hours_room_temp, min_volume_ml=EXCLUDED.min_volume_ml,
         recommended_volume_ml=EXCLUDED.recommended_volume_ml,
         sensitive_category=EXCLUDED.sensitive_category, notifiable_flag=EXCLUDED.notifiable_flag,
         rule_json=EXCLUDED.rule_json, catalog_version=EXCLUDED.catalog_version, updated_at=NOW()`,
      [t.test_id, t.test_name, t.discipline, t.specimen_type, t.temp_min_c, t.temp_max_c,
       t.max_hours_cold_box, t.max_hours_room_temp, t.min_volume_ml, t.recommended_volume_ml,
       t.sensitive_test_category, t.notifiable_disease_flag === true,
       JSON.stringify(t), referenceCatalog.catalogVersion]);
  }
  for (const r of referenceCatalog.rejectionReasons || []) {
    await pool.query(
      `INSERT INTO rejection_reasons (code,reason,applies_to,system_flag_behaviour,required_decision_maker,required_follow_up)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (code) DO UPDATE SET
         reason=EXCLUDED.reason, applies_to=EXCLUDED.applies_to,
         system_flag_behaviour=EXCLUDED.system_flag_behaviour,
         required_decision_maker=EXCLUDED.required_decision_maker,
         required_follow_up=EXCLUDED.required_follow_up`,
      [r.code, r.reason, r.applies_to, r.system_flag_behaviour, r.required_decision_maker, r.required_follow_up]);
  }
  return {
    facilities: referenceCatalog.facilities?.length || 0,
    tests: referenceCatalog.tests?.length || 0,
    rejectionReasons: referenceCatalog.rejectionReasons?.length || 0,
  };
}

export async function seedUsers(pool) {
  await seedReferenceData(pool);
  let inserted = 0;
  for (const a of DEMO_ACCOUNTS) {
    const r = await pool.query(
      `INSERT INTO users (user_id, name, email, password_hash, role, facility_id, district_id, facility_code, totp_2fa_secret, phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (user_id) DO UPDATE
         SET name = EXCLUDED.name,
             phone = EXCLUDED.phone,
             facility_code = EXCLUDED.facility_code`,
      [a.user_id, a.name || null, a.email, hashPassword(DEMO_PASSWORD), a.role, a.facility_id, a.district_id,
       a.facility_code || null, a.totp ? PATHOLOGIST_TOTP_SECRET_HEX : null, a.phone || null]);
    inserted += r.command === 'INSERT' ? 1 : 0;
  }
  // Stage 3: 23 reference actors (ACT-COL-01, ACT-TEC-01, …) can sign in with
  // the same demo password because /api/auth/login matches user_id directly.
  const actorPasswordHash = hashPassword(DEMO_PASSWORD);
  for (const a of buildActorAccounts()) {
    const r = await pool.query(
      `INSERT INTO users
         (user_id, name, email, password_hash, role, facility_id, district_id, facility_code,
          phone, actor_token, hpr_id, languages_known, sms_only, device_channel, allowed_signature_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (user_id) DO UPDATE
         SET name = EXCLUDED.name,
             email = EXCLUDED.email,
             role = EXCLUDED.role,
             facility_id = EXCLUDED.facility_id,
             district_id = EXCLUDED.district_id,
             facility_code = EXCLUDED.facility_code,
             phone = EXCLUDED.phone,
             actor_token = EXCLUDED.actor_token,
             hpr_id = EXCLUDED.hpr_id,
             languages_known = EXCLUDED.languages_known,
             sms_only = EXCLUDED.sms_only,
             device_channel = EXCLUDED.device_channel,
             allowed_signature_type = EXCLUDED.allowed_signature_type`,
      [a.user_id, a.name, a.email, actorPasswordHash, a.role, a.facility_id, a.district_id, a.facility_code,
       a.phone, a.actor_token, a.hpr_id, a.languages_known, a.sms_only, a.device_channel, a.allowed_signature_type]);
    inserted += r.command === 'INSERT' ? 1 : 0;
  }
  return inserted;
}

/**
 * Stage 3: seed the 40 deterministic reference patients (PT-001 … PT-040)
 * into the encrypted PII store. Legacy placeholder dropdown rows are removed
 * first so they can never leak back into the intake search. Kept separate from
 * seedUsers() so intake tests that only expect Dharampur CHC stay isolated.
 */
export async function seedPatients(pool) {
  await pool.query('DELETE FROM patient_pii WHERE patient_code = ANY($1::text[])', [LEGACY_PATIENT_CODES]);
  const rows = assertValidSeedPatients(buildSeedPatients());
  for (const row of rows) {
    await storePatientPII(pool, {
      patient_code: row.patient_code,
      facility_id: row.facility,
      pii: row.pii,
    });
  }
  return rows.length;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const pool = createPool();
  try {
    const n = await seedUsers(pool);
    const patients = await seedPatients(pool);
    console.log(`seeded ${n} new user(s) (${DEMO_ACCOUNTS.length} demo + ${buildActorAccounts().length} actors, password: ${DEMO_PASSWORD}); ${patients} reference patients encrypted.`);
  } finally { await pool.end(); }
}
