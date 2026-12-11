-- Stage 15: encrypted patient intake + facility-scoped delta sync.
-- PII stays in patient_pii (AES-256-GCM ciphertext); the custody ledger keeps
-- only pseudonymised PAT codes. Mobile numbers are deliberately NOT UNIQUE:
-- family members and ASHA workers routinely share one phone.
ALTER TABLE patient_pii ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_patient_pii_facility_updated
  ON patient_pii (facility_id, updated_at DESC);
