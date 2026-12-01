BEGIN;
ALTER TABLE public.curriculum_assets ADD COLUMN audience text NOT NULL DEFAULT 'student' CHECK(audience IN ('student','teacher'));
ALTER TABLE public.curriculum_asset_uploads ADD COLUMN uncommitted_cleaned_at timestamptz;
CREATE OR REPLACE FUNCTION public.guard_curriculum_asset_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.audience IS DISTINCT FROM OLD.audience THEN RAISE EXCEPTION 'Asset audience is immutable' USING ERRCODE='55000'; END IF; RETURN NEW; END $$;
CREATE TRIGGER trg_guard_curriculum_asset_audience BEFORE UPDATE ON public.curriculum_assets FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_asset_audience();
-- Canonical identity is platform chapter + source namespace + language + code.
-- No uniqueness is imposed on legacy question_bank_items.code (duplicates may exist).
CREATE TABLE public.curriculum_question_bank_entries (
  question_id uuid PRIMARY KEY REFERENCES public.curriculum_questions(id),
  chapter_id uuid NOT NULL REFERENCES public.curriculum_master_chapters(id),
  source_namespace text NOT NULL CHECK(length(source_namespace) BETWEEN 1 AND 160),
  language text NOT NULL, external_code text NOT NULL CHECK(length(external_code) BETWEEN 1 AND 100),
  imported_checksum char(64), created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(chapter_id,source_namespace,language,external_code)
);
CREATE INDEX idx_qbank_chapter ON public.curriculum_question_bank_entries(chapter_id,language,external_code);
CREATE TABLE public.curriculum_question_asset_links (
  question_id uuid NOT NULL,question_revision int NOT NULL,
  asset_id uuid NOT NULL,asset_revision int NOT NULL,asset_checksum char(64) NOT NULL,
  role text NOT NULL CHECK(role IN ('student','teacher')),placement text NOT NULL,
  sequence int NOT NULL CHECK(sequence>=0),alt_text text NOT NULL,
  print_width_mm numeric NOT NULL CHECK(print_width_mm>0 AND print_width_mm<=180),
  print_height_mm numeric NOT NULL CHECK(print_height_mm>0 AND print_height_mm<=240),
  association jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(question_id,question_revision,role,sequence),
  FOREIGN KEY(question_id,question_revision) REFERENCES public.curriculum_question_revisions(question_id,revision),
  FOREIGN KEY(asset_id,asset_revision,asset_checksum) REFERENCES public.curriculum_asset_revisions(asset_id,revision,checksum)
);
CREATE INDEX idx_qbank_asset_usage ON public.curriculum_question_asset_links(asset_id,asset_revision);
CREATE OR REPLACE FUNCTION public.guard_question_asset_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.role='student' AND EXISTS(SELECT 1 FROM public.curriculum_assets WHERE id=NEW.asset_id AND audience='teacher') THEN
 RAISE EXCEPTION 'Teacher asset cannot be delivered to students' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
CREATE TRIGGER trg_guard_question_asset_audience BEFORE INSERT ON public.curriculum_question_asset_links FOR EACH ROW EXECUTE FUNCTION public.guard_question_asset_audience();
CREATE TRIGGER trg_freeze_question_asset_link BEFORE UPDATE OR DELETE ON public.curriculum_question_asset_links
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TABLE public.curriculum_question_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),question_id uuid NOT NULL,revision int NOT NULL,
  action text NOT NULL CHECK(action IN ('reviewed','approved','changes_requested')),
  actor_id uuid NOT NULL REFERENCES public.internal_users(id),reason text NOT NULL,content_checked boolean NOT NULL,assets_checked boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(question_id,revision) REFERENCES public.curriculum_question_revisions(question_id,revision)
);
CREATE INDEX idx_qbank_review ON public.curriculum_question_reviews(question_id,revision,created_at DESC,id DESC);
CREATE TRIGGER trg_freeze_question_review BEFORE UPDATE OR DELETE ON public.curriculum_question_reviews
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TABLE public.curriculum_question_import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid NOT NULL REFERENCES public.internal_users(id),
  chapter_id uuid NOT NULL REFERENCES public.curriculum_master_chapters(id),destination jsonb NOT NULL,
  package_id text NOT NULL,package_version text NOT NULL,package_hash char(64) NOT NULL,
  bucket text NOT NULL,storage_key text NOT NULL,package_size int NOT NULL,
  request_key text NOT NULL,request_hash char(64) NOT NULL,
  status text NOT NULL DEFAULT 'PREVIEW' CHECK(status IN ('PREVIEW','QUEUED','RUNNING','COMPLETED','PARTIAL','FAILED','CANCELLED')),
  preview jsonb NOT NULL,results jsonb NOT NULL DEFAULT '{}',accept_updates boolean NOT NULL DEFAULT false,
  lease_token uuid,lease_until timestamptz,attempts int NOT NULL DEFAULT 0,last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(actor_id,request_key)
);
CREATE INDEX idx_qbank_jobs_claim ON public.curriculum_question_import_jobs(status,lease_until,created_at);
CREATE INDEX idx_qbank_jobs_actor ON public.curriculum_question_import_jobs(actor_id,created_at DESC);
CREATE TABLE public.curriculum_question_import_records (
  job_id uuid NOT NULL REFERENCES public.curriculum_question_import_jobs(id),external_code text NOT NULL,
  question_id uuid NOT NULL,question_revision int NOT NULL,question_checksum char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(job_id,external_code),
  FOREIGN KEY(question_id,question_revision,question_checksum) REFERENCES public.curriculum_question_revisions(question_id,revision,checksum)
);
CREATE INDEX idx_qbank_record_provenance ON public.curriculum_question_import_records(question_id,question_revision);
CREATE TRIGGER trg_freeze_import_record BEFORE UPDATE OR DELETE ON public.curriculum_question_import_records FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TABLE public.curriculum_question_import_assets (
  source_namespace text NOT NULL,logical_id text NOT NULL,role text NOT NULL CHECK(role IN ('student','teacher')),checksum char(64) NOT NULL,
  asset_id uuid NOT NULL REFERENCES public.curriculum_assets(id),upload_id uuid REFERENCES public.curriculum_asset_uploads(id),
  asset_revision int,upload_attempt int NOT NULL DEFAULT 0,lease_owner uuid,lease_until timestamptz,
  PRIMARY KEY(source_namespace,logical_id,role,checksum),
  FOREIGN KEY(asset_id,asset_revision) REFERENCES public.curriculum_asset_revisions(asset_id,revision)
);
-- Immutable, reproducible projection, one row per school + canonical revision.
ALTER TABLE public.question_bank_items ADD COLUMN canonical_question_id uuid;
ALTER TABLE public.question_bank_items ADD COLUMN canonical_revision int;
ALTER TABLE public.question_bank_items ADD COLUMN canonical_checksum char(64);
ALTER TABLE public.question_bank_items ADD CONSTRAINT question_bank_canonical_ref FOREIGN KEY(canonical_question_id,canonical_revision,canonical_checksum)
 REFERENCES public.curriculum_question_revisions(question_id,revision,checksum);
ALTER TABLE public.question_bank_items ADD CONSTRAINT question_bank_canonical_complete CHECK(
 (canonical_question_id IS NULL AND canonical_revision IS NULL AND canonical_checksum IS NULL) OR
 (canonical_question_id IS NOT NULL AND canonical_revision IS NOT NULL AND canonical_checksum IS NOT NULL AND school_id IS NOT NULL));
CREATE UNIQUE INDEX idx_question_bank_projection ON public.question_bank_items(school_id,canonical_question_id,canonical_revision) WHERE canonical_question_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.freeze_canonical_question_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF OLD.canonical_question_id IS NOT NULL THEN RAISE EXCEPTION 'Canonical question projections are immutable' USING ERRCODE='55000'; END IF; RETURN COALESCE(NEW,OLD); END $$;
CREATE TRIGGER trg_freeze_canonical_question_projection BEFORE UPDATE OR DELETE ON public.question_bank_items
 FOR EACH ROW EXECUTE FUNCTION public.freeze_canonical_question_projection();
CREATE OR REPLACE FUNCTION public.freeze_published_question_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF EXISTS(SELECT 1 FROM public.curriculum_v1_assessments WHERE id=OLD.assessment_id AND status='published') THEN
 RAISE EXCEPTION 'Published question snapshots are immutable' USING ERRCODE='55000'; END IF; RETURN COALESCE(NEW,OLD); END $$;
CREATE TRIGGER trg_freeze_published_question_snapshot BEFORE UPDATE OR DELETE ON public.assessment_question_snapshots
 FOR EACH ROW EXECUTE FUNCTION public.freeze_published_question_snapshot();
DO $$ DECLARE name text; role_name text; BEGIN
 -- Runtime keys and frozen teacher fields must not bypass API serializers via
 -- direct Supabase/PostgREST grants inherited from default privileges.
 FOREACH name IN ARRAY ARRAY['curriculum_question_bank_entries','curriculum_question_asset_links','curriculum_question_reviews','curriculum_question_import_jobs','curriculum_question_import_assets','curriculum_question_import_records','question_bank_items','assessment_question_snapshots'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC',name);
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP EXECUTE format('REVOKE ALL ON public.%I FROM %I',name,role_name); END LOOP;
 END LOOP;
END $$;
COMMIT;
