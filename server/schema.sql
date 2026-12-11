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
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('PHC_STAFF','COURIER','LAB_TECH','PATHOLOGIST','SUPERVISOR_MO','DISTRICT_ADMIN')),
  facility_id    TEXT,
  district_id    TEXT NOT NULL,
  totp_2fa_secret TEXT,
  active         BOOLEAN DEFAULT TRUE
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
