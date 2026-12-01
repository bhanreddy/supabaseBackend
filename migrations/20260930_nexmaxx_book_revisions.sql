BEGIN;
SET lock_timeout='5s';
SET statement_timeout='5min';
ALTER TABLE public.curriculum_versions ADD COLUMN publication_profile text NOT NULL DEFAULT 'SEMANTIC'
  CHECK (publication_profile IN ('SEMANTIC','BOOK'));
CREATE TABLE public.curriculum_books (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  curriculum_version_id uuid NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
  offering_id uuid NOT NULL REFERENCES public.curriculum_offerings(id) ON DELETE RESTRICT,
  stable_book_id uuid NOT NULL DEFAULT gen_random_uuid(),
  title text NOT NULL, language text NOT NULL, book_type text NOT NULL,
  edition text NOT NULL, revision integer NOT NULL CHECK(revision>0), checksum char(64) NOT NULL,
  document jsonb NOT NULL, created_by_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(curriculum_version_id,stable_book_id)
);
CREATE INDEX idx_curriculum_books_version ON public.curriculum_books(curriculum_version_id,id);
CREATE TABLE public.curriculum_book_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), book_id uuid NOT NULL REFERENCES public.curriculum_books(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK(revision>0), document jsonb NOT NULL, checksum char(64) NOT NULL,
  actor_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id), request_id varchar(100),
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(book_id,revision), UNIQUE(book_id,revision,checksum)
);
CREATE TABLE public.curriculum_book_chapters (
  book_id uuid NOT NULL REFERENCES public.curriculum_books(id) ON DELETE RESTRICT,
  master_chapter_id uuid NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
  sequence integer NOT NULL CHECK(sequence>=0), is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY(book_id,master_chapter_id), UNIQUE(book_id,sequence) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE public.content_document_edits ADD CONSTRAINT uq_content_edit_pin UNIQUE(content_document_id,edit_version,checksum);
CREATE TABLE public.curriculum_layout_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), book_id uuid NOT NULL,
  master_chapter_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
  layout_schema_version integer NOT NULL CHECK(layout_schema_version>0), layout jsonb NOT NULL, checksum char(64) NOT NULL,
  content_document_id uuid NOT NULL, content_edit_version integer NOT NULL, content_checksum char(64) NOT NULL,
  actor_internal_user_id uuid NOT NULL REFERENCES public.internal_users(id), request_id varchar(100),
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(book_id,master_chapter_id,revision),
  UNIQUE(id,book_id,master_chapter_id,checksum),
  FOREIGN KEY(book_id,master_chapter_id) REFERENCES public.curriculum_book_chapters(book_id,master_chapter_id) ON DELETE RESTRICT,
  FOREIGN KEY(content_document_id,content_edit_version,content_checksum)
    REFERENCES public.content_document_edits(content_document_id,edit_version,checksum) ON DELETE RESTRICT
);
CREATE INDEX idx_curriculum_layout_latest ON public.curriculum_layout_revisions(book_id,master_chapter_id,revision DESC);
CREATE TABLE public.curriculum_release_books (
  curriculum_version_id uuid NOT NULL REFERENCES public.curriculum_release_manifests(curriculum_version_id) DEFERRABLE INITIALLY DEFERRED,
  book_id uuid NOT NULL, revision integer NOT NULL, checksum char(64) NOT NULL,
  PRIMARY KEY(curriculum_version_id,book_id),
  FOREIGN KEY(book_id,revision,checksum) REFERENCES public.curriculum_book_revisions(book_id,revision,checksum) ON DELETE RESTRICT
);
CREATE TABLE public.curriculum_release_layouts (
  curriculum_version_id uuid NOT NULL, book_id uuid NOT NULL, master_chapter_id uuid NOT NULL,
  layout_revision_id uuid NOT NULL, checksum char(64) NOT NULL,
  PRIMARY KEY(curriculum_version_id,book_id,master_chapter_id),
  FOREIGN KEY(curriculum_version_id,book_id) REFERENCES public.curriculum_release_books(curriculum_version_id,book_id) ON DELETE RESTRICT,
  FOREIGN KEY(layout_revision_id,book_id,master_chapter_id,checksum)
    REFERENCES public.curriculum_layout_revisions(id,book_id,master_chapter_id,checksum) ON DELETE RESTRICT
);
CREATE FUNCTION public.freeze_curriculum_artifact_revision() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'CURRICULUM_REVISION_IMMUTABLE: create a new revision' USING ERRCODE='55000'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_freeze_book_revision BEFORE UPDATE OR DELETE ON public.curriculum_book_revisions
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_layout_revision BEFORE UPDATE OR DELETE ON public.curriculum_layout_revisions
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_release_book BEFORE UPDATE OR DELETE ON public.curriculum_release_books
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE TRIGGER trg_freeze_release_layout BEFORE UPDATE OR DELETE ON public.curriculum_release_layouts
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_artifact_revision();
CREATE FUNCTION public.guard_curriculum_book_write() RETURNS trigger AS $$
DECLARE version_id uuid; version_status text;
BEGIN
  IF TG_TABLE_NAME='curriculum_books' THEN
    SELECT curriculum_version_id INTO version_id FROM public.curriculum_books WHERE id=COALESCE(NEW.id,OLD.id);
    version_id=COALESCE(version_id,NEW.curriculum_version_id,OLD.curriculum_version_id);
  ELSE
    SELECT curriculum_version_id INTO version_id FROM public.curriculum_books WHERE id=COALESCE(NEW.book_id,OLD.book_id);
  END IF;
  SELECT status INTO version_status FROM public.curriculum_versions WHERE id=version_id FOR SHARE;
  IF version_status NOT IN ('DRAFT','CHANGES_REQUESTED') THEN
    RAISE EXCEPTION 'CURRICULUM_BOOK_IMMUTABLE: version is not editable' USING ERRCODE='55000';
  END IF;
  IF TG_TABLE_NAME='curriculum_books' AND TG_OP='UPDATE' AND
     (to_jsonb(NEW)->>'curriculum_version_id',to_jsonb(NEW)->>'offering_id',to_jsonb(NEW)->>'stable_book_id') IS DISTINCT FROM
     (to_jsonb(OLD)->>'curriculum_version_id',to_jsonb(OLD)->>'offering_id',to_jsonb(OLD)->>'stable_book_id') THEN
    RAISE EXCEPTION 'CURRICULUM_BOOK_IDENTITY_IMMUTABLE' USING ERRCODE='55000';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_book_write BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_books
  FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_book_write();
CREATE TRIGGER trg_guard_book_chapter_write BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_book_chapters
  FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_book_write();
CREATE TRIGGER trg_guard_layout_write BEFORE INSERT ON public.curriculum_layout_revisions
  FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_book_write();
DO $$ DECLARE name text; role_name text; BEGIN
  FOREACH name IN ARRAY ARRAY['curriculum_books','curriculum_book_revisions','curriculum_book_chapters','curriculum_layout_revisions','curriculum_release_books','curriculum_release_layouts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC',name);
    FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON public.%I FROM %I',name,role_name);
    END LOOP;
  END LOOP;
END $$;
COMMIT;
