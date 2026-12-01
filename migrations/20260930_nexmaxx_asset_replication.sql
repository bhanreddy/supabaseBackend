BEGIN;
SET lock_timeout='5s';
CREATE TABLE public.curriculum_asset_backup_receipts(
  asset_id uuid NOT NULL,revision integer NOT NULL,checksum char(64) NOT NULL,
  backup_bucket text NOT NULL,backup_path text NOT NULL,size_bytes integer NOT NULL CHECK(size_bytes>0),
  verified_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(asset_id,revision),
  FOREIGN KEY(asset_id,revision,checksum) REFERENCES public.curriculum_asset_revisions(asset_id,revision,checksum) ON DELETE RESTRICT
);
ALTER TABLE public.curriculum_asset_uploads ADD COLUMN quarantine_cleaned_at timestamptz;
CREATE TRIGGER trg_freeze_asset_backup_receipt BEFORE UPDATE OR DELETE ON public.curriculum_asset_backup_receipts FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
ALTER TABLE public.curriculum_asset_backup_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.curriculum_asset_backup_receipts FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
    EXECUTE format('REVOKE ALL ON public.curriculum_asset_backup_receipts FROM %I',role_name);
  END LOOP;
END $$;
COMMIT;
