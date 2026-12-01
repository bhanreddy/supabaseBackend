BEGIN;
CREATE TABLE public.curriculum_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),scope text NOT NULL DEFAULT 'platform' CHECK(scope='platform'),
  title text NOT NULL, archived_at timestamptz, created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_curriculum_assets_catalog ON public.curriculum_assets(created_at DESC,id);
CREATE TABLE public.curriculum_asset_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),asset_id uuid NOT NULL REFERENCES public.curriculum_assets(id),
  revision integer NOT NULL CHECK(revision>0), bucket text NOT NULL, quarantine_key text NOT NULL UNIQUE,
  expected_checksum char(64) NOT NULL,expected_size integer NOT NULL CHECK(expected_size>0),mime_type text NOT NULL,
  original_filename text NOT NULL,status text NOT NULL DEFAULT 'UPLOADING' CHECK(status IN ('UPLOADING','READY','EXPIRED','REJECTED')),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour',created_at timestamptz NOT NULL DEFAULT now(),
  actor_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id), UNIQUE(asset_id,revision)
);
CREATE INDEX idx_curriculum_upload_cleanup ON public.curriculum_asset_uploads(status,expires_at);
CREATE TABLE public.curriculum_asset_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),asset_id uuid NOT NULL REFERENCES public.curriculum_assets(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK(revision>0),bucket text NOT NULL,storage_key text NOT NULL UNIQUE,
  checksum char(64) NOT NULL,mime_type text NOT NULL,size_bytes integer NOT NULL CHECK(size_bytes>0),
  original_filename text NOT NULL,width_px integer,height_px integer,metadata jsonb NOT NULL DEFAULT '{}',
  verified_at timestamptz NOT NULL,actor_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(asset_id,revision),UNIQUE(asset_id,revision,checksum)
);
CREATE TABLE public.curriculum_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),scope text NOT NULL DEFAULT 'platform' CHECK(scope='platform'),
  archived_at timestamptz,created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.curriculum_question_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),question_id uuid NOT NULL REFERENCES public.curriculum_questions(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK(revision>0),schema_version integer NOT NULL DEFAULT 1,
  document jsonb NOT NULL,checksum char(64) NOT NULL,actor_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(question_id,revision),UNIQUE(question_id,revision,checksum)
);
CREATE TABLE public.curriculum_release_assets (
  curriculum_version_id uuid NOT NULL REFERENCES public.curriculum_release_manifests(curriculum_version_id) DEFERRABLE INITIALLY DEFERRED,
  asset_id uuid NOT NULL,revision integer NOT NULL,checksum char(64) NOT NULL,
  PRIMARY KEY(curriculum_version_id,asset_id,revision),
  FOREIGN KEY(asset_id,revision,checksum) REFERENCES public.curriculum_asset_revisions(asset_id,revision,checksum) ON DELETE RESTRICT
);
CREATE TABLE public.curriculum_release_questions (
  curriculum_version_id uuid NOT NULL REFERENCES public.curriculum_release_manifests(curriculum_version_id) DEFERRABLE INITIALLY DEFERRED,
  question_id uuid NOT NULL,revision integer NOT NULL,checksum char(64) NOT NULL,
  PRIMARY KEY(curriculum_version_id,question_id,revision),
  FOREIGN KEY(question_id,revision,checksum) REFERENCES public.curriculum_question_revisions(question_id,revision,checksum) ON DELETE RESTRICT
);
CREATE TRIGGER trg_freeze_asset_revision BEFORE UPDATE OR DELETE ON public.curriculum_asset_revisions
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_question_revision BEFORE UPDATE OR DELETE ON public.curriculum_question_revisions
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_release_asset BEFORE UPDATE OR DELETE ON public.curriculum_release_assets
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_release_question BEFORE UPDATE OR DELETE ON public.curriculum_release_questions
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
DO $$ DECLARE name text; role_name text; BEGIN
  FOREACH name IN ARRAY ARRAY['curriculum_assets','curriculum_asset_uploads','curriculum_asset_revisions','curriculum_questions','curriculum_question_revisions','curriculum_release_assets','curriculum_release_questions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC',name);
    FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON public.%I FROM %I',name,role_name);
    END LOOP;
  END LOOP;
END $$;
COMMIT;
