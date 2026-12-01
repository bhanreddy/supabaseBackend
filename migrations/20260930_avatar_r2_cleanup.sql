BEGIN;
CREATE TABLE IF NOT EXISTS avatar_object_cleanup (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  school_id integer NOT NULL REFERENCES schools(id),
  person_id uuid NOT NULL,
  photo_url text NOT NULL UNIQUE,
  reason text NOT NULL,
  due_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS avatar_object_cleanup_due_idx ON avatar_object_cleanup(due_at, id);
ALTER TABLE avatar_object_cleanup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON avatar_object_cleanup FROM PUBLIC, anon, authenticated;
GRANT ALL ON avatar_object_cleanup TO service_role;
GRANT USAGE, SELECT ON SEQUENCE avatar_object_cleanup_id_seq TO service_role;
COMMIT;
