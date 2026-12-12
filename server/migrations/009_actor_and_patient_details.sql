-- Stage 3: actor registry details surfaced on auth.user and Profile.
-- The 23 reference actors (ACT-*) are seeded into `users` by server/seed.js.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS actor_token TEXT,
  ADD COLUMN IF NOT EXISTS hpr_id TEXT,
  ADD COLUMN IF NOT EXISTS languages_known TEXT,
  ADD COLUMN IF NOT EXISTS sms_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS device_channel TEXT,
  ADD COLUMN IF NOT EXISTS allowed_signature_type TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_actor_token
  ON users (actor_token) WHERE actor_token IS NOT NULL;
