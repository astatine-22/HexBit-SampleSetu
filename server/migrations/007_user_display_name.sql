-- Stage 18: human-readable staff display name (never show synthetic emails as the headline).
ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
