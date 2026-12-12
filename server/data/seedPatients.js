// Stage 3 — deterministic reference patient panel (PT-001 … PT-040).
//
// The workbook only carries pseudonymous operational attributes (age, sex,
// village, language, home facility). This helper enriches those rows with
// clearly synthetic identity data and a typo-proof 13-char Crockford Base32
// PID derived from the patient token, so every rerun produces the same panel.
//
// It is intentionally dependency-free (no node:crypto) so the same helper can
// power both the server seed and the offline client fallback.
import { FAC_ID_TO_NAME, generateCrockfordPid, validatePidCheck } from '../../src/lib/domain.js';
import seedOperations from './seedOperations.json' with { type: 'json' };

export const REFERENCE_PATIENT_COUNT = 40;
export const LEGACY_PATIENT_CODES = ['PAT-2214', 'PAT-1987', 'PAT-2301', 'PAT-1755'];

/** Unique synthetic rural Indian names (Chhattisgarh / Maharashtra style). */
const PATIENT_NAMES = [
  'Sunita Devi', 'Ramesh Kumar', 'Aarav Sahu', 'Lakshmi Bai', 'Manoj Netam',
  'Pooja Markam', 'Sanjay Yadav', 'Meena Thakur', 'Anita Dhruw', 'Dev Kumar',
  'Birendra Singh', 'Radha Verma', 'Khushi Sori', 'Jagdish Chandrakar', 'Sarita Kaushal',
  'Shivram Gond', 'Rajesh Meshram', 'Kavita Nagpure', 'Tushar Uikey', 'Ganga Bhandari',
  'Prakash Wankhede', 'Nisha Gawande', 'Rekha Tiwari', 'Mohan Lal', 'Vaishali Deshmukh',
  'Sudhir Patil', 'Sneha Bhoyar', 'Anil Kumbhare', 'Priya Kapse', 'Vikram Raut',
  'Yash Fule', 'Shobha Ingle', 'Deepak Sahu', 'Ritu Mandavi', 'Arjun Baghel',
  'Kiran Pandey', 'Suresh Dewangan', 'Payal Sinha', 'Ghanshyam Rout', 'Aarti Netam',
];

/** Guardian names keyed by source token (all 9 minors). */
const GUARDIANS = {
  'PT-003': 'Ramesh Sahu',
  'PT-006': 'Sunita Markam',
  'PT-010': 'Dev Kumar Dhruw',
  'PT-013': 'Radha Verma',
  'PT-019': 'Prakash Uikey',
  'PT-022': 'Ganga Gawande',
  'PT-027': 'Sudhir Bhoyar',
  'PT-031': 'Vikram Fule',
  'PT-040': 'Aarti Baghel',
};

/** FNV-1a → mulberry32: tiny deterministic PRNG (same output in node + browser). */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sexFor = raw => (/^f/i.test(String(raw || '')) ? 'F' : 'M');

/**
 * Transform the 40 workbook rows into rich, ready-to-seed patient records.
 * Pure + deterministic: no clock, no random(), no DB.
 */
export function buildSeedPatients() {
  const rows = Array.isArray(seedOperations.patients) ? seedOperations.patients : [];
  const used = new Set();
  return rows.map((row, index) => {
    const sourceToken = row.patient_token;
    const facilityId = row.home_facility;
    const facility = FAC_ID_TO_NAME[facilityId] || 'Semra Rural PHC';
    const name = PATIENT_NAMES[index % PATIENT_NAMES.length];
    const age = String(row.age_years ?? '').trim();
    const ageYears = Number(age);
    const minorStatus = row.minor_status === 'Minor' || (Number.isFinite(ageYears) && ageYears < 18) ? 'Minor' : 'Adult';
    const sex = sexFor(row.sex);
    const phone = `+91 00000 ${String(index + 1).padStart(5, '0')}`;
    const guardianName = minorStatus === 'Minor' ? (GUARDIANS[sourceToken] || '') : '';
    const pid = generateCrockfordPid(facility, used, mulberry32(fnv1a(`sample-setu|${sourceToken}`)));
    used.add(pid);
    const pii = {
      name,
      age,
      sex,
      phone,
      village: row.block_state || '',
      preferredLanguage: row.preferred_language || '',
      noticePreference: row.notice_preference || '',
      abhaStatus: row.abha_status || 'None',
      minorStatus,
      guardianName,
      homeFacility: facilityId,
      facility,
      sourceToken,
      consent: true,
    };
    return {
      patient_code: pid,
      code: pid,
      sourceToken,
      name,
      age,
      sex,
      phone,
      village: row.block_state || '',
      preferredLanguage: row.preferred_language || '',
      noticePreference: row.notice_preference || '',
      homeFacility: facilityId,
      facility,
      facility_id: facility,
      abhaStatus: row.abha_status || 'None',
      minorStatus,
      guardianName,
      consent: true,
      pii,
    };
  });
}

/** Fail fast (seed + tests) if enrichment ever produces an invalid PID. */
export function assertValidSeedPatients(rows = buildSeedPatients()) {
  if (rows.length !== REFERENCE_PATIENT_COUNT) {
    throw new Error(`expected ${REFERENCE_PATIENT_COUNT} reference patients, got ${rows.length}`);
  }
  const seen = new Set();
  for (const row of rows) {
    const check = validatePidCheck(row.patient_code);
    if (!check.valid) throw new Error(`${row.sourceToken}: invalid PID ${row.patient_code} — ${check.reason}`);
    if (check.legacy) throw new Error(`${row.sourceToken}: reference PIDs must not be legacy codes`);
    if (row.patient_code.length !== 13) throw new Error(`${row.sourceToken}: PID must be 13 chars`);
    if (seen.has(row.patient_code)) throw new Error(`${row.sourceToken}: duplicate PID ${row.patient_code}`);
    seen.add(row.patient_code);
    if (row.minorStatus === 'Minor' && !row.guardianName) throw new Error(`${row.sourceToken}: minor without guardian`);
  }
  return rows;
}
