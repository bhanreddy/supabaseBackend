BEGIN;
SET lock_timeout='5s';
SET statement_timeout='5min';
-- A live book generation must have the exact append-only checkpoint at commit.
CREATE FUNCTION public.assert_curriculum_book_checkpoint() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.curriculum_book_revisions r WHERE r.book_id=NEW.id
      AND r.revision=NEW.revision AND r.checksum=NEW.checksum AND r.document=NEW.document) THEN
    RAISE EXCEPTION 'CURRICULUM_BOOK_CHECKPOINT_REQUIRED' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_assert_book_checkpoint AFTER INSERT OR UPDATE ON public.curriculum_books
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.assert_curriculum_book_checkpoint();
CREATE FUNCTION public.guard_curriculum_artifact_identity() RETURNS trigger AS $$
DECLARE book_offering uuid; book_version uuid; chapter_offering uuid; content_chapter uuid; prior integer;
BEGIN
  IF TG_TABLE_NAME='curriculum_books' THEN
    IF NOT EXISTS(SELECT 1 FROM public.curriculum_offerings WHERE id=NEW.offering_id AND curriculum_version_id=NEW.curriculum_version_id) THEN
      RAISE EXCEPTION 'CURRICULUM_BOOK_OFFERING_MISMATCH' USING ERRCODE='55000';
    END IF;
    IF TG_OP='UPDATE' AND (NEW.document,NEW.checksum) IS DISTINCT FROM (OLD.document,OLD.checksum) AND NEW.revision<>OLD.revision+1 THEN
      RAISE EXCEPTION 'CURRICULUM_BOOK_GENERATION_REQUIRED' USING ERRCODE='55000';
    END IF;
  ELSE
    SELECT offering_id,curriculum_version_id INTO book_offering,book_version FROM public.curriculum_books WHERE id=NEW.book_id FOR SHARE;
    IF TG_TABLE_NAME='curriculum_book_chapters' OR TG_TABLE_NAME='curriculum_layout_revisions' THEN
      SELECT u.offering_id INTO chapter_offering FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id WHERE ch.id=NEW.master_chapter_id;
      IF chapter_offering IS DISTINCT FROM book_offering THEN
        RAISE EXCEPTION 'CURRICULUM_BOOK_CHAPTER_SCOPE_MISMATCH' USING ERRCODE='55000';
      END IF;
    END IF;
    IF TG_TABLE_NAME='curriculum_layout_revisions' THEN
      SELECT master_chapter_id INTO content_chapter FROM public.content_documents WHERE id=NEW.content_document_id;
      IF content_chapter IS DISTINCT FROM NEW.master_chapter_id THEN
        RAISE EXCEPTION 'CURRICULUM_LAYOUT_CONTENT_SCOPE_MISMATCH' USING ERRCODE='55000';
      END IF;
      SELECT COALESCE(max(revision),0) INTO prior FROM public.curriculum_layout_revisions WHERE book_id=NEW.book_id AND master_chapter_id=NEW.master_chapter_id;
      IF NEW.revision<>prior+1 THEN RAISE EXCEPTION 'CURRICULUM_LAYOUT_GENERATION_REQUIRED' USING ERRCODE='55000'; END IF;
    END IF;
    IF TG_TABLE_NAME='curriculum_book_revisions' THEN
      IF NOT EXISTS(SELECT 1 FROM public.curriculum_books WHERE id=NEW.book_id AND revision=NEW.revision AND checksum=NEW.checksum AND document=NEW.document) THEN
        RAISE EXCEPTION 'CURRICULUM_BOOK_REVISION_MISMATCH' USING ERRCODE='55000';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_assert_book_identity BEFORE INSERT OR UPDATE ON public.curriculum_books FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_identity();
CREATE TRIGGER trg_assert_book_membership BEFORE INSERT OR UPDATE ON public.curriculum_book_chapters FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_identity();
CREATE TRIGGER trg_assert_layout_identity BEFORE INSERT ON public.curriculum_layout_revisions FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_identity();
CREATE TRIGGER trg_assert_book_revision BEFORE INSERT ON public.curriculum_book_revisions FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_identity();
CREATE FUNCTION public.guard_curriculum_artifact_pin() RETURNS trigger AS $$
DECLARE version_status text;
BEGIN
  SELECT status INTO version_status FROM public.curriculum_versions WHERE id=NEW.curriculum_version_id FOR SHARE;
  IF version_status IS DISTINCT FROM 'APPROVED' THEN RAISE EXCEPTION 'CURRICULUM_RELEASE_PIN_IMMUTABLE' USING ERRCODE='55000'; END IF;
  IF TG_TABLE_NAME='curriculum_release_books' THEN
    IF NOT EXISTS(SELECT 1 FROM public.curriculum_books WHERE id=NEW.book_id AND curriculum_version_id=NEW.curriculum_version_id) THEN
      RAISE EXCEPTION 'CURRICULUM_RELEASE_BOOK_SCOPE_MISMATCH' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_release_book_pin BEFORE INSERT ON public.curriculum_release_books FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_pin();
CREATE TRIGGER trg_guard_release_layout_pin BEFORE INSERT ON public.curriculum_release_layouts FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_pin();
CREATE TRIGGER trg_guard_release_asset_pin BEFORE INSERT ON public.curriculum_release_assets FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_pin();
CREATE TRIGGER trg_guard_release_question_pin BEFORE INSERT ON public.curriculum_release_questions FOR EACH ROW EXECUTE FUNCTION public.guard_curriculum_artifact_pin();
COMMIT;
