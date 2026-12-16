CREATE TABLE IF NOT EXISTS whatsapp_school_settings (
    school_id integer PRIMARY KEY REFERENCES schools(id),
    enabled boolean NOT NULL DEFAULT false,
    monthly_budget bigint NOT NULL DEFAULT 0 CHECK (monthly_budget >= 0),
    low_balance_threshold bigint NOT NULL DEFAULT 0 CHECK (low_balance_threshold >= 0),
    updated_by uuid,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS whatsapp_credit_topups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id integer NOT NULL REFERENCES schools(id),
    payment_reference text NOT NULL UNIQUE,
    credits bigint NOT NULL CHECK (credits > 0),
    operator_reference text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_credit_topups_school_time
    ON whatsapp_credit_topups(school_id, created_at DESC);

CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id integer NOT NULL REFERENCES schools(id),
    event_type text NOT NULL CHECK (event_type IN ('ATTENDANCE_ABSENT', 'DIARY_UPDATED')),
    event_key text NOT NULL,
    user_id uuid NOT NULL,
    student_id uuid NOT NULL,
    consent_id text NOT NULL,
    language text NOT NULL CHECK (language IN ('en', 'te')),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued', 'dispatching', 'submitted', 'needs_review', 'delivered', 'read', 'failed',
        'cancelled', 'skipped_budget', 'expired'
    )),
    phone_number_id text,
    account_id text,
    provider_message_id text,
    template_name text,
    tariff_version text,
    rate_snapshot jsonb,
    reserved_credits bigint NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0),
    charged_credits bigint NOT NULL DEFAULT 0 CHECK (charged_credits >= 0),
    provider_billing jsonb,
    reserved_at timestamptz,
    detail text,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (school_id, event_key, user_id),
    UNIQUE (phone_number_id, provider_message_id)
);
CREATE INDEX IF NOT EXISTS whatsapp_messages_school_time
    ON whatsapp_messages(school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_messages_pending
    ON whatsapp_messages(created_at) WHERE status = 'queued';

ALTER TABLE whatsapp_school_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_credit_topups ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_school_settings, whatsapp_credit_topups, whatsapp_messages FROM PUBLIC;
