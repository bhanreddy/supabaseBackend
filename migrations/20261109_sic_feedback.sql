BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.sic_conversations
  ADD COLUMN last_message_id uuid,
  ADD COLUMN feedback text CHECK (feedback IN ('helpful', 'unhelpful')),
  ADD COLUMN feedback_at timestamptz;

COMMIT;
