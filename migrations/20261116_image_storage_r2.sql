BEGIN;
-- Each immutable version is retained. Only the active logical pointer is unique.
CREATE TABLE IF NOT EXISTS image_storage_objects (
  id uuid PRIMARY KEY,
  school_id integer REFERENCES schools(id),
  logical_bucket text NOT NULL,
  logical_path text NOT NULL,
  source_object_id uuid,
  source_version text,
  migration_run_id uuid,
  r2_bucket text NOT NULL,
  r2_key text NOT NULL UNIQUE,
  public_url text,
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  mime_type text NOT NULL CHECK (mime_type LIKE 'image/%'),
  visibility text NOT NULL CHECK (visibility IN ('public','private')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','active','retired','removed','rolled_back')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (visibility <> 'public' OR school_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS image_storage_active_path_idx
  ON image_storage_objects(logical_bucket, logical_path) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS image_storage_school_idx ON image_storage_objects(school_id, logical_bucket, logical_path);
CREATE TABLE IF NOT EXISTS image_migration_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL,
  object_ids uuid[] NOT NULL,
  school_id integer REFERENCES schools(id),
  table_name text NOT NULL,
  column_name text NOT NULL,
  row_key jsonb NOT NULL,
  before_value jsonb,
  after_value jsonb,
  restored_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS image_migration_run_idx ON image_migration_changes(run_id, id);
ALTER TABLE image_storage_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE image_migration_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON image_storage_objects, image_migration_changes FROM PUBLIC, anon, authenticated;
GRANT ALL ON image_storage_objects, image_migration_changes TO service_role;
GRANT USAGE, SELECT ON SEQUENCE image_migration_changes_id_seq TO service_role;
COMMIT;
