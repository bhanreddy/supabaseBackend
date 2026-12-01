BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.fluency_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  version text NOT NULL CHECK (version = 'parent-microphone-1'),
  granted_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE INDEX fluency_consent_owner ON public.fluency_consents(school_id,owner_id,student_id,granted_at DESC);
CREATE TABLE public.fluency_sessions (
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  client_session_id uuid NOT NULL, payload_hash char(64) NOT NULL,
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object' AND octet_length(result::text)<=65536),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '90 days', deleted_at timestamptz,
  PRIMARY KEY(school_id,owner_id,student_id,client_session_id)
);
CREATE INDEX fluency_session_history ON public.fluency_sessions(school_id,owner_id,student_id,created_at DESC,client_session_id DESC) WHERE deleted_at IS NULL;
CREATE INDEX fluency_session_expiry ON public.fluency_sessions(expires_at);
CREATE TABLE public.fluency_custom_texts (
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  id uuid NOT NULL, text_content text CHECK(octet_length(text_content)<=480000),
  updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  PRIMARY KEY(school_id,owner_id,student_id,id)
);
CREATE INDEX fluency_text_history ON public.fluency_custom_texts(school_id,owner_id,student_id,updated_at DESC,id DESC) WHERE deleted_at IS NULL;
-- Backends bypassing RLS still cannot attach a row to a different school's owner/child.
CREATE FUNCTION public.fluency_check_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.students WHERE id=NEW.student_id AND school_id=NEW.school_id)
 OR NOT EXISTS(SELECT 1 FROM public.users WHERE id=NEW.owner_id AND school_id=NEW.school_id)
 THEN RAISE EXCEPTION 'Invalid fluency scope' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['fluency_consents','fluency_sessions','fluency_custom_texts'] LOOP
  EXECUTE format('CREATE TRIGGER fluency_scope BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fluency_check_scope()',t);
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,anon,authenticated',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.%I TO service_role',t);
  EXECUTE format('CREATE POLICY fluency_backend_only ON public.%I TO service_role USING(true) WITH CHECK(true)',t);
 END LOOP;
END $$;
COMMIT;
