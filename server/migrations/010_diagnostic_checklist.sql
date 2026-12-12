-- 010: Diagnostic To-Do Checklist (clinical task state, NOT custody evidence).
-- Kept strictly outside custody_events so the hash-chained ledger stays
-- append-only custody proof; checklist rows are mutable clinical task state,
-- each change attributed to a user with a timestamp (audit-friendly).
CREATE TABLE IF NOT EXISTS diagnostic_todo_items (
  id            BIGSERIAL PRIMARY KEY,
  specimen_id   TEXT NOT NULL,
  item_id       TEXT NOT NULL,          -- stable generator id or custom-N
  kind          TEXT NOT NULL DEFAULT 'manual',  -- manual | custom (auto items are workflow-derived, not stored)
  label         TEXT NOT NULL DEFAULT '',         -- custom task text
  done          BOOLEAN NOT NULL DEFAULT FALSE,
  done_by       TEXT NOT NULL DEFAULT '',          -- actor email/user id
  done_role     TEXT NOT NULL DEFAULT '',         -- LAB_TECH | PATHOLOGIST | SUPERVISOR_MO
  done_at       TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (specimen_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_todo_specimen ON diagnostic_todo_items (specimen_id);

-- Only clinical roles may write checklist rows (RBAC enforced in the route as
-- well; this is defense-in-depth via a CHECK on the recorded role).
ALTER TABLE diagnostic_todo_items
  ADD CONSTRAINT chk_diagnostic_todo_role CHECK (done_role IN ('LAB_TECH','PATHOLOGIST','SUPERVISOR_MO'));
