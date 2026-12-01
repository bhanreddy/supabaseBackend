-- Existing versions retain explicitly identified legacy chapter streams.
-- The canonical authoring service creates new versions with PINNED policy.
-- Expand only. Retain manifest tables when rolling application code back.
BEGIN;
SET lock_timeout = '5s';
SET statement_timeout = '5min';

ALTER TABLE public.curriculum_versions ADD COLUMN release_policy TEXT NOT NULL DEFAULT 'LEGACY_STREAM'
  CHECK (release_policy IN ('LEGACY_STREAM','PINNED'));
ALTER TABLE public.curriculum_master_chapters ADD COLUMN stable_chapter_id UUID;
UPDATE public.curriculum_master_chapters SET stable_chapter_id=id WHERE stable_chapter_id IS NULL;
ALTER TABLE public.curriculum_master_chapters ALTER COLUMN stable_chapter_id SET DEFAULT gen_random_uuid();
ALTER TABLE public.curriculum_master_chapters ALTER COLUMN stable_chapter_id SET NOT NULL;
CREATE INDEX idx_master_chapter_lineage ON public.curriculum_master_chapters(stable_chapter_id);

CREATE TABLE public.curriculum_release_manifests (
  curriculum_version_id UUID PRIMARY KEY REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version=1),
  manifest JSONB NOT NULL,
  checksum CHAR(64) NOT NULL,
  chapter_count INTEGER NOT NULL CHECK (chapter_count>0),
  published_by_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.curriculum_release_chapters (
  curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_manifests(curriculum_version_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  stable_chapter_id UUID NOT NULL,
  master_chapter_id UUID NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
  content_document_id UUID NOT NULL,
  revision INTEGER NOT NULL,
  checksum CHAR(64) NOT NULL,
  PRIMARY KEY(curriculum_version_id,stable_chapter_id),
  UNIQUE(curriculum_version_id,master_chapter_id),
  FOREIGN KEY(content_document_id,master_chapter_id,revision,checksum)
    REFERENCES public.content_documents(id,master_chapter_id,revision,checksum) ON DELETE RESTRICT
);
CREATE INDEX idx_release_chapter_lookup ON public.curriculum_release_chapters(master_chapter_id,curriculum_version_id);

CREATE FUNCTION public.freeze_curriculum_release() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'CURRICULUM_RELEASE_IMMUTABLE: release manifests and pins cannot be changed or deleted' USING ERRCODE='55000';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_freeze_release_manifest BEFORE UPDATE OR DELETE ON public.curriculum_release_manifests
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_release();
CREATE TRIGGER trg_freeze_release_chapter BEFORE UPDATE OR DELETE ON public.curriculum_release_chapters
  FOR EACH ROW EXECUTE FUNCTION public.freeze_curriculum_release();

CREATE FUNCTION public.assert_release_chapter() RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.curriculum_release_manifests WHERE curriculum_version_id=NEW.curriculum_version_id)
    OR NOT EXISTS (
      SELECT 1 FROM public.curriculum_master_chapters ch
      JOIN public.curriculum_master_units u ON u.id=ch.unit_id
      JOIN public.curriculum_offerings o ON o.id=u.offering_id
      JOIN public.curriculum_versions v ON v.id=o.curriculum_version_id
      JOIN public.content_documents d ON d.id=NEW.content_document_id
      WHERE ch.id=NEW.master_chapter_id AND ch.stable_chapter_id=NEW.stable_chapter_id
        AND o.curriculum_version_id=NEW.curriculum_version_id AND v.release_policy='PINNED'
        AND v.status='APPROVED' AND d.status='published'
    ) THEN
    RAISE EXCEPTION 'CURRICULUM_RELEASE_INVALID: pins must be inserted before sealing an approved release' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_assert_release_chapter BEFORE INSERT ON public.curriculum_release_chapters
  FOR EACH ROW EXECUTE FUNCTION public.assert_release_chapter();

CREATE FUNCTION public.assert_release_manifest() RETURNS TRIGGER AS $$
DECLARE total_chapters INTEGER; entries JSONB;
BEGIN
  SELECT count(*) INTO total_chapters FROM public.curriculum_master_chapters ch
    JOIN public.curriculum_master_units u ON u.id=ch.unit_id
    JOIN public.curriculum_offerings o ON o.id=u.offering_id
    WHERE o.curriculum_version_id=NEW.curriculum_version_id;
  SELECT jsonb_agg(jsonb_build_object('stable_chapter_id',r.stable_chapter_id,'master_chapter_id',r.master_chapter_id,
    'content_document_id',r.content_document_id,'revision',r.revision,'checksum',r.checksum,'schema_version',d.schema_version)
    ORDER BY r.stable_chapter_id) INTO entries
    FROM public.curriculum_release_chapters r JOIN public.content_documents d ON d.id=r.content_document_id
    WHERE r.curriculum_version_id=NEW.curriculum_version_id;
  IF NEW.chapter_count<>total_chapters OR NEW.chapter_count<>(SELECT count(*) FROM public.curriculum_release_chapters WHERE curriculum_version_id=NEW.curriculum_version_id)
    OR NEW.manifest->'chapters' IS DISTINCT FROM entries
    OR NEW.manifest->>'schemaVersion' IS DISTINCT FROM '1'
    OR NEW.manifest->>'curriculum_version_id' IS DISTINCT FROM NEW.curriculum_version_id::text
    OR NOT EXISTS(SELECT 1 FROM public.curriculum_versions WHERE id=NEW.curriculum_version_id AND release_policy='PINNED' AND status='APPROVED') THEN
    RAISE EXCEPTION 'CURRICULUM_RELEASE_INCOMPLETE: every chapter needs an exact pin' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_assert_release_manifest BEFORE INSERT ON public.curriculum_release_manifests
  FOR EACH ROW EXECUTE FUNCTION public.assert_release_manifest();

CREATE FUNCTION public.guard_pinned_publication() RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.curriculum_release_manifests WHERE curriculum_version_id=COALESCE(NEW.curriculum_version_id,OLD.curriculum_version_id)) THEN
    RAISE EXCEPTION 'CURRICULUM_RELEASE_IMMUTABLE: publish a new curriculum version to change chapter pins' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_pinned_publication BEFORE INSERT OR UPDATE ON public.content_document_publications
  FOR EACH ROW EXECUTE FUNCTION public.guard_pinned_publication();

CREATE FUNCTION public.guard_sealed_curriculum_version() RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.curriculum_release_manifests WHERE curriculum_version_id=OLD.id) THEN
    -- Initial seal and status/checksum publication occur in one transaction.
    IF TG_OP='UPDATE' AND OLD.status='APPROVED' AND NEW.status='PUBLISHED' THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['status','updated_at','superseded_at','withdrawn_at','archived_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','updated_at','superseded_at','withdrawn_at','archived_at'])
      OR (NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status='APPROVED' AND NEW.status='PUBLISHED') OR
        (OLD.status='PUBLISHED' AND NEW.status IN ('SUPERSEDED','WITHDRAWN','ARCHIVED')) OR
        (OLD.status='SUPERSEDED' AND NEW.status IN ('WITHDRAWN','ARCHIVED')))) THEN
      RAISE EXCEPTION 'CURRICULUM_RELEASE_IMMUTABLE: sealed version identity and metadata cannot change' USING ERRCODE='55000';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_sealed_version BEFORE UPDATE OR DELETE ON public.curriculum_versions
  FOR EACH ROW EXECUTE FUNCTION public.guard_sealed_curriculum_version();

CREATE FUNCTION public.guard_sealed_curriculum_hierarchy() RETURNS TRIGGER AS $$
DECLARE entity JSONB; version_id UUID;
BEGIN
  FOR entity IN SELECT value FROM jsonb_array_elements(
    CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(to_jsonb(NEW))
         WHEN TG_OP='DELETE' THEN jsonb_build_array(to_jsonb(OLD))
         ELSE jsonb_build_array(to_jsonb(OLD),to_jsonb(NEW)) END)
  LOOP
    IF TG_TABLE_NAME='curriculum_offerings' THEN
      version_id=(entity->>'curriculum_version_id')::uuid;
    ELSIF TG_TABLE_NAME='curriculum_master_units' THEN
      SELECT curriculum_version_id INTO version_id FROM public.curriculum_offerings WHERE id=(entity->>'offering_id')::uuid;
    ELSIF TG_TABLE_NAME='curriculum_master_chapters' THEN
      SELECT o.curriculum_version_id INTO version_id FROM public.curriculum_master_units u
        JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE u.id=(entity->>'unit_id')::uuid;
    ELSE
      SELECT o.curriculum_version_id INTO version_id FROM public.curriculum_master_chapters ch
        JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id
        WHERE ch.id=(entity->>'chapter_id')::uuid;
    END IF;
    IF EXISTS(SELECT 1 FROM public.curriculum_release_manifests WHERE curriculum_version_id=version_id) THEN
      RAISE EXCEPTION 'CURRICULUM_RELEASE_IMMUTABLE: sealed hierarchy cannot change' USING ERRCODE='55000';
    END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_sealed_offering BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_offerings
  FOR EACH ROW EXECUTE FUNCTION public.guard_sealed_curriculum_hierarchy();
CREATE TRIGGER trg_guard_sealed_unit BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_master_units
  FOR EACH ROW EXECUTE FUNCTION public.guard_sealed_curriculum_hierarchy();
CREATE TRIGGER trg_guard_sealed_chapter BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_master_chapters
  FOR EACH ROW EXECUTE FUNCTION public.guard_sealed_curriculum_hierarchy();
CREATE TRIGGER trg_guard_sealed_lesson BEFORE INSERT OR UPDATE OR DELETE ON public.curriculum_master_lessons
  FOR EACH ROW EXECUTE FUNCTION public.guard_sealed_curriculum_hierarchy();

-- Atomic release publication freezes approved chapter candidates before the
-- version transitions to PUBLISHED. Legacy publication still requires PUBLISHED.
CREATE OR REPLACE FUNCTION public.assert_content_publication_consistency() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.content_documents d
    JOIN public.curriculum_master_chapters ch ON ch.id=d.master_chapter_id
    JOIN public.curriculum_master_units u ON u.id=ch.unit_id
    JOIN public.curriculum_offerings o ON o.id=u.offering_id
    JOIN public.curriculum_versions v ON v.id=o.curriculum_version_id
    WHERE d.id=NEW.content_document_id AND d.master_chapter_id=NEW.master_chapter_id
      AND d.revision=NEW.revision AND d.checksum=NEW.checksum AND d.status='published'
      AND o.curriculum_version_id=NEW.curriculum_version_id
      AND (v.status='PUBLISHED' OR (v.release_policy='PINNED' AND v.status='APPROVED'))
  ) THEN
    RAISE EXCEPTION 'CONTENT_PUBLICATION_INVALID: document must be frozen in the selected chapter and version' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE public.curriculum_release_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_release_chapters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.curriculum_release_manifests,public.curriculum_release_chapters FROM PUBLIC;
COMMIT;
