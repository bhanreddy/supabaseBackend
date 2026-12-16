CREATE TABLE IF NOT EXISTS public.privacy_guardian_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL,
  parent_id uuid NOT NULL,
  relationship_id uuid NOT NULL,
  phone_contact_id uuid,
  phone_contact_version timestamptz,
  phone_digest text,
  verification_reference text NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((phone_contact_id IS NULL AND phone_contact_version IS NULL AND phone_digest IS NULL)
    OR (phone_contact_id IS NOT NULL AND phone_contact_version IS NOT NULL AND phone_digest IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS privacy_guardian_verifications_latest
  ON public.privacy_guardian_verifications (school_id, student_id, parent_id, event_sequence DESC);

CREATE TABLE IF NOT EXISTS public.privacy_consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL,
  parent_id uuid NOT NULL,
  verification_id uuid REFERENCES public.privacy_guardian_verifications(id),
  purpose text NOT NULL CHECK (purpose IN ('CHILD_PROCESSING', 'WHATSAPP')),
  action text NOT NULL CHECK (action IN ('GRANT', 'WITHDRAW')),
  notice_version text NOT NULL,
  notice_text text NOT NULL,
  language text NOT NULL CHECK (language IN ('en', 'te')),
  source text NOT NULL CHECK (source IN ('SELF_SERVICE', 'SCHOOL_ASSISTED')),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (action = 'WITHDRAW' OR verification_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS privacy_consent_events_latest
  ON public.privacy_consent_events (school_id, student_id, parent_id, purpose, event_sequence DESC);

CREATE TABLE IF NOT EXISTS public.privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  requester_id uuid NOT NULL,
  student_id uuid,
  kind text NOT NULL CHECK (kind IN ('ACCESS', 'CORRECTION', 'ERASURE', 'GRIEVANCE')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_REVIEW', 'COMPLETED', 'DECLINED')),
  verification_reference text,
  resolution text,
  owner_id uuid,
  due_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_requests_school_queue ON public.privacy_requests (school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS privacy_requests_requester_queue ON public.privacy_requests (school_id, requester_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.privacy_request_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  request_id uuid NOT NULL REFERENCES public.privacy_requests(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_request_events_history
  ON public.privacy_request_events (school_id, request_id, created_at);

CREATE TABLE IF NOT EXISTS public.privacy_school_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  requester_id uuid NOT NULL,
  authorization_reference text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  last_downloaded_at timestamptz
);
CREATE INDEX IF NOT EXISTS privacy_school_exports_audit
  ON public.privacy_school_exports (school_id, requester_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.privacy_retention_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  category text NOT NULL,
  review_reference text NOT NULL,
  retention_trigger text NOT NULL,
  retention_period text NOT NULL,
  justification text NOT NULL,
  approved_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_retention_rules_latest
  ON public.privacy_retention_rules (school_id, category, event_sequence DESC);

CREATE TABLE IF NOT EXISTS public.privacy_erasure_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  request_id uuid NOT NULL REFERENCES public.privacy_requests(id) ON DELETE CASCADE,
  student_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('ELIGIBLE', 'HOLD', 'RETAIN')),
  retention_rule_ids uuid[] NOT NULL DEFAULT '{}',
  database_purge_approved boolean NOT NULL DEFAULT false,
  finance_purge_approved boolean NOT NULL DEFAULT false,
  review_reference text NOT NULL,
  actor_id uuid NOT NULL,
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT database_purge_approved OR outcome = 'ELIGIBLE'),
  CHECK (NOT finance_purge_approved OR database_purge_approved)
);
CREATE INDEX IF NOT EXISTS privacy_erasure_reviews_latest
  ON public.privacy_erasure_reviews (school_id, request_id, event_sequence DESC);

CREATE TABLE IF NOT EXISTS public.privacy_processors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  processor_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('ACTIVE', 'RETIRED')),
  legal_entity text NOT NULL,
  role text NOT NULL CHECK (role IN ('PROCESSOR', 'SUBPROCESSOR', 'INDEPENDENT_FIDUCIARY')),
  service text NOT NULL,
  data_categories text NOT NULL,
  processing_location text NOT NULL,
  retention text NOT NULL,
  change_contact text NOT NULL,
  disclosure_date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Kolkata')::date),
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid NOT NULL
);
CREATE INDEX IF NOT EXISTS privacy_processors_disclosure
  ON public.privacy_processors (school_id, processor_key, event_sequence DESC);

CREATE TABLE IF NOT EXISTS public.privacy_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  awareness_at timestamptz NOT NULL,
  reference text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_incidents_awareness
  ON public.privacy_incidents (school_id, awareness_at DESC);

-- Privacy and workflow evidence must only be read through the authorized API.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'privacy_guardian_verifications', 'privacy_consent_events', 'privacy_requests',
    'privacy_request_events', 'privacy_school_exports', 'privacy_retention_rules',
    'privacy_erasure_reviews', 'privacy_processors', 'privacy_incidents'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', table_name);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO service_role', table_name);
  END LOOP;
END $$;
GRANT UPDATE ON TABLE public.privacy_requests, public.privacy_school_exports TO service_role;
