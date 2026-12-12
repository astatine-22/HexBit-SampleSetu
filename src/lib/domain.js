import { sha256Hex, sha256Bytes, hmacSha256Bytes } from './sha256.js';
import referenceCatalog from './referenceCatalog.json' with { type: 'json' };

export const GENESIS = '0000000000000000000000000000000000000000000000000000000000000000';
export const TEMP_MIN = 2, TEMP_MAX = 8; // cold-chain window °C (2–8°C refrigerated transport)

export const ROLES = {
  collector:   { label: 'PHC / Collection Staff', actor: 'Asha Verma (ANM)',   home: 'Rampur PHC' },
  courier:     { label: 'Courier',            actor: 'Ravi Kumar (rider)', home: 'PHC → District Lab route' },
  labtech:     { label: 'Lab Technician',     actor: 'Meena Joshi (MLT)',  home: 'District Lab' },
  pathologist: { label: 'Authorising Pathologist', actor: 'Dr. S. Rao',    home: 'District Lab' },
  supervisor:  { label: 'Supervising Clinician / MO', actor: 'Dr. P. Tigga (MO)', home: 'Block PHC / CHC' },
  auditor:     { label: 'District Admin / Auditor',   actor: 'K. Das (DQA)',       home: 'District Quality Cell' },
};
export const TEST_TYPES = ['Complete Blood Count','Malaria Smear + RDT','Sputum AFB','Serum Biochemistry','Dengue NS1 Antigen'];
// Short, judge-friendly labels for the registration form. Canonical values above
// remain the ledger/domain keys so existing chains and tests stay valid.
export const TEST_TYPE_LABELS = {
  'Complete Blood Count': 'CBC',
  'Malaria Smear + RDT': 'Malaria Rapid',
  'Sputum AFB': 'TB Sputum',
  'Serum Biochemistry': 'Serum Biochemistry',
  'Dengue NS1 Antigen': 'Dengue NS1',
};
// Minimum specimen volume (mL) per test — pre-seal check at collection (Failure 1).
export const MIN_VOLUME_ML = { 'Complete Blood Count':3, 'Malaria Smear + RDT':2, 'Sputum AFB':5, 'Serum Biochemistry':4, 'Dengue NS1 Antigen':3 };
export const PHCS = ['Rampur PHC','Kusumpur PHC','Dharampur CHC','Belkheda PHC'];

/* ---------- Stage 1 clinical reference catalog ---------- */
const catalogKey = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const CATALOG_TESTS = Array.isArray(referenceCatalog.tests) ? referenceCatalog.tests : [];
export const REFERENCE_TESTS = CATALOG_TESTS;
export const REFERENCE_FACILITIES = Array.isArray(referenceCatalog.facilities) ? referenceCatalog.facilities : [];
const CATALOG_BY_ID = new Map(CATALOG_TESTS.map(t => [t.test_id, t]));
const CATALOG_INDEX = new Map();
for (const t of CATALOG_TESTS) {
  for (const key of [t.test_id, t.test_name, ...(t.alternate_names || [])]) {
    if (key) CATALOG_INDEX.set(catalogKey(key), t);
  }
}
for (const [legacy, testId] of Object.entries(referenceCatalog.legacyAliases || {})) {
  const rule = CATALOG_BY_ID.get(testId);
  if (rule) CATALOG_INDEX.set(catalogKey(legacy), rule);
}

export function lookupTestRule(testNameOrId) {
  if (testNameOrId && typeof testNameOrId === 'object') {
    const candidate = testNameOrId.test_id || testNameOrId.testType || testNameOrId.test_name;
    return candidate ? lookupTestRule(candidate) : null;
  }
  return CATALOG_INDEX.get(catalogKey(testNameOrId)) || null;
}

/** Normalised sensitivity class for consent + masking decisions.
 *  Returns null for the catalog's "None" / empty category. HIV and STI are
 *  collapsed to stable codes so callers never hand-match long free text. */
export function sensitiveCategoryFor(testNameOrId) {
  const rule = lookupTestRule(testNameOrId);
  const raw = String(rule?.sensitive_test_category || '').trim();
  if (!raw || /^none$/i.test(raw)) return null;
  if (/hiv/i.test(raw)) return 'HIV';
  if (/\bsti\b/i.test(raw)) return 'STI';
  if (/tuber|\btb\b/i.test(raw)) return 'TB';
  if (/hepatitis/i.test(raw)) return 'HEPATITIS';
  return raw.split(/[/(]/)[0].trim().toUpperCase() || null;
}

/* ---------- Access Matrix view helpers (CR-06 role masking) ---------- */
const VIEW_ROLE_ALIASES = {
  PHC_STAFF: 'collector', COURIER: 'courier', LAB_TECH: 'labtech',
  PATHOLOGIST: 'pathologist', SUPERVISOR_MO: 'supervisor', DISTRICT_ADMIN: 'auditor',
};
export const normalizeViewRole = role => VIEW_ROLE_ALIASES[role] || role;

/** Raw diagnostic values stay with the clinical bench (and patient release gate). */
export function canViewResultValue(role) {
  return ['labtech', 'pathologist', 'supervisor'].includes(normalizeViewRole(role));
}

/** Role-safe label for operational lists. Courier never sees tests; the
 *  auditor masks sensitive/HIV categories per the Access Matrix. */
export function visibleTestLabel(specOrTest, role) {
  const testType = typeof specOrTest === 'string'
    ? specOrTest
    : String(specOrTest?.testType || specOrTest?.test_type || '');
  const roleKey = normalizeViewRole(role);
  if (roleKey === 'courier') return 'Sealed Specimen Package';
  if (roleKey === 'auditor') {
    const category = (typeof specOrTest === 'object' && specOrTest?.sensitiveCategory)
      || sensitiveCategoryFor(testType);
    return category ? 'Protected Test Category (HIV/AIDS Act)' : testType;
  }
  return testType;
}

export function minVolumeFor(testNameOrId, patientAgeYears = null) {
  const original = String(testNameOrId || '').trim();
  const legacyKey = Object.keys(MIN_VOLUME_ML).find(k => k.toLowerCase() === original.toLowerCase());
  const hasAge = patientAgeYears !== null && patientAgeYears !== undefined && String(patientAgeYears).trim() !== '';
  const rule = lookupTestRule(testNameOrId);
  if (!rule) return legacyKey ? MIN_VOLUME_ML[legacyKey] : null;
  const age = hasAge ? Number(patientAgeYears) : NaN;
  if (Number.isFinite(age)) {
    if (age < 1 && Number.isFinite(rule.neonatal_min)) return rule.neonatal_min;
    if (age < 18 && Number.isFinite(rule.pediatric_min)) return rule.pediatric_min;
  }
  return legacyKey ? MIN_VOLUME_ML[legacyKey] : Number.isFinite(rule.min_volume_ml) ? rule.min_volume_ml : null;
}

export function tempWindowFor(testNameOrId) {
  const rule = lookupTestRule(testNameOrId);
  if (!rule) {
    return {
      minC: TEMP_MIN, maxC: TEMP_MAX, allowColdBox: true, allowRoomTemp: true,
      maxHoursColdBox: null, maxHoursRoomTemp: null, maxHoursAtRange: null,
      dryIceRequired: false, lightSensitive: false, doNotRefrigerate: false,
    };
  }
  return {
    minC: Number.isFinite(rule.temp_min_c) ? rule.temp_min_c : TEMP_MIN,
    maxC: Number.isFinite(rule.temp_max_c) ? rule.temp_max_c : TEMP_MAX,
    allowColdBox: rule.allow_cold_box !== false,
    allowRoomTemp: rule.allow_room_temp !== false,
    maxHoursColdBox: Number.isFinite(rule.max_hours_cold_box) ? rule.max_hours_cold_box : null,
    maxHoursRoomTemp: Number.isFinite(rule.max_hours_room_temp) ? rule.max_hours_room_temp : null,
    maxHoursAtRange: Number.isFinite(rule.max_hours_at_range) ? rule.max_hours_at_range : null,
    dryIceRequired: rule.dry_ice_required === true,
    lightSensitive: rule.light_sensitive === true,
    doNotRefrigerate: rule.do_not_refrigerate === true,
  };
}

/** Advisory only: returns flags for human review. Never changes specimen status. */
export function assessSpecimenHandling(spec, observedTempC, elapsedHours = 0) {
  const testName = spec?.testType || spec?.test_type || spec?.test || spec;
  const rule = lookupTestRule(testName);
  const window = tempWindowFor(testName);
  const flags = [];
  const temp = Number(observedTempC);
  const elapsed = Number(elapsedHours);
  const labAction = rule?.lab_action || 'Notify the authorised decision-maker; do not auto-reject.';
  const frozenWindow = window.maxC < 0;
  if (Number.isFinite(temp)) {
    if (temp < window.minC || temp > window.maxC) {
      flags.push({
        code: 'TEMP_OUT_OF_RANGE', severity: 'high',
        message: `${temp}°C is outside the expected ${window.minC}–${window.maxC}°C window for ${rule?.test_name || testName}.`,
        labAction,
      });
    }
    if (!frozenWindow && window.doNotRefrigerate && temp <= 8) {
      flags.push({
        code: 'DO_NOT_REFRIGERATE', severity: 'critical',
        message: `${rule?.test_name || testName} must not be refrigerated or placed on ice (observed ${temp}°C).`,
        labAction,
      });
    }
    if (!frozenWindow && window.allowColdBox === false && temp >= 2 && temp <= 8) {
      flags.push({
        code: 'COLD_BOX_NOT_ALLOWED', severity: 'critical',
        message: `This test is not suitable for a 2–8°C ice-pack cold box (observed ${temp}°C).`,
        labAction,
      });
    }
  }
  if (Number.isFinite(temp) && Number.isFinite(elapsed)) {
    const maxHours = frozenWindow
      ? window.maxHoursAtRange
      : temp >= 2 && temp <= 8 ? window.maxHoursColdBox : window.maxHoursRoomTemp;
    if (Number.isFinite(maxHours) && elapsed > maxHours) {
      flags.push({
        code: 'TRANSIT_WINDOW_EXCEEDED', severity: 'medium',
        message: `Elapsed ${elapsed}h exceeds the ${maxHours}h transport window for ${rule?.test_name || testName}.`,
        labAction,
      });
    }
  }
  return { ok: flags.length === 0, flags };
}

export const referenceCatalogVersion = referenceCatalog.catalogVersion;

/* ---------- Crockford Base32 patient IDs (typo-proof) ----------
   Alphabet excludes O/I/L/U. The final check character is computed from the
   3-char PHC code + 4-char random body so a single substituted character (and
   typical adjacent transpositions) fails validation, while legacy seeded
   PAT-XXXX codes stay readable. */
export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// 3^i mod 32 — position weights make single-character substitutions detectable.
const CROCKFORD_WEIGHTS = [1, 3, 9, 27, 17, 19, 25, 11, 31, 29, 23, 5, 15, 13, 7, 21];
const PHC_CODE_MAP = {
  'Rampur PHC': 'RMP',
  'Kusumpur PHC': 'KSP',
  'Dharampur CHC': 'DHR',
  'Belkheda PHC': 'BLK',
  // Stage 3 reference panel (referenceCatalog.json facilities)
  'Semra Rural PHC': 'SMR',
  'Gondpara Rural PHC': 'GND',
  'Pipariya Border PHC': 'PPR',
  'Mohgaon Tribal PHC': 'MHG',
  'Bhakhara Block CHC': 'BHK',
};
/** Facility registry IDs → human-readable facility names (referenceCatalog). */
export const FAC_ID_TO_NAME = {
  'FAC-PHC-01': 'Semra Rural PHC',
  'FAC-PHC-02': 'Gondpara Rural PHC',
  'FAC-PHC-03': 'Pipariya Border PHC',
  'FAC-PHC-04': 'Mohgaon Tribal PHC',
  'FAC-CHC-05': 'Bhakhara Block CHC',
  'FAC-LAB-01': 'Dhamtari District Referral Lab',
  'FAC-LAB-02': 'Mahanadi Diagnostics Private Lab',
  'FAC-LAB-03': 'Bastar Regional Medical College Lab',
};
export function phcCodePrefix(phcName) {
  return PHC_CODE_MAP[phcName] || 'PHC';
}
function crockfordValue(ch) {
  const c = String(ch || '').toUpperCase();
  if (c === 'O') return 0;          // Crockford aliases
  if (c === 'I' || c === 'L') return 1;
  const i = CROCKFORD_ALPHABET.indexOf(c);
  return i >= 0 ? i : null;
}
export function crockfordCheckChar(body) {
  let sum = 15; // domain salt (keeps the documented PAT-RMP-7K4M9 example stable)
  [...String(body || '').toUpperCase()].forEach((ch, i) => {
    sum += (crockfordValue(ch) ?? 0) * CROCKFORD_WEIGHTS[i % CROCKFORD_WEIGHTS.length];
  });
  return CROCKFORD_ALPHABET[((sum % 32) + 32) % 32];
}
export function validatePidCheck(pid) {
  const normalized = String(pid || '').trim().toUpperCase();
  // Legacy seeded / imported codes: PAT-2214, PAT-1987, ...
  if (/^PAT-[A-Z0-9]{4}$/.test(normalized)) {
    return { valid: true, normalized, legacy: true };
  }
  const m = normalized.match(/^PAT-([A-Z0-9]{3})-([A-Z0-9]{5})$/);
  if (!m) {
    return { valid: false, normalized, legacy: false, reason: 'Patient code must look like PAT-XXX-XXXXX (new) or PAT-XXXX (legacy).' };
  }
  const prefix = m[1], data = m[2].slice(0, 4), check = m[2][4];
  const body = prefix + data;
  if ([...body].some(ch => crockfordValue(ch) === null) || crockfordValue(check) === null) {
    return { valid: false, normalized, legacy: false, reason: 'Patient code contains a character outside Crockford Base32 (O/I/L/U are not valid data characters).' };
  }
  const expected = crockfordCheckChar(body);
  const supplied = CROCKFORD_ALPHABET[crockfordValue(check)];
  if (supplied !== expected) {
    return { valid: false, normalized, legacy: false, expected, reason: `Patient code check character is invalid (expected ${expected}). Check for a typing mistake.` };
  }
  return { valid: true, normalized, legacy: false, expected };
}
export function generateCrockfordPid(phcName, usedCodes = [], random = Math.random) {
  const prefix = phcCodePrefix(phcName);
  const used = new Set([...usedCodes].map(c => String(c).toUpperCase()));
  for (let i = 0; i < 500; i++) {
    let body = '';
    for (let j = 0; j < 4; j++) {
      const idx = Math.min(31, Math.max(0, Math.floor(random() * 32)));
      body += CROCKFORD_ALPHABET[idx];
    }
    const code = `PAT-${prefix}-${body}${crockfordCheckChar(prefix + body)}`;
    if (!used.has(code)) return code;
  }
  // Extremely unlikely fallback: still deterministic and check-character valid.
  const stamp = Date.now().toString(32).toUpperCase().replace(/[^0-9A-Z]/g, '').slice(-4).padEnd(4, '0');
  return `PAT-${prefix}-${stamp}${crockfordCheckChar(prefix + stamp)}`;
}

/* ---------- bounded local patient cache (LRU-ish) ---------- */
export const MAX_CACHED_PATIENTS = 500;
export function isPatientCode(code) {
  const c = String(code || '').trim().toUpperCase();
  return /^PAT-[A-Z0-9]{4}$/.test(c) || /^PAT-[A-Z0-9]{3}-[A-Z0-9]{5}$/.test(c);
}
export function capPatientCache(records = [], max = MAX_CACHED_PATIENTS) {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_CACHED_PATIENTS;
  const seen = new Set();
  const unique = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || !isPatientCode(rec.code)) continue;
    const key = String(rec.code).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...rec, code: key });
  }
  const stamp = p => {
    const t = Date.parse(p.lastUsedAt || p.updatedAt || p.createdAt || 0);
    return Number.isFinite(t) ? t : 0;
  };
  return unique.sort((a, b) => stamp(b) - stamp(a)).slice(0, limit);
}
const normalizeName = s => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const phoneDigits = s => String(s || '').replace(/\D/g, '');
function namesSimilar(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return true;
  const at = a.split(' ').filter(t => t.length >= 3);
  const bt = new Set(b.split(' ').filter(t => t.length >= 3));
  return at.some(t => bt.has(t));
}
/** Non-blocking soft duplicate check for the intake form. Returns a cached
 *  patient when the typed name is close (and phone agrees / is absent). */
export function findSoftDuplicate(patients = [], { name, phone } = {}) {
  const n = normalizeName(name), p = phoneDigits(phone);
  if (n.length < 2) return null;
  for (const rec of Array.isArray(patients) ? patients : []) {
    if (!rec || !isPatientCode(rec.code)) continue;
    const rn = normalizeName(rec.name || rec.maskedName);
    if (!namesSimilar(n, rn)) continue;
    const rp = phoneDigits(rec.phone || rec.familyOrAshaPhone);
    if (!p || !rp || p.slice(-10) === rp.slice(-10) || n === rn) return rec;
  }
  return null;
}
export const LABS = ['District Lab','Mission Hospital Lab','Medical College Lab'];
const LEGACY_QC_REJECT_REASONS = ['Insufficient volume','Haemolysed sample','Temperature excursion','Broken / leaking seal','Wrong container or label mismatch','Delayed beyond stability window'];
export const REJECTION_REASONS = Array.isArray(referenceCatalog.rejectionReasons) ? referenceCatalog.rejectionReasons : [];
export const QC_REJECT_CODES = REJECTION_REASONS.map(r => r.code);
export const QC_REJECT_REASONS = [...LEGACY_QC_REJECT_REASONS, ...REJECTION_REASONS.flatMap(r => [r.code, `${r.code}: ${r.reason}`])];
export function lookupRejectionReason(value) {
  const key = String(value || '').trim().toLowerCase();
  return REJECTION_REASONS.find(r => r.code.toLowerCase() === key
    || r.reason.toLowerCase() === key
    || `${r.code.toLowerCase()}: ${r.reason.toLowerCase()}` === key) || null;
}
function resolveRejectionReason(value) {
  const input = String(value || '').trim();
  if (!input) return null;
  const byCode = lookupRejectionReason(input);
  if (byCode) return { code: byCode.code, reason: byCode.reason, legacy: LEGACY_QC_REJECT_REASONS.includes(input) };
  if (LEGACY_QC_REJECT_REASONS.includes(input)) {
    const match = REJECTION_REASONS.find(r => input.toLowerCase().includes(r.reason.toLowerCase()));
    return { code: match?.code || null, reason: input, legacy: true };
  }
  return null;
}
export const DELAY_REASONS = ['Vehicle breakdown','Road / weather disruption','Courier delayed at another facility','Cold-box problem'];
export const STATUSES = ['COLLECTED','WITH_COURIER','RECEIVED','QC_ACCEPTED','RESULT_LOCKED','AUTHORISED','QUARANTINED','REJECTED'];
export const SLA_HOURS = 24, STUCK_COURIER_HOURS = 6, STUCK_PICKUP_HOURS = 12;

/** Auto-generate a pseudonymised PAT-xxxx token, skipping any code already used
 *  by the ledger or the local patient registry. PII never participates. */
export function generatePatientCode(usedCodes = [], random = Math.random) {
  const used = new Set([...usedCodes].map(c => String(c).toUpperCase()));
  for (let i = 0; i < 200; i++) {
    const code = `PAT-${Math.floor(random() * 9000) + 1000}`;
    if (!used.has(code)) return code;
  }
  return `PAT-${String(Date.now()).slice(-4)}`;
}

/* ----- offline TOTP/HMAC (RFC 4226 HOTP + RFC 6238 TOTP, 30s step) -----
   Demo route key stands in for the per-route key provisioned to PHC/courier/lab
   devices at enrolment. Both sides derive the same secret locally; the receiver
   recomputes TOTP for counters −1/0/+1 — no internet, no SMS, code expires. */
export const ROUTE_KEY_DEMO = 'DEMO-ROUTE-KEY-CHHATTISGARH-PHC-DISTRICT-001';
export function handoffSecretBytes(specimenId, stage) {
  return sha256Bytes(`${ROUTE_KEY_DEMO}|${specimenId}|stage${stage}`);
}
export function hotpCode(secretBytes, counter, digits = 6) {
  const msg = new Uint8Array(8); new DataView(msg.buffer).setUint32(4, counter >>> 0);
  // counters here are < 2^32 (30s steps since epoch ≈ 1.9e7·… fits); high word:
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 4294967296));
  const h = hmacSha256Bytes(secretBytes, msg);
  const off = h[31] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | ((h[off+1] & 0xff) << 16) | ((h[off+2] & 0xff) << 8) | (h[off+3] & 0xff);
  return String(bin % (10 ** digits)).padStart(digits, '0');
}
export const totpCounter = (timeMs = Date.now()) => Math.floor(timeMs / 30000);
export function totpCode(secretBytes, timeMs = Date.now()) { return hotpCode(secretBytes, totpCounter(timeMs)); }

const clone = s => JSON.parse(JSON.stringify(s));
export const inTempRange = t => t >= TEMP_MIN && t <= TEMP_MAX;
export const specimenIdFor = seq => 'BC-' + String(seq).padStart(5, '0');

function canonical(ev) {
  return [ev.specimenId, ev.type, ev.actor, ev.role, ev.ts, ev.payload, ev.prevHash].join('|');
}
export function hashEvent(ev) { return sha256Hex(canonical(ev)); }

// Append one hash-chained ledger event. payload must be a stable string.
export function appendEvent(state, { specimenId, type, actor, role, ts, payload, otpHash = null, meta = null }) {
  const prev = state.ledger.length ? state.ledger[state.ledger.length - 1].hash : GENESIS;
  const payloadText = String(payload ?? '');
  const ev = {
    seq: state.ledger.length + 1, specimenId, type, actor, role,
    ts: ts ?? new Date().toISOString(), payload: payloadText, prevHash: prev, otpHash,
    sync: 'pending',
    ...(meta ? { payload_json: { text: payloadText, ...meta } } : {}),
  };
  ev.hash = hashEvent(ev);
  state.ledger.push(ev);
  return ev;
}

function getSpecimen(state, id) {
  const s = state.specimens.find(x => x.id === id);
  if (!s) throw new Error(`Specimen ${id} not found`);
  return s;
}
function requireRole(role, allowed, action) {
  if (!allowed.includes(role)) {
    const e = new Error(`${action} requires role: ${allowed.map(r => ROLES[r].label).join(' or ')}. You are acting as ${ROLES[role].label}.`);
    e.ghost = true; throw e;
  }
}

/** Validate a persisted state blob (localStorage). Malformed/corrupt data
 *  (truncated JSON already handled by caller, wrong shapes, unknown statuses)
 *  recovers to a fresh seeded state instead of crashing the app. */
export function sanitizeState(raw) {
  try {
    if (!raw || typeof raw !== 'object') return seedState();
    if (!Array.isArray(raw.specimens) || !Array.isArray(raw.ledger)) return seedState();
    const okSpec = s => s && typeof s === 'object' && typeof s.id === 'string' && STATUSES.includes(s.status) && typeof s.patCode === 'string' && Array.isArray(s.tempReadings);
    if (!raw.specimens.every(okSpec)) return seedState();
    const okEv = ev => ev && typeof ev === 'object' && typeof ev.hash === 'string' && typeof ev.prevHash === 'string' && typeof ev.type === 'string';
    if (!raw.ledger.every(okEv)) return seedState();
    return {
      specimens: raw.specimens, ledger: raw.ledger,
      online: raw.online !== false,
      ghostAttempts: Number.isFinite(raw.ghostAttempts) ? raw.ghostAttempts : 0,
      nextSeq: Number.isFinite(raw.nextSeq) ? raw.nextSeq : 412 + raw.specimens.length,
      role: ROLES[raw.role] ? raw.role : 'collector',
    };
  } catch { return seedState(); }
}

/* ---------- state factory + seed ---------- */
export function emptyState() {
  return { specimens: [], ledger: [], online: true, ghostAttempts: 0, nextSeq: 412, role: 'collector' };
}

export function createSpecimen(stateIn, input, actor, role) {
  const state = clone(stateIn);
  requireRole(role, ['collector'], 'Registering a specimen');
  const pidCheck = validatePidCheck(input.patCode);
  if (!pidCheck.valid) throw new Error(`${pidCheck.reason} Use the patient selector to generate a valid pseudonymised code (no names).`);
  const rule = lookupTestRule(input.testType);
  if (!rule) throw new Error('Pick a test type from the reference catalog.');
  const sensitiveCategory = sensitiveCategoryFor(input.testType);
  const requiresSpecificConsent = sensitiveCategory === 'HIV' || sensitiveCategory === 'STI';
  if (requiresSpecificConsent && !input.hivConsent) {
    throw new Error(`${sensitiveCategory} testing requires HIV/AIDS Act 2017 specific informed consent, recorded separately from general diagnostic consent.`);
  }
  if (!input.sealIntact) throw new Error('Pre-seal check failed: confirm the tamper-evident seal is intact before registering.');
  if (!input.coldPackOk) throw new Error('Pre-seal check failed: conditioned cold packs / cold box must be confirmed before dispatch.');
  const temp = Number(input.packTemp);
  if (!Number.isFinite(temp)) throw new Error('Enter the packing temperature (°C).');
  const patientAge = input.patientAgeYears ?? input.age ?? null;
  const minVol = minVolumeFor(input.testType, patientAge);
  const volume = Number(input.volumeMl);
  if (!Number.isFinite(volume) || volume <= 0) throw new Error(`Enter the collected volume (mL). ${input.testType} needs at least ${minVol} mL.`);
  if (volume < minVol) throw new Error(`Inadequate volume: ${volume} mL collected, ${input.testType} requires ≥ ${minVol} mL. Registration blocked — recollect before sealing (prevents a wasted journey that would be rejected at the lab).`);
  const window = tempWindowFor(input.testType);
  const frozenWindow = window.maxC < 0;
  if (!frozenWindow && window.doNotRefrigerate && temp <= 8) {
    throw new Error(`${input.testType} must not be refrigerated or cold-packed. Transport at ${window.minC}–${window.maxC}°C ${window.maxC >= 30 ? 'dry ambient' : 'ambient'} — do not use ice packs or a 2–8°C cold box.`);
  }
  const id = specimenIdFor(state.nextSeq++);
  const ts = new Date().toISOString();
  const s = {
    id, patCode: input.patCode.toUpperCase(), testType: input.testType, phc: input.phc,
    collectedAt: ts, collector: actor, status: 'COLLECTED', sealIntact: true,
    holder: actor, courier: null, receivedBy: null, assignedLab: input.assignedLab || 'District Lab',
    volumeMl: volume, coldPackOk: true, preSealConfirmed: true,
    sensitiveCategory: sensitiveCategory || null,
    hivConsent: requiresSpecificConsent ? true : false,
    tempReadings: [{ t: ts, temp, by: actor, note: 'at packing' }],
    excursion: temp < window.minC || temp > window.maxC || (!frozenWindow && window.doNotRefrigerate && temp <= 8), result: null, resultHash: null,
    authorisedBy: null, authorisedAt: null, qc: null,
    dispatchedAt: null, receivedAt: null, delays: [], recollectionOf: input.recollectionOf || null,
    pendingOtpHash: null, pendingOtpCounter: null, handoffStage: 0, // 0 none, 1 collector→courier, 2 courier→lab
  };
  state.specimens.unshift(s);
  const transport = window.doNotRefrigerate
    ? `${window.minC}–${window.maxC}°C ambient (no refrigeration)`
    : window.maxC <= 0 ? `${window.minC}–${window.maxC}°C frozen` : `${window.minC}–${window.maxC}°C transport`;
  appendEvent(state, { specimenId: id, type: 'COLLECTED', actor, role, ts,
    payload: `${input.testType} · ${input.phc} · ${volume}mL (min ${minVol}) · ${transport} · pack ${temp}°C · seal intact · patient ${s.patCode}${s.recollectionOf ? ` · RECOLLECTION of ${s.recollectionOf}` : ''}${requiresSpecificConsent ? ' · HIV/AIDS Act 2017 specific informed consent recorded' : ''} · → ${s.assignedLab}` });
  return { state, specimen: s };
}
export function collectSpecimen(stateIn, input, actor, role) {
  return createSpecimen(stateIn, input, actor, role);
}

/** Courier 2-factor physical verification: signed v:2 QR + matching BC tube barcode.
 *  No OTP is required for this strict scan path; it replaces it for pickup/delivery. */
export function completeCourierScanHandoff(stateIn, id, actor, role, packet, { mode = null } = {}) {
  const state = clone(stateIn);
  if (role !== 'courier') throw new Error('Courier scan confirmation requires the Courier role.');
  const idUp = String(id || '').trim().toUpperCase();
  const meta = packet?.payload && typeof packet.payload === 'object' ? packet.payload : (packet || {});
  const qrVerified = packet?.qrVerified === true;
  const checked = Array.isArray(packet?.checkedTubes) ? packet.checkedTubes.map(x => String(x).toUpperCase()) : [];
  const missing = Array.isArray(packet?.missingTubes) ? packet.missingTubes.map(x => String(x).toUpperCase()) : [];
  if (!qrVerified || !packet || !Array.isArray(packet.checkedTubes) || !checked.includes(idUp)) {
    throw new Error(`Physical barcode match required: scan/enter tube ${idUp} and match it to the signed QR packet before confirming custody.`);
  }
  let s = state.specimens.find(x => String(x.id).toUpperCase() === idUp);
  const targetMode = s
    ? (s.status === 'COLLECTED' ? 'WITH_COURIER' : s.status === 'WITH_COURIER' ? 'RECEIVED' : null)
    : (mode === 'RECEIVED' ? 'RECEIVED' : 'WITH_COURIER');
  if (!targetMode) throw new Error(`${idUp} is ${s.status} — no courier scan transition is available.`);
  if (targetMode === 'RECEIVED' && missing.length) {
    throw new Error('All packet tubes must be matched before marking Received at Lab. Report missing tubes separately.');
  }
  const pkg = meta.pkg || packet?.pkg || idUp;
  const toLab = meta.to || packet?.toLab || s?.assignedLab || 'District Lab';
  const fromFacility = meta.from || packet?.fromFacility || s?.phc || 'PHC';
  if (!s) {
    s = {
      id: idUp, patCode: '', testType: 'Laboratory study', phc: fromFacility,
      assignedLab: toLab, collectedAt: new Date().toISOString(), collector: 'Remote PHC',
      status: targetMode, sealIntact: true, holder: actor, courier: null, receivedBy: null,
      volumeMl: null, coldPackOk: true, preSealConfirmed: true,
      tempReadings: [], excursion: false, result: null, resultHash: null,
      authorisedBy: null, authorisedAt: null, qc: null, dispatchedAt: null, receivedAt: null,
      delays: [], recollectionOf: null, pendingOtpHash: null, pendingOtpCounter: null, handoffStage: 0,
      packet: { pkg, dispatchTs: meta.dt || null, receivedAt: null, checkedTubes: checked },
    };
    state.specimens.unshift(s);
  }
  const ts = new Date().toISOString();
  const matched = (Array.isArray(meta.ids) && meta.ids.length ? meta.ids.map(x => String(x).toUpperCase()) : checked)
    .filter(x => checked.includes(x));
  const metaPayload = {
    qr_verified: true, barcode_verified: true, pkg,
    matched_tubes: matched.length ? matched : checked,
    from: fromFacility, to: toLab,
    ...(missing.length ? { missing_tubes: missing } : {}),
  };
  s.pendingOtpHash = null; s.pendingOtpCounter = null; s.handoffStage = 0;
  s.assignedLab = toLab; s.phc = fromFacility; s.preSealConfirmed = true;
  if (targetMode === 'WITH_COURIER') {
    s.status = 'WITH_COURIER'; s.courier = actor; s.holder = actor;
    s.dispatchedAt = s.dispatchedAt || ts;
    appendEvent(state, {
      specimenId: idUp, type: 'HANDOFF_TO_COURIER', actor, role, ts, meta: metaPayload,
      payload: `2-factor scan handoff verified (QR + BC barcode) · dispatched, now with ${actor} · → ${toLab} · packet ${pkg} · tubes ${metaPayload.matched_tubes.join(',')}`,
    });
  } else {
    s.status = 'RECEIVED'; s.receivedBy = actor; s.holder = actor; s.receivedAt = ts;
    s.packet = { pkg, dispatchTs: meta.dt || null, receivedAt: ts, checkedTubes: checked };
    appendEvent(state, {
      specimenId: idUp, type: 'RECEIVED_AT_LAB', actor, role, ts, meta: metaPayload,
      payload: `Lab receipt verified by 2-factor scan (QR + BC barcode) · received by ${actor} at ${toLab} · packet ${pkg} · tubes ${metaPayload.matched_tubes.join(',')}`,
    });
  }
  return state;
}

/* ---------- 2-party offline OTP handoff ---------- */
export function generateOtp(stateIn, id, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  // Stage determined by current status, and by who may release the specimen.
  if (s.status === 'COLLECTED') requireRole(role, ['collector'], 'Releasing a handoff OTP');
  else if (s.status === 'WITH_COURIER') requireRole(role, ['courier'], 'Releasing the lab handoff OTP');
  else throw new Error(`No handoff can be started from status ${s.status}.`);
  if (!s.preSealConfirmed) throw new Error('Pre-seal volume/cold-pack check not yet confirmed for this (recollected) specimen — the PHC collector must confirm it first.');
  s.handoffStage = s.status === 'COLLECTED' ? 1 : 2;
  const secret = handoffSecretBytes(id, s.handoffStage);
  const counter = totpCounter();
  const otp = hotpCode(secret, counter);
  s.pendingOtpHash = sha256Hex(`${id}:${otp}`);
  s.pendingOtpCounter = counter;
  appendEvent(state, { specimenId: id, type: 'OTP_ISSUED', actor, role,
    payload: `Handoff stage ${s.handoffStage} TOTP issued (counter ${counter}, valid ±1×30s window; hash ${s.pendingOtpHash.slice(0,10)}…)`,
    otpHash: s.pendingOtpHash });
  return { state, otp, counter, expiresAt: new Date((counter + 2) * 30000).toISOString() };
}

// Receiver-side local TOTP verification: recompute ±1 windows from the shared
// route secret. Returns 'ok' | 'expired' (matches ±2..5) | 'wrong'.
export function verifyTotp(specimenId, stage, codeInput, timeMs = Date.now()) {
  const code = String(codeInput || '').trim();
  if (!/^\d{6}$/.test(code)) return 'wrong';
  const secret = handoffSecretBytes(specimenId, stage);
  const now = totpCounter(timeMs);
  for (const d of [-1, 0, 1]) if (hotpCode(secret, now + d) === code) return 'ok';
  for (const d of [-5,-4,-3,-2,2,3,4,5]) if (now + d >= 0 && hotpCode(secret, now + d) === code) return 'expired';
  return 'wrong';
}

export function acceptHandoff(stateIn, id, otpInput, actor, role, packet = null) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  // Cross-device pulls may not carry the sender's transient handoffStage.
  // Infer the stage from the projected status + receiving role.
  let stage = s.handoffStage;
  if (!stage && s.status === 'COLLECTED' && role === 'courier') stage = 1;
  if (!stage && s.status === 'WITH_COURIER' && role === 'labtech') stage = 2;
  if (!stage) throw new Error('No handoff is awaiting acceptance for this specimen.');
  if (stage === 1) requireRole(role, ['courier'], 'Accepting a specimen from the PHC');
  else requireRole(role, ['labtech'], 'Receiving a specimen at the lab');
  const verdict = verifyTotp(id, stage, otpInput);
  if (verdict !== 'ok') {
    appendEvent(state, { specimenId: id, type: verdict === 'expired' ? 'OTP_EXPIRED' : 'OTP_REJECTED', actor, role,
      payload: `${verdict === 'expired' ? 'Expired TOTP' : 'Wrong TOTP'} at handoff stage ${stage} — attempt logged (ghost-transfer blocked)` });
    state.ghostAttempts += 1;
    const e = new Error(verdict === 'expired'
      ? 'That OTP has expired (30-second TOTP window, ±1 window tolerance for clock drift). Ask the sender to issue a fresh code.'
      : 'OTP does not match. Handoff refused and the attempt was written to the ledger.'); e.state = state; throw e;
  }
  s.pendingOtpHash = null; s.pendingOtpCounter = null;
  const pkg = packet && typeof packet === 'object' ? {
    pkg: packet.pkg || null,
    dispatchTs: packet.dispatchTs || null,
    receivedAt: packet.receivedAt || null,
    elapsedHours: Number.isFinite(Number(packet.elapsedHours)) ? Number(packet.elapsedHours) : null,
    checkedTubes: Array.isArray(packet.checkedTubes) ? packet.checkedTubes.map(t => String(t).toUpperCase()) : [],
    missingTubes: Array.isArray(packet.missingTubes) ? packet.missingTubes.map(t => String(t).toUpperCase()) : [],
  } : null;
  const packetNote = pkg && (pkg.pkg || pkg.dispatchTs || pkg.receivedAt)
    ? ` · packet ${pkg.pkg || '(unknown)'}`
      + `${pkg.dispatchTs ? ` · dispatched ${pkg.dispatchTs}` : ''}`
      + `${pkg.receivedAt ? ` · received ${pkg.receivedAt}` : ''}`
      + `${pkg.elapsedHours !== null ? ` · transit ${pkg.elapsedHours.toFixed(1)}h` : ''}`
      + `${pkg.checkedTubes.length ? ` · tubes ${pkg.checkedTubes.join(',')}` : ''}`
      + `${pkg.missingTubes.length ? ` · MISSING ${pkg.missingTubes.join(',')}` : ''}`
    : '';
  const tsNow = new Date().toISOString();
  if (stage === 1) { s.status = 'WITH_COURIER'; s.courier = actor; s.holder = actor; s.handoffStage = 0; s.dispatchedAt = tsNow; s.packet = pkg;
    appendEvent(state, { specimenId: id, type: 'HANDOFF_TO_COURIER', actor, role, payload: `2-party TOTP handoff verified · dispatched, now with ${actor} · → ${s.assignedLab}${packetNote}` }); }
  else { s.status = 'RECEIVED'; s.receivedBy = actor; s.holder = actor; s.handoffStage = 0; s.receivedAt = tsNow; s.packet = pkg;
    appendEvent(state, { specimenId: id, type: 'RECEIVED_AT_LAB', actor, role, payload: `Lab receipt verified (TOTP) · received by ${actor} at ${s.assignedLab}${packetNote}` }); }
  return state;
}

/* ---------- cold chain ---------- */
export function recordTemp(stateIn, id, tempInput, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['collector','courier','labtech'], 'Recording a temperature');
  const temp = Number(tempInput);
  if (!Number.isFinite(temp)) throw new Error('Enter a temperature number.');
  const window = tempWindowFor(s.testType);
  const frozenWindow = window.maxC < 0;
  const bad = temp < window.minC || temp > window.maxC || (!frozenWindow && window.doNotRefrigerate && temp <= 8);
  const ts = new Date().toISOString();
  s.tempReadings.push({ t: ts, temp, by: actor, note: 'transit/lab reading' });
  if (bad) s.excursion = true;
  const range = `${window.minC}–${window.maxC}°C${window.doNotRefrigerate && !frozenWindow ? ' ambient (do not refrigerate)' : frozenWindow ? ' frozen' : ''}`;
  appendEvent(state, { specimenId: id, type: bad ? 'TEMP_EXCURSION' : 'TEMP_OK', actor, role, ts,
    payload: `${temp}°C ${bad ? `— OUTSIDE ${range}! Specimen flagged` : `— within ${range}`}` });
  return state;
}

/* ---------- courier delay / breach reporting (location ≠ proof) ---------- */
export function reportDelay(stateIn, id, { reason, landmark } = {}, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['courier'], 'Reporting a transit delay/breach');
  if (s.status !== 'WITH_COURIER') throw new Error(`Delay can only be reported while in transit (current: ${s.status}).`);
  if (!DELAY_REASONS.includes(reason)) throw new Error('Pick a delay reason.');
  const ts = new Date().toISOString();
  s.delays.push({ t: ts, reason, landmark: landmark || '', by: actor });
  appendEvent(state, { specimenId: id, type: 'DELAY_REPORTED', actor, role, ts,
    payload: `${reason}${landmark ? ` near ${landmark}` : ''} · location noted for context only — custody is proven by TOTP+chain, not GPS` });
  return state;
}

/* ---------- lab QC gate: accept (→ testing) or reject with reason ---------- */
export function qcAccept(stateIn, id, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['labtech'], 'QC-accepting a specimen');
  if (s.status !== 'RECEIVED') throw new Error(`QC requires a received specimen (current: ${s.status}).`);
  s.qc = { result: 'ACCEPT', reason: '', by: actor, at: new Date().toISOString() };
  s.status = 'QC_ACCEPTED';
  const w = tempWindowFor(s.testType);
  const frozen = w.maxC < 0;
  const chainLabel = frozen ? `${w.minC}–${w.maxC}°C frozen chain` : w.doNotRefrigerate ? `${w.minC}–${w.maxC}°C ambient (do not refrigerate)` : `cold chain within ${w.minC}–${w.maxC}°C`;
  appendEvent(state, { specimenId: id, type: 'QC_ACCEPTED', actor, role,
    payload: `Lab QC passed (volume ${s.volumeMl ?? '?'}mL, seal ${s.sealIntact ? 'intact' : 'BROKEN'}, ${s.excursion ? '⚠ excursion on record — authorisation gate will still apply' : chainLabel}) · released to testing` });
  return state;
}
export function qcReject(stateIn, id, reasonInput, actor, role, bmwBagRef = '') {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['labtech'], 'QC-rejecting a specimen');
  const input = reasonInput && typeof reasonInput === 'object' ? reasonInput : { reason: reasonInput, bmwBagRef };
  const resolved = resolveRejectionReason(input.reason || input.code);
  if (!resolved) throw new Error('Pick a QC rejection reason from RJ-01…RJ-10 (legacy reason labels also accepted).');
  if (s.status !== 'RECEIVED' && s.status !== 'QC_ACCEPTED') throw new Error(`QC rejection requires a received specimen (current: ${s.status}).`);
  const bagRaw = input.bmwBagRef ?? bmwBagRef;
  const bag = String(typeof bagRaw === 'object' && bagRaw !== null ? bagRaw.bmwBagRef || '' : bagRaw || '').trim() || null;
  s.qc = { result: 'REJECT', reason: resolved.reason, code: resolved.code, bmwBagRef: bag, by: actor, at: new Date().toISOString() };
  s.status = 'REJECTED'; // terminal: structurally blocks testing/authorisation/patient release
  appendEvent(state, { specimenId: id, type: 'QC_REJECTED', actor, role,
    payload: `REJECTED at lab QC — ${resolved.code ? `${resolved.code}: ` : ''}${resolved.reason}${bag ? ` · BMW disposal ${bag}` : ''}. No report can ever be issued for ${id}; supervising clinician to order recollection.` });
  return state;
}

/* ---------- supervisor exceptions: recollection + reassignment ---------- */
export function confirmPreSeal(stateIn, id, volumeMl, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['collector'], 'Confirming the pre-seal check');
  const minVol = MIN_VOLUME_ML[s.testType];
  const v = Number(volumeMl);
  if (!Number.isFinite(v) || v < minVol) throw new Error(`Recollected volume ${volumeMl}mL is below the ${minVol}mL minimum for ${s.testType} — do not seal/dispatch.`);
  s.volumeMl = v; s.coldPackOk = true; s.preSealConfirmed = true;
  appendEvent(state, { specimenId: id, type: 'PRESEAL_CONFIRMED', actor, role,
    payload: `Pre-seal check confirmed at re-collection: ${v}mL ≥ ${minVol}mL · conditioned cold pack · seal applied` });
  return state;
}

export function orderRecollection(stateIn, id, actor, role) {
  const state = clone(stateIn);
  const old = getSpecimen(state, id);
  requireRole(role, ['supervisor'], 'Ordering a recollection');
  const eligible = old.status === 'REJECTED' || old.status === 'QUARANTINED' || old.excursion;
  if (!eligible) throw new Error(`Recollection can only be ordered for a rejected/quarantined/excursion specimen (current: ${old.status}).`);
  appendEvent(state, { specimenId: id, type: 'RECOLLECTION_ORDERED', actor, role,
    payload: `Supervising clinician ordered recollection after ${old.qc?.result === 'REJECT' ? `QC rejection (${old.qc.reason})` : old.excursion ? 'cold-chain excursion' : old.status}` });
  if (old.status !== 'REJECTED') old.status = 'QUARANTINED';
  const newId = specimenIdFor(state.nextSeq++);
  const ts = new Date().toISOString();
  const fresh = {
    id: newId, patCode: old.patCode, testType: old.testType, phc: old.phc,
    collectedAt: ts, collector: old.collector, status: 'COLLECTED', sealIntact: true,
    holder: old.collector, courier: null, receivedBy: null, assignedLab: old.assignedLab,
    volumeMl: null, coldPackOk: false, preSealConfirmed: false, // PHC must confirm before dispatch
    tempReadings: [], excursion: false, result: null, resultHash: null,
    sensitiveCategory: old.sensitiveCategory || sensitiveCategoryFor(old.testType),
    hivConsent: old.hivConsent === true,
    authorisedBy: null, authorisedAt: null, qc: null,
    dispatchedAt: null, receivedAt: null, delays: [], recollectionOf: id,
    pendingOtpHash: null, pendingOtpCounter: null, handoffStage: 0,
  };
  state.specimens.unshift(fresh);
  appendEvent(state, { specimenId: newId, type: 'COLLECTED', actor, role, ts,
    payload: `RECOLLECTION of ${id} · ${fresh.testType} · ${fresh.phc} · awaiting PHC pre-seal volume/cold-pack confirmation · patient ${fresh.patCode} · → ${fresh.assignedLab}` });
  return { state, specimen: fresh, supersededId: id };
}

export function reassign(stateIn, id, { toLab, toCourier } = {}, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['supervisor', 'auditor'], 'Reassigning a specimen');
  if (['AUTHORISED','REJECTED','QUARANTINED','RESULT_LOCKED'].includes(s.status)) throw new Error(`A ${s.status} specimen cannot be reassigned — recollection is the exception path.`);
  const changes = [];
  if (toLab && LABS.includes(toLab) && toLab !== s.assignedLab) { changes.push(`lab ${s.assignedLab} → ${toLab}`); s.assignedLab = toLab; }
  if (toCourier && toCourier.trim() && toCourier.trim() !== s.courier) { changes.push(`courier → ${toCourier.trim()}`); s.courier = toCourier.trim(); s.holder = toCourier.trim(); }
  if (!changes.length) throw new Error('Nothing changed — pick a different lab or enter a new courier.');
  appendEvent(state, { specimenId: id, type: 'REASSIGNED', actor, role, payload: `Supervising clinician reassigned: ${changes.join(' · ')}` });
  return state;
}

/* ---------- locked result + authorisation ---------- */
export function enterResult(stateIn, id, resultText, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['labtech'], 'Entering a result');
  if (s.status === 'REJECTED') throw new Error(`REJECTED specimens structurally cannot be tested — QC rejection (${s.qc?.reason}) is terminal. Order recollection instead.`);
  if (s.status !== 'QC_ACCEPTED') throw new Error(`Results can only be entered after lab receipt AND QC acceptance (current: ${s.status}).`);
  if (!String(resultText || '').trim()) throw new Error('Result text is required.');
  const prev = state.ledger.length ? state.ledger[state.ledger.length-1].hash : GENESIS;
  s.result = String(resultText).trim();
  s.resultHash = sha256Hex(`${id}|${s.result}|${prev}`);
  s.status = 'RESULT_LOCKED';
  appendEvent(state, { specimenId: id, type: 'RESULT_LOCKED', actor, role,
    payload: `Result locked (edit-proof hash ${s.resultHash.slice(0,10)}…) — awaiting pathologist authorisation` });
  return state;
}

export function authorise(stateIn, id, actor, role) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  try { requireRole(role, ['pathologist'], 'Authorising a report'); }
  catch (e) { state.ghostAttempts += 1; e.state = state; throw e; }
  if (s.status !== 'RESULT_LOCKED') throw new Error(`Only a locked result can be authorised (current: ${s.status}).`);
  if (s.qc?.result === 'REJECT') throw new Error('QC-rejected specimen — authorisation structurally blocked.');
  if (s.excursion) throw new Error('Cold-chain excursion recorded — authorisation blocked. Quarantine for recollection instead.');
  if (!s.sealIntact) throw new Error('Seal broken — authorisation blocked.');
  s.status = 'AUTHORISED'; s.authorisedBy = actor; s.authorisedAt = new Date().toISOString();
  appendEvent(state, { specimenId: id, type: 'REPORT_AUTHORISED', actor, role,
    payload: `Report authorised by ${actor} · result hash ${s.resultHash.slice(0,10)}… now releasable to patient` });
  return state;
}

export function quarantine(stateIn, id, actor, role, reason) {
  const state = clone(stateIn);
  const s = getSpecimen(state, id);
  requireRole(role, ['labtech','auditor','pathologist','supervisor'], 'Quarantining a specimen');
  s.status = 'QUARANTINED';
  appendEvent(state, { specimenId: id, type: 'QUARANTINED', actor, role,
    payload: `Quarantined for recollection — ${reason || 'integrity failure'}` });
  return state;
}

/* ---------- offline sync + verification + reconciliation ---------- */
/** Canonical order is hash-chain order (seq), NEVER device timestamps or network arrival.
 *  Duplicates (same event hash received twice — e.g. courier + PHC both sync it) are dropped. */
export function reconcile(stateIn) {
  const state = clone(stateIn);
  const seen = new Set(); let removed = 0;
  state.ledger = state.ledger.filter(ev => { if (seen.has(ev.hash)) { removed++; return false; } seen.add(ev.hash); return true; });
  state.ledger.forEach((ev, i) => { ev.seq = i + 1; });
  return { state, removed };
}
export function syncNow(stateIn) {
  const { state, removed } = reconcile(stateIn);
  let n = 0;
  for (const ev of state.ledger) if (ev.sync === 'pending') { ev.sync = 'synced'; n++; }
  return { state, synced: n, duplicatesRemoved: removed };
}
/** Auditor demo: a duplicate sync packet (same event, same hash) arriving twice. */
export function simulateDuplicate(stateIn) {
  const state = clone(stateIn);
  const last = state.ledger[state.ledger.length - 1];
  if (last) state.ledger.push({ ...last });
  return state;
}
/** Device clocks on shared phones drift: list entries whose timestamp goes backwards in chain order. */
export function clockSkewReport(ledger) {
  const out = [];
  for (let i = 1; i < ledger.length; i++)
    if (ledger[i].ts < ledger[i-1].ts) out.push({ seq: ledger[i].seq, specimenId: ledger[i].specimenId, type: ledger[i].type, ts: ledger[i].ts, prevTs: ledger[i-1].ts });
  return out;
}
const hoursBetween = (a, b) => (new Date(b) - new Date(a)) / 3600e3;
export function isStuck(s, now = Date.now()) {
  const t = new Date(now).toISOString();
  if (s.status === 'WITH_COURIER' && hoursBetween(s.dispatchedAt || s.collectedAt, t) > STUCK_COURIER_HOURS) return `dispatched ${Math.round(hoursBetween(s.dispatchedAt || s.collectedAt, t))}h ago, never acknowledged by lab`;
  if (s.status === 'COLLECTED' && !s.recollectionOf && hoursBetween(s.collectedAt, t) > STUCK_PICKUP_HOURS) return `collected ${Math.round(hoursBetween(s.collectedAt, t))}h ago, never picked up`;
  return null;
}
export function exceptionList(state, now = Date.now()) {
  return state.specimens.filter(s => s.excursion || s.status === 'REJECTED' || s.status === 'QUARANTINED' || s.delays?.length || isStuck(s, now));
}
/** District Admin metrics — derived only from ledger/specimen facts, no manual registers. */
export function metrics(state, now = Date.now()) {
  const specs = state.specimens;
  const received = specs.filter(s => s.receivedAt);
  const transit = received.map(s => hoursBetween(s.collectedAt, s.receivedAt)).filter(Number.isFinite);
  const withinSla = transit.filter(h => h <= SLA_HOURS).length;
  const byReason = {}, byPhc = {};
  for (const s of specs) {
    if (s.qc?.result === 'REJECT') byReason[s.qc.reason] = (byReason[s.qc.reason] || 0) + 1;
    byPhc[s.phc] = byPhc[s.phc] || { total: 0, rejected: 0, excursion: 0 };
    byPhc[s.phc].total++;
    if (s.qc?.result === 'REJECT') byPhc[s.phc].rejected++;
    if (s.excursion) byPhc[s.phc].excursion++;
  }
  return {
    total: specs.length,
    received: received.length,
    avgTransitH: transit.length ? transit.reduce((a,b)=>a+b,0)/transit.length : null,
    slaPct: received.length ? Math.round(100 * withinSla / received.length) : null,
    rejectionRate: specs.length ? Math.round(100 * specs.filter(s=>s.qc?.result==='REJECT').length / specs.length) : 0,
    excursionRate: specs.length ? Math.round(100 * specs.filter(s=>s.excursion).length / specs.length) : 0,
    stuck: specs.map(s => ({ specimen: s, why: isStuck(s, now) })).filter(x => x.why),
    byReason, byPhc,
    clockSkew: clockSkewReport(state.ledger),
  };
}
/** Structural report-release gate — the single predicate patientLookup depends on. */
export const canReleaseReport = s => !!s && s.status === 'AUTHORISED' && s.qc?.result !== 'REJECT' && !!s.resultHash;

export function verifyChain(ledger) {
  let prev = GENESIS;
  for (const ev of ledger) {
    if (ev.prevHash !== prev) return { ok: false, atSeq: ev.seq, reason: `prevHash mismatch at seq ${ev.seq}` };
    if (hashEvent(ev) !== ev.hash) return { ok: false, atSeq: ev.seq, reason: `hash mismatch at seq ${ev.seq} (${ev.type}) — record was altered after writing` };
    prev = ev.hash;
  }
  return { ok: true, count: ledger.length };
}

/** Auditor demo tool: alter a past event WITHOUT re-hashing, to prove tamper evidence. */
export function simulateTamper(stateIn) {
  const state = clone(stateIn);
  const ev = [...state.ledger].reverse().find(e => e.type === 'RESULT_LOCKED') || state.ledger[state.ledger.length - 1];
  if (!ev) return state;
  ev.payload = ev.payload.replace(/…$/, '') + ' · [EDITED AFTER THE FACT]';
  return state;
}

/* ---------- seed (built through the same transitions, offline) ---------- */
export function seedState() {
  let st = { ...emptyState(), nextSeq: 408, online: true };
  const at = (hAgo) => new Date(Date.now() - hAgo * 3600e3).toISOString();
  const mk = (input, hoursAgo, tempAtPacking) => {
    const r = createSpecimen(st, { ...input, packTemp: String(tempAtPacking), sealIntact: true, coldPackOk: true, volumeMl: MIN_VOLUME_ML[input.testType] + 1 },
      ROLES.collector.actor, 'collector');
    st = r.state;
    // back-date the COLLECTED event for a realistic timeline
    const ev = st.ledger.find(e => e.type === 'COLLECTED' && e.specimenId === r.specimen.id);
    ev.ts = at(hoursAgo); ev.hash = hashEvent(ev);
    const sp = st.specimens.find(x => x.id === r.specimen.id);
    sp.collectedAt = at(hoursAgo); sp.tempReadings[0].t = at(hoursAgo);
    return r.specimen.id;
  };
  // BC-00408 — fully authorised (the hero specimen story)
  const a = mk({ patCode:'PAT-2214', testType:'Complete Blood Count', phc:'Rampur PHC' }, 30, 4.1);
  let o = generateOtp(st, a, ROLES.collector.actor, 'collector'); st = o.state;
  st = acceptHandoff(st, a, o.otp, ROLES.courier.actor, 'courier');
  st = recordTemp(st, a, 4.2, ROLES.courier.actor, 'courier');
  o = generateOtp(st, a, ROLES.courier.actor, 'courier'); st = o.state;
  st = acceptHandoff(st, a, o.otp, ROLES.labtech.actor, 'labtech');
  st = qcAccept(st, a, ROLES.labtech.actor, 'labtech');
  st = enterResult(st, a, 'Hb 11.8 g/dL · WBC 6,400/µL · Platelets 2,10,000/µL — within reference range', ROLES.labtech.actor, 'labtech');
  st = authorise(st, a, ROLES.pathologist.actor, 'pathologist');
  { const sp = st.specimens.find(x => x.id === a); sp.dispatchedAt = at(28); sp.receivedAt = at(26); } // ~4h transit, inside 24h SLA
  // BC-00409 — dispatched 7h ago, never acknowledged by lab → STUCK (Failure 2 made visible)
  const b = mk({ patCode:'PAT-1987', testType:'Malaria Smear + RDT', phc:'Kusumpur PHC' }, 8, 5.0);
  o = generateOtp(st, b, ROLES.collector.actor, 'collector'); st = o.state;
  st = acceptHandoff(st, b, o.otp, ROLES.courier.actor, 'courier');
  st = recordTemp(st, b, 6.1, ROLES.courier.actor, 'courier');
  { const sp = st.specimens.find(x => x.id === b); sp.dispatchedAt = at(7); }
  // BC-00410 — collected, awaiting courier pickup
  mk({ patCode:'PAT-2301', testType:'Sputum AFB', phc:'Dharampur CHC' }, 2, 3.8);
  // BC-00411 — temperature excursion in transit (must never be authorised)
  const d = mk({ patCode:'PAT-1755', testType:'Serum Biochemistry', phc:'Belkheda PHC' }, 9, 4.4);
  o = generateOtp(st, d, ROLES.collector.actor, 'collector'); st = o.state;
  st = acceptHandoff(st, d, o.otp, ROLES.courier.actor, 'courier');
  st = recordTemp(st, d, 11.3, ROLES.courier.actor, 'courier'); // box left in sun
  // Seed fixtures are historical demo data, not pending device work.
  st.ledger = st.ledger.map(ev => ({ ...ev, sync: 'synced' }));
  return st;
}

export function patientLookup(state, id, patCode) {
  const s = state.specimens.find(x => x.id.toUpperCase() === String(id||'').trim().toUpperCase());
  if (!s) return { found: false, reason: 'No specimen with that barcode exists in the ledger.' };
  if (s.patCode.toUpperCase() !== String(patCode||'').trim().toUpperCase())
    return { found: false, reason: 'Patient code does not match this barcode.' };
  if (s.status === 'REJECTED')
    return { found: true, authorised: false, specimen: s, reason: `REJECTED at lab QC (${s.qc?.reason || 'reason recorded'}) — no report exists or ever will for this barcode. A fresh recollection tube (linked in the chain) is required; treat any "completed/tested" claim for ${s.id} as false.` };
  if (!canReleaseReport(s))
    return { found: true, authorised: false, specimen: s, reason: `Status is ${s.status} — no authorised report exists yet. Anything else claiming to be this report is not verifiable.` };
  return { found: true, authorised: true, specimen: s };
}
