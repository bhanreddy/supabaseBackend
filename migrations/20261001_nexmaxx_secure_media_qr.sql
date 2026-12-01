BEGIN;
-- Media identity is the existing canonical curriculum resource, never a second catalogue.
CREATE TABLE public.media_resources (
  resource_id uuid PRIMARY KEY REFERENCES public.curriculum_resources(id) ON DELETE RESTRICT,
  internal_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','PAUSED','ARCHIVED')),
  duration_seconds integer CHECK(duration_seconds>0),
  tags text[] NOT NULL DEFAULT '{}',
  created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.media_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES public.media_resources(resource_id),
  version integer NOT NULL CHECK(version>0),
  provider text NOT NULL CHECK(provider IN ('youtube','nexsyrus_cdn','external_secure','hls')),
  playback_mode text NOT NULL CHECK(playback_mode IN ('youtube','mp4','hls')),
  source_identity char(64) NOT NULL,
  duration_seconds integer CHECK(duration_seconds>0),
  encrypted_source_reference text NOT NULL,
  reason text NOT NULL,
  created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(resource_id,version), UNIQUE(resource_id,id)
);
-- Search for duplicates globally; revisions may intentionally reuse a source.
CREATE INDEX idx_media_source_identity ON public.media_sources(source_identity);
CREATE TABLE public.media_qr_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES public.media_resources(resource_id),
  public_token text NOT NULL UNIQUE CHECK(public_token ~ '^qr_[A-Za-z0-9_-]{43}$'),
  display_code text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','ACTIVE','PAUSED','ARCHIVED','REVOKED')),
  access_policy jsonb NOT NULL DEFAULT '{}',
  style_config jsonb NOT NULL DEFAULT '{}',
  artifact jsonb NOT NULL,
  validation_checksum char(64) NOT NULL,
  validated_at timestamptz NOT NULL,
  created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE(resource_id,id)
);
CREATE INDEX idx_media_qr_catalog ON public.media_qr_codes(resource_id,created_at DESC,id);
CREATE TABLE public.media_qr_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), resource_id uuid NOT NULL,
  qr_id uuid NOT NULL, source_id uuid NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT now(), ends_at timestamptz,
  changed_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  reason text NOT NULL,
  CHECK(ends_at IS NULL OR ends_at>=starts_at),
  FOREIGN KEY(resource_id,qr_id) REFERENCES public.media_qr_codes(resource_id,id),
  FOREIGN KEY(resource_id,source_id) REFERENCES public.media_sources(resource_id,id)
);
CREATE UNIQUE INDEX idx_media_qr_current ON public.media_qr_bindings(qr_id) WHERE ends_at IS NULL;
CREATE INDEX idx_media_binding_source ON public.media_qr_bindings(source_id);
CREATE TABLE public.media_playback_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), qr_id uuid NOT NULL REFERENCES public.media_qr_codes(id),
  resource_id uuid NOT NULL, source_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id), school_id integer NOT NULL REFERENCES public.schools(id),
  started_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  last_position_seconds numeric NOT NULL DEFAULT 0 CHECK(last_position_seconds>=0),
  watched_seconds numeric NOT NULL DEFAULT 0 CHECK(watched_seconds>=0),
  completion_percentage numeric NOT NULL DEFAULT 0 CHECK(completion_percentage BETWEEN 0 AND 100),
  playback_started_at timestamptz, completed_at timestamptz,
  FOREIGN KEY(resource_id,source_id) REFERENCES public.media_sources(resource_id,id),
  FOREIGN KEY(resource_id,qr_id) REFERENCES public.media_qr_codes(resource_id,id)
);
CREATE INDEX idx_media_resume ON public.media_playback_sessions(school_id,user_id,source_id,last_seen_at DESC);
CREATE INDEX idx_media_session_usage ON public.media_playback_sessions(resource_id,started_at DESC);
CREATE TABLE public.media_qr_scan_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), qr_id uuid REFERENCES public.media_qr_codes(id),
  user_id uuid NOT NULL REFERENCES public.users(id), school_id integer NOT NULL REFERENCES public.schools(id),
  session_id uuid REFERENCES public.media_playback_sessions(id),
  platform text NOT NULL, app_version text NOT NULL, result text NOT NULL,
  scan_context text NOT NULL CHECK(scan_context IN ('camera','deep-link')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_media_scan_usage ON public.media_qr_scan_events(qr_id,created_at DESC);
CREATE INDEX idx_media_scan_school ON public.media_qr_scan_events(school_id,created_at DESC);
CREATE TABLE public.media_playback_events (
  id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES public.media_playback_sessions(id),
  event text NOT NULL CHECK(event IN ('media_opened','playback_started','playback_paused','playback_resumed','playback_seeked','playback_completed','playback_failed','progress')),
  position_seconds numeric NOT NULL CHECK(position_seconds>=0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_media_playback_event_session ON public.media_playback_events(session_id,created_at DESC);
CREATE FUNCTION public.media_immutable_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Media source revisions are immutable'; END $$;
CREATE TRIGGER trg_media_source_immutable BEFORE UPDATE OR DELETE ON public.media_sources FOR EACH ROW EXECUTE FUNCTION public.media_immutable_source();
CREATE FUNCTION public.media_preserve_qr_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.public_token<>OLD.public_token OR NEW.resource_id<>OLD.resource_id OR NEW.artifact<>OLD.artifact OR NEW.validation_checksum<>OLD.validation_checksum THEN
    RAISE EXCEPTION 'Verified physical QR identity is immutable';
  END IF;
  IF OLD.status='REVOKED' AND NEW.status<>'REVOKED' THEN RAISE EXCEPTION 'Revoked QR identities cannot be reactivated'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_media_qr_identity BEFORE UPDATE ON public.media_qr_codes FOR EACH ROW EXECUTE FUNCTION public.media_preserve_qr_identity();
CREATE FUNCTION public.media_preserve_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.entity_type='MEDIA_QR' THEN RAISE EXCEPTION 'Media audit records are append-only'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_media_audit_append_only BEFORE UPDATE OR DELETE ON public.curriculum_audit_logs FOR EACH ROW EXECUTE FUNCTION public.media_preserve_audit();
-- API-only control/data planes: no direct Supabase client can inspect private sources or tokens.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['media_resources','media_sources','media_qr_codes','media_qr_bindings','media_playback_sessions','media_qr_scan_events','media_playback_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated',t);
  END LOOP;
END $$;
COMMIT;
