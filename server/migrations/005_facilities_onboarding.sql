-- Stage 16: public facility onboarding queue.
-- Password hashes wait here until a District Admin approves the request; only
-- then is an active users row created. Facility type is restricted to PHC/LAB
-- so public onboarding can never self-create PATHOLOGIST / DISTRICT_ADMIN.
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

CREATE INDEX IF NOT EXISTS idx_facility_requests_status_created
  ON facility_requests (status, created_at DESC);
