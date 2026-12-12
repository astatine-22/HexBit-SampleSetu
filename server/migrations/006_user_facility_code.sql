-- Stage 17: persistent facility code on staff accounts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS facility_code TEXT;
