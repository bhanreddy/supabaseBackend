BEGIN;
-- A placement can outlive a lesson, and can move between unrelated resources.
-- Keep the original resource-bound media QR tables and their constraints intact.
CREATE TABLE public.smartqr_placements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^NX-[TP]-[A-HJ-NP-Z2-9]{10}$'),
  placement_key text NOT NULL, edition text NOT NULL, book text NOT NULL,
  school_id integer REFERENCES public.schools(id), class_code text NOT NULL,
  subject text NOT NULL, chapter text NOT NULL, page text NOT NULL,
  topic text NOT NULL, language text NOT NULL,
  origin text NOT NULL, svg text NOT NULL, checksum char(64) NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','ACTIVE','DISABLED','ARCHIVED')),
  revision int NOT NULL DEFAULT 1, published_version int,
  draft jsonb, updated_at timestamptz NOT NULL DEFAULT now(),
  editor_id uuid NOT NULL REFERENCES public.internal_users(id),
  UNIQUE (edition,placement_key)
);
CREATE INDEX smartqr_book ON public.smartqr_placements(book,edition,class_code,subject,page);
CREATE TABLE public.smartqr_versions (
  placement_id uuid NOT NULL REFERENCES public.smartqr_placements(id),
  version int NOT NULL, target jsonb NOT NULL, reason text NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.internal_users(id),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (placement_id,version)
);
ALTER TABLE public.smartqr_placements ADD FOREIGN KEY (id,published_version)
  REFERENCES public.smartqr_versions(placement_id,version);
CREATE TABLE public.smartqr_previews (
  actor_id uuid REFERENCES public.internal_users(id), placement_id uuid REFERENCES public.smartqr_placements(id),
  revision int NOT NULL, ticket uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
  PRIMARY KEY (actor_id,placement_id)
);
CREATE FUNCTION public.smartqr_keep_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.status='ARCHIVED' OR
    (NEW.id,NEW.code,NEW.placement_key,NEW.edition,NEW.book,NEW.school_id,NEW.class_code,NEW.origin,NEW.svg,NEW.checksum)
    IS DISTINCT FROM
    (OLD.id,OLD.code,OLD.placement_key,OLD.edition,OLD.book,OLD.school_id,OLD.class_code,OLD.origin,OLD.svg,OLD.checksum)
    THEN RAISE EXCEPTION 'Printed placement identity is immutable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER smartqr_permanent BEFORE UPDATE OR DELETE ON public.smartqr_placements
  FOR EACH ROW EXECUTE FUNCTION public.smartqr_keep_identity();
CREATE TRIGGER smartqr_history BEFORE UPDATE OR DELETE ON public.smartqr_versions
  FOR EACH ROW EXECUTE FUNCTION public.media_immutable_source();

ALTER TABLE public.media_playback_sessions ALTER COLUMN qr_id DROP NOT NULL,
  ADD COLUMN placement_id uuid REFERENCES public.smartqr_placements(id),
  ADD COLUMN learner_id uuid REFERENCES public.students(id),
  ADD COLUMN placement_version integer,
  ADD COLUMN observed_duration integer CHECK (observed_duration BETWEEN 1 AND 86400),
  ADD FOREIGN KEY (placement_id,placement_version) REFERENCES public.smartqr_versions(placement_id,version),
  ADD CHECK ((qr_id IS NOT NULL AND placement_id IS NULL) OR
             (qr_id IS NULL AND placement_id IS NOT NULL AND placement_version IS NOT NULL AND learner_id IS NOT NULL));
CREATE INDEX smartqr_resume ON public.media_playback_sessions
  (placement_id,learner_id,source_id,last_seen_at DESC) WHERE placement_id IS NOT NULL;
ALTER TABLE public.media_qr_scan_events ADD COLUMN placement_id uuid REFERENCES public.smartqr_placements(id);
CREATE TABLE public.smartqr_reports (
  placement_id uuid REFERENCES public.smartqr_placements(id), version int NOT NULL,
  school_id int REFERENCES public.schools(id), user_id uuid REFERENCES public.users(id),
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(placement_id,version,school_id,user_id),
  FOREIGN KEY (placement_id,version) REFERENCES public.smartqr_versions(placement_id,version)
);
-- Deduplicate the legacy aggregate without keeping a FK that prevents deleting an LMS material.
CREATE TABLE public.lms_video_views (
  school_id int NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE, material_id uuid NOT NULL,
  source_identity char(64) NOT NULL, completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(school_id,learner_id,material_id,source_identity)
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['smartqr_placements','smartqr_versions','smartqr_previews','smartqr_reports','lms_video_views'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated',t);
  END LOOP;
END $$;
COMMIT;
