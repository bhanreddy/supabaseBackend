ALTER TABLE public.support_message_notification_outbox
    ADD COLUMN IF NOT EXISTS leased_until TIMESTAMPTZ;
