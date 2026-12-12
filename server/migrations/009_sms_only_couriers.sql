-- Stage 3: SMS-only field couriers (2G feature phones).
-- These accounts are provisioned by a District Admin / Supervisor with a
-- mobile number only. They have no usable password or invite code and are
-- consumed exclusively through POST /api/sms/inbound (HANDOFF / DELAY).
ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_only BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_users_phone_active ON users (phone) WHERE active = TRUE;
