-- Stage 1: reference facilities, test catalog and rejection taxonomy.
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

CREATE INDEX IF NOT EXISTS idx_test_catalog_name ON test_catalog (test_name);
CREATE INDEX IF NOT EXISTS idx_facilities_type ON facilities (facility_type);
