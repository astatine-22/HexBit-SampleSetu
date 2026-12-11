// DPDP Act privacy layer: AES-256-GCM encrypted PII, separated from the
// pseudonymised custody ledger. Key from PII_ENCRYPTION_KEY (64 hex chars);
// demo default derives a deterministic 32-byte key (production: KMS/HSM secret).
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

const KEY_HEX = process.env.PII_ENCRYPTION_KEY ||
  createHash('sha256').update('sample_setu-dev-pii-key-change-in-production').digest('hex');
const KEY = /^[0-9a-fA-F]{64}$/.test(KEY_HEX) ? Buffer.from(KEY_HEX, 'hex') : createHash('sha256').update(KEY_HEX).digest('hex') && Buffer.from(createHash('sha256').update(KEY_HEX).digest('hex'), 'hex');

export function encryptPII(obj) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

export function decryptPII(stored) {
  const [ivHex, tagHex, ctHex] = String(stored).split(':');
  if (!ivHex || !tagHex || !ctHex) throw new Error('malformed encrypted_pii');
  const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

export async function storePatientPII(pool, { patient_code, facility_id, pii }) {
  const encrypted_pii = encryptPII(pii);
  const row = (await pool.query(
    `INSERT INTO patient_pii (patient_code, facility_id, encrypted_pii)
     VALUES ($1,$2,$3)
     ON CONFLICT (patient_code) DO UPDATE
       SET facility_id=EXCLUDED.facility_id,
           encrypted_pii=EXCLUDED.encrypted_pii,
           consent_recorded_at=NOW(),
           updated_at=NOW()
     RETURNING updated_at, created_at`,
    [patient_code, facility_id, encrypted_pii])).rows[0];
  return {
    patient_code, facility_id,
    updated_at: row?.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
    created_at: row?.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

export async function getPatientPII(pool, patientCode) {
  const row = (await pool.query('SELECT * FROM patient_pii WHERE patient_code=$1', [patientCode])).rows[0];
  if (!row) return null;
  return {
    patient_code: row.patient_code, facility_id: row.facility_id,
    consent_recorded_at: row.consent_recorded_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    pii: decryptPII(row.encrypted_pii),
  };
}

/** Facility-scoped delta feed. Rows are decrypted only after the caller has
 *  passed the API's role + facility checks. ORDER BY updated_at ASC so a
 *  client can persist nextSince and resume exactly where it stopped. */
export async function listPatientPII(pool, { facility_id = null, since = null, limit = 200 } = {}) {
  const bounded = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 200));
  const where = [];
  const params = [];
  if (facility_id) { params.push(facility_id); where.push(`facility_id=$${params.length}`); }
  if (since) { params.push(since); where.push(`updated_at > $${params.length}`); }
  params.push(bounded);
  const sql = `SELECT * FROM patient_pii
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY updated_at ASC, patient_code ASC
    LIMIT $${params.length}`;
  const rows = (await pool.query(sql, params)).rows;
  const patients = rows.map(row => ({
    patient_code: row.patient_code,
    facility_id: row.facility_id,
    consent_recorded_at: row.consent_recorded_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    pii: decryptPII(row.encrypted_pii),
  }));
  const last = patients[patients.length - 1];
  return {
    patients,
    nextSince: last ? new Date(last.updated_at).toISOString() : (since || null),
    limit: bounded,
  };
}
