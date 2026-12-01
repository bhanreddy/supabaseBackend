CREATE TABLE IF NOT EXISTS leave_submission_outbox (
  leave_id UUID PRIMARY KEY REFERENCES leave_applications(id) ON DELETE CASCADE,
  school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_attempt_slot TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered_token_hashes TEXT[] NOT NULL DEFAULT '{}',
  failed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_leave_submission_outbox_pending
  ON leave_submission_outbox (school_id, queued_at, leave_id) WHERE failed_at IS NULL;

ALTER TABLE leave_submission_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON leave_submission_outbox FROM PUBLIC, anon, authenticated;
