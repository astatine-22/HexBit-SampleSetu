-- sample_setu custody ledger — append-only, hash-chained (Stage 7)
-- Apply: psql "$DATABASE_URL" -f server/schema.sql   (idempotent)

CREATE TABLE IF NOT EXISTS custody_events (
  event_hash        TEXT PRIMARY KEY,
  prev_hash         TEXT NOT NULL,
  specimen_id       TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  event_type        TEXT NOT NULL,
  actor_id          TEXT NOT NULL,
  role              TEXT NOT NULL,
  device_ts         TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload_json      JSONB NOT NULL,
  signature         TEXT NOT NULL,
  clock_skew_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (specimen_id, seq)
);

-- Immutability: no UPDATE/DELETE ever on the ledger (append-only evidence).
CREATE OR REPLACE FUNCTION prevent_custody_event_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'custody_events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS prevent_custody_event_mutation ON custody_events;
CREATE TRIGGER prevent_custody_event_mutation
  BEFORE UPDATE OR DELETE ON custody_events
  FOR EACH ROW EXECUTE FUNCTION prevent_custody_event_mutation();

-- Projection derived ONLY inside the sync transaction from custody_events.
-- Clients never write this table directly (no API route mutates it besides sync).
CREATE TABLE IF NOT EXISTS specimens (
  specimen_id   TEXT PRIMARY KEY,
  status        TEXT NOT NULL,
  assigned_lab  TEXT,
  recollection_of TEXT,
  last_event_hash TEXT,
  last_seq      INTEGER,
  updated_at    TIMESTAMPTZ
);

-- Stage 8: facility-scoped users + per-device provisioning keys
CREATE TABLE IF NOT EXISTS users (
  user_id        TEXT PRIMARY KEY,
  name           TEXT,
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('PHC_STAFF','COURIER','LAB_TECH','PATHOLOGIST','SUPERVISOR_MO','DISTRICT_ADMIN')),
  facility_id    TEXT,
  district_id    TEXT NOT NULL,
  facility_code  TEXT,
  totp_2fa_secret TEXT,
  active         BOOLEAN DEFAULT TRUE,
  actor_token    TEXT,
  hpr_id         TEXT,
  languages_known TEXT,
  device_channel TEXT,
  allowed_signature_type TEXT
);

CREATE TABLE IF NOT EXISTS device_keys (
  device_id      TEXT PRIMARY KEY,
  user_id        TEXT REFERENCES users(user_id),
  facility_id    TEXT,
  secret_hex     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
  provisioned_at TIMESTAMPTZ DEFAULT NOW(),
  revoked_at     TIMESTAMPTZ
);

-- Stage 10: phones (SMS/USSD), SLA dispatch tracking, alerts + notification outbox
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
-- Stage 3: SMS-only field couriers (no password / invite; POST /api/sms/inbound only).
ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_only BOOLEAN NOT NULL DEFAULT FALSE;
-- Stage 3: actor registry details (ACT-* seed rows + Profile surface).
ALTER TABLE users ADD COLUMN IF NOT EXISTS actor_token TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS hpr_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS languages_known TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS device_channel TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_signature_type TEXT;
CREATE INDEX IF NOT EXISTS idx_users_phone_active ON users (phone) WHERE active = TRUE;
ALTER TABLE specimens ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS exception_alerts (
  alert_id    SERIAL PRIMARY KEY,
  specimen_id TEXT NOT NULL,
  alert_type  TEXT NOT NULL CHECK (alert_type IN ('SLA_WARNING','SLA_BREACH','COLD_CHAIN_EXCURSION','QC_REJECTED')),
  severity    TEXT NOT NULL,
  message     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (specimen_id, alert_type)
);

CREATE TABLE IF NOT EXISTS notification_outbox (
  notif_id        SERIAL PRIMARY KEY,
  alert_id        INTEGER REFERENCES exception_alerts(alert_id),
  recipient_role  TEXT NOT NULL,
  recipient_target TEXT NOT NULL,
  channel         TEXT NOT NULL CHECK (channel IN ('SMS','WHATSAPP','IN_APP')),
  template        TEXT NOT NULL,
  body            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENT','FAILED')),
  provider_ref    TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  sent_at         TIMESTAMPTZ
);

-- Stage 11: DPDP encrypted PII (separated from custody ledger — pseudonymised PAT codes only there)
CREATE TABLE IF NOT EXISTS patient_pii (
  patient_code       TEXT PRIMARY KEY,
  facility_id        TEXT NOT NULL,
  encrypted_pii      TEXT NOT NULL,
  consent_recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at         TIMESTAMPTZ DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_patient_pii_facility_updated ON patient_pii (facility_id, updated_at DESC);

-- Stage 11: FHIR R4 / LIMS export audit log
CREATE TABLE IF NOT EXISTS lims_exports (
  export_id    SERIAL PRIMARY KEY,
  specimen_id  TEXT NOT NULL,
  format       TEXT NOT NULL DEFAULT 'FHIR_R4',
  payload_json JSONB NOT NULL,
  status       TEXT NOT NULL,
  target_url   TEXT,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- Stage 13: exponential backoff + DEAD_LETTER for outbox and LIMS export queues
ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_status_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_status_check
  CHECK (status IN ('QUEUED','SENT','FAILED','DEAD_LETTER'));

ALTER TABLE lims_exports ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lims_exports ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE lims_exports ADD COLUMN IF NOT EXISTS last_error TEXT;

-- Stage 3 (auth): expiring single-use staff invites (hash-only storage).
CREATE TABLE IF NOT EXISTS staff_invites (
  code_hash   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL,
  email       TEXT,
  role        TEXT NOT NULL CHECK (role IN ('PHC_STAFF','COURIER','LAB_TECH','PATHOLOGIST','SUPERVISOR_MO','DISTRICT_ADMIN')),
  facility_id TEXT NOT NULL,
  district_id TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_staff_invites_expires ON staff_invites (expires_at);

-- Stage 16 (onboarding): public PHC/LAB facility registration awaiting approval.
CREATE TABLE IF NOT EXISTS facility_requests (
  request_id     TEXT PRIMARY KEY,
  facility_type  TEXT NOT NULL CHECK (facility_type IN ('PHC','LAB')),
  facility_name  TEXT NOT NULL,
  district_block TEXT NOT NULL,
  facility_code  TEXT NOT NULL,
  head_name      TEXT NOT NULL,
  phone          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED')),
  reviewed_by    TEXT,
  reviewed_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_facility_requests_status_created ON facility_requests (status, created_at DESC);

-- Stage 1 (catalog): facilities, test rules and rejection taxonomy.
CREATE TABLE IF NOT EXISTS facilities (
  facility_id          TEXT PRIMARY KEY,
  facility_code        TEXT UNIQUE NOT NULL,
  facility_name        TEXT NOT NULL,
  facility_type        TEXT NOT NULL,
  block_district       TEXT,
  state                TEXT,
  registration_regime  TEXT,
  registration_status  TEXT,
  last_verified_date   TEXT,
  hfr_id               TEXT,
  bmw_cbwtf_tieup      TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS test_catalog (
  test_id             TEXT PRIMARY KEY,
  test_name           TEXT NOT NULL,
  discipline          TEXT,
  specimen_type       TEXT,
  temp_min_c          NUMERIC,
  temp_max_c          NUMERIC,
  max_hours_cold_box  NUMERIC,
  max_hours_room_temp NUMERIC,
  min_volume_ml       NUMERIC,
  recommended_volume_ml NUMERIC,
  sensitive_category  TEXT,
  notifiable_flag     BOOLEAN NOT NULL DEFAULT FALSE,
  rule_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  catalog_version     TEXT NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS rejection_reasons (
  code                    TEXT PRIMARY KEY,
  reason                  TEXT NOT NULL,
  applies_to              TEXT,
  system_flag_behaviour   TEXT,
  required_decision_maker TEXT,
  required_follow_up      TEXT
);
