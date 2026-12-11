-- Stage 14: operational indexes for projection sweeps and retry queues.
CREATE INDEX IF NOT EXISTS idx_specimens_status_dispatched ON specimens (status, dispatched_at);
CREATE INDEX IF NOT EXISTS idx_custody_events_specimen_seq ON custody_events (specimen_id, seq);

-- Retry-queue indexes only when the backoff columns exist (Stage 13 migrations
-- may not have run yet on a very old database).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name='notification_outbox' AND column_name='next_retry_at') THEN
    CREATE INDEX IF NOT EXISTS idx_notification_outbox_status_retry
      ON notification_outbox (status, next_retry_at);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name='lims_exports' AND column_name='next_retry_at') THEN
    CREATE INDEX IF NOT EXISTS idx_lims_exports_status_retry
      ON lims_exports (status, next_retry_at);
  END IF;
END $$;
