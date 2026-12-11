-- Stage 3 (auth): expiring single-use staff invites.
-- Invite plaintext is shown once to the admin; only its SHA-256 hash lives here.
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
