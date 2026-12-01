BEGIN;
SET lock_timeout='5s';
SET statement_timeout='5min';
ALTER TABLE public.school_curriculum_assignments
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  ADD COLUMN assigned_by_internal_user_id uuid REFERENCES public.internal_users(id);
ALTER TABLE public.curriculum_assignment_history ADD COLUMN performed_by_internal_user_id uuid REFERENCES public.internal_users(id);
ALTER TABLE public.curriculum_master_units ADD COLUMN stable_unit_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE public.curriculum_master_lessons ADD COLUMN stable_lesson_id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX uq_curriculum_unit_stable ON public.curriculum_master_units(offering_id,stable_unit_id);
CREATE UNIQUE INDEX uq_curriculum_lesson_stable ON public.curriculum_master_lessons(chapter_id,stable_lesson_id);
ALTER TABLE public.school_curriculum_overrides ADD COLUMN stable_master_id uuid;
CREATE INDEX idx_curriculum_override_stable ON public.school_curriculum_overrides(school_id,academic_year_id,entity_type,stable_master_id);
CREATE TABLE public.curriculum_review_assignments(
  curriculum_version_id uuid PRIMARY KEY REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
  reviewer_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  assigned_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0), assigned_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.curriculum_event_receipts(
  event_id varchar(128) NOT NULL REFERENCES public.curriculum_platform_outbox(event_id) ON DELETE RESTRICT,
  consumer_name varchar(80) NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(event_id,consumer_name)
);
CREATE TABLE public.curriculum_delivery_index(
  curriculum_version_id uuid NOT NULL REFERENCES public.curriculum_versions(id),
  master_chapter_id uuid NOT NULL REFERENCES public.curriculum_master_chapters(id),
  content_document_id uuid NOT NULL REFERENCES public.content_documents(id),
  publication_id uuid NOT NULL REFERENCES public.content_document_publications(id),
  revision integer NOT NULL, checksum char(64) NOT NULL,
  event_id varchar(128) NOT NULL REFERENCES public.curriculum_platform_outbox(event_id),
  indexed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(curriculum_version_id,master_chapter_id)
);
CREATE TRIGGER trg_freeze_curriculum_event_receipt BEFORE UPDATE OR DELETE ON public.curriculum_event_receipts
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
DO $$ DECLARE name text; role_name text; BEGIN
  FOREACH name IN ARRAY ARRAY['curriculum_review_assignments','curriculum_event_receipts','curriculum_delivery_index'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC',name);
    FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON public.%I FROM %I',name,role_name);
    END LOOP;
  END LOOP;
END $$;
COMMIT;
