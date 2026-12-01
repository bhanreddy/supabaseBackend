-- Forward-safe curriculum content revisions and workforce actor repair.
-- Does not alter SchoolIMS operational routes, planner rows, or tenant data.
-- Aborts when the v454 master tables or internal_users are absent.
-- Rollback is safe only before workforce review/publication rows exist. Check
-- the three actor columns for NULL before restoring their original NOT NULL.
-- A populated deployment should roll back application routes, retaining data.
-- Empty-installation rollback (manual):
--   ALTER TABLE public.curriculum_publications DROP CONSTRAINT IF EXISTS ck_curriculum_publication_one_actor;
--   ALTER TABLE public.curriculum_reviews DROP CONSTRAINT IF EXISTS ck_curriculum_review_one_actor;
--   ALTER TABLE public.curriculum_review_comments DROP CONSTRAINT IF EXISTS ck_curriculum_review_comment_one_actor;
--   DROP INDEX IF EXISTS public.uq_curriculum_review_internal_actor;
--   ALTER TABLE public.curriculum_publications ALTER COLUMN published_by SET NOT NULL;
--   ALTER TABLE public.curriculum_reviews ALTER COLUMN reviewer_id SET NOT NULL;
--   ALTER TABLE public.curriculum_review_comments ALTER COLUMN created_by SET NOT NULL;
--   ALTER TABLE public.curriculum_topics DROP COLUMN IF EXISTS source_master_lesson_id;
--   ALTER TABLE public.curriculum_audit_logs DROP COLUMN IF EXISTS actor_internal_user_id;
--   ALTER TABLE public.curriculum_versions DROP COLUMN IF EXISTS submitted_by_internal_user_id;
--   ALTER TABLE public.curriculum_versions DROP COLUMN IF EXISTS approved_by_internal_user_id;
--   ALTER TABLE public.curriculum_versions DROP COLUMN IF EXISTS published_by_internal_user_id;
--   ALTER TABLE public.curriculum_review_comments DROP COLUMN IF EXISTS created_by_internal_user_id;
--   ALTER TABLE public.curriculum_review_comments DROP COLUMN IF EXISTS resolved_by_internal_user_id;
--   ALTER TABLE public.curriculum_reviews DROP COLUMN IF EXISTS reviewer_internal_user_id;
--   ALTER TABLE public.curriculum_publications DROP COLUMN IF EXISTS published_by_internal_user_id;
--   DROP TABLE IF EXISTS public.curriculum_platform_outbox;
--   DROP TABLE IF EXISTS public.content_document_publications;
--   DROP TABLE IF EXISTS public.content_documents;
--   DROP FUNCTION IF EXISTS public.freeze_content_document();
--   DROP FUNCTION IF EXISTS public.freeze_content_document_publication();
--   DROP FUNCTION IF EXISTS public.assert_content_publication_consistency();

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

DO $$
BEGIN
    IF to_regclass('public.curriculum_master_chapters') IS NULL
       OR to_regclass('public.curriculum_versions') IS NULL
       OR to_regclass('public.curriculum_audit_logs') IS NULL
       OR to_regclass('public.internal_users') IS NULL THEN
        RAISE EXCEPTION 'CONTENT_DOCUMENT_MIGRATION_ABORTED: v454 master tables or internal_users are not present'
            USING ERRCODE = '55000';
    END IF;
END $$;

CREATE TABLE public.content_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    master_chapter_id UUID NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
    revision INTEGER NOT NULL CHECK (revision > 0),
    status TEXT NOT NULL CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'superseded')),
    scope TEXT NOT NULL DEFAULT 'platform' CHECK (scope = 'platform'),
    document JSONB NOT NULL,
    checksum CHAR(64) NOT NULL,
    created_by_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_content_document_revision UNIQUE (master_chapter_id, revision),
    CONSTRAINT uq_content_document_publication_identity UNIQUE (id, master_chapter_id, revision, checksum)
);

CREATE UNIQUE INDEX uq_content_document_open_revision
    ON public.content_documents (master_chapter_id)
    WHERE status IN ('draft', 'in_review', 'approved');

CREATE INDEX idx_content_documents_chapter
    ON public.content_documents (master_chapter_id, revision DESC);

CREATE TABLE public.content_document_publications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    master_chapter_id UUID NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
    content_document_id UUID NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    checksum CHAR(64) NOT NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_by_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
    is_current BOOLEAN NOT NULL DEFAULT true,
    superseded_at TIMESTAMPTZ,
    CONSTRAINT fk_content_publication_document_identity
        FOREIGN KEY (content_document_id, master_chapter_id, revision, checksum)
        REFERENCES public.content_documents(id, master_chapter_id, revision, checksum) ON DELETE RESTRICT,
    CONSTRAINT ck_content_publication_current_time
        CHECK ((is_current AND superseded_at IS NULL) OR (NOT is_current AND superseded_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_content_publication_current
    ON public.content_document_publications (curriculum_version_id, master_chapter_id)
    WHERE is_current;

CREATE INDEX idx_content_publication_chapter
    ON public.content_document_publications (master_chapter_id, published_at DESC);

CREATE OR REPLACE FUNCTION public.assert_content_publication_consistency()
RETURNS TRIGGER AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM public.content_documents d
        JOIN public.curriculum_master_chapters ch ON ch.id = d.master_chapter_id
        JOIN public.curriculum_master_units u ON u.id = ch.unit_id
        JOIN public.curriculum_offerings o ON o.id = u.offering_id
        JOIN public.curriculum_versions v ON v.id = o.curriculum_version_id AND v.status = 'PUBLISHED'
        WHERE d.id = NEW.content_document_id
          AND d.master_chapter_id = NEW.master_chapter_id
          AND d.revision = NEW.revision
          AND d.checksum = NEW.checksum
          AND d.status = 'published'
          AND o.curriculum_version_id = NEW.curriculum_version_id
    ) THEN
        RAISE EXCEPTION 'CONTENT_PUBLICATION_INVALID: document must be published in the selected chapter and version'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_assert_content_publication_consistency
BEFORE INSERT ON public.content_document_publications
FOR EACH ROW EXECUTE FUNCTION public.assert_content_publication_consistency();

CREATE TABLE public.curriculum_platform_outbox (
    id BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(128) NOT NULL UNIQUE,
    event_name VARCHAR(64) NOT NULL CHECK (event_name = 'curriculum.chapter.published'),
    event_version INTEGER NOT NULL DEFAULT 1,
    event_data JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at TIMESTAMPTZ
);

CREATE INDEX idx_curriculum_platform_outbox_pending
    ON public.curriculum_platform_outbox (status, next_retry_at ASC)
    WHERE status = 'PENDING';

ALTER TABLE public.content_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_document_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_platform_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.content_documents, public.content_document_publications, public.curriculum_platform_outbox FROM PUBLIC;

ALTER TABLE public.curriculum_audit_logs
    ADD COLUMN IF NOT EXISTS actor_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

ALTER TABLE public.curriculum_versions
    ADD COLUMN IF NOT EXISTS submitted_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS approved_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS published_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

ALTER TABLE public.curriculum_publications
    ADD COLUMN IF NOT EXISTS published_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

ALTER TABLE public.curriculum_publications
    ALTER COLUMN published_by DROP NOT NULL;

ALTER TABLE public.curriculum_publications
    ADD CONSTRAINT ck_curriculum_publication_one_actor
    CHECK ((published_by IS NOT NULL) <> (published_by_internal_user_id IS NOT NULL)) NOT VALID;

ALTER TABLE public.curriculum_publications
    VALIDATE CONSTRAINT ck_curriculum_publication_one_actor;

ALTER TABLE public.curriculum_reviews
    ADD COLUMN IF NOT EXISTS reviewer_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

ALTER TABLE public.curriculum_reviews
    ALTER COLUMN reviewer_id DROP NOT NULL;

ALTER TABLE public.curriculum_reviews
    ADD CONSTRAINT ck_curriculum_review_one_actor
    CHECK ((reviewer_id IS NOT NULL) <> (reviewer_internal_user_id IS NOT NULL)) NOT VALID;

ALTER TABLE public.curriculum_reviews
    VALIDATE CONSTRAINT ck_curriculum_review_one_actor;

CREATE UNIQUE INDEX uq_curriculum_review_internal_actor
    ON public.curriculum_reviews (curriculum_version_id, review_type, reviewer_internal_user_id)
    WHERE reviewer_internal_user_id IS NOT NULL;

ALTER TABLE public.curriculum_review_comments
    ADD COLUMN IF NOT EXISTS created_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS resolved_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

ALTER TABLE public.curriculum_review_comments
    ALTER COLUMN created_by DROP NOT NULL;

ALTER TABLE public.curriculum_review_comments
    ADD CONSTRAINT ck_curriculum_review_comment_one_actor
    CHECK ((created_by IS NOT NULL) <> (created_by_internal_user_id IS NOT NULL)) NOT VALID;

ALTER TABLE public.curriculum_review_comments
    VALIDATE CONSTRAINT ck_curriculum_review_comment_one_actor;

DO $$
BEGIN
    IF to_regclass('public.curriculum_topics') IS NOT NULL
       AND to_regclass('public.curriculum_master_lessons') IS NOT NULL THEN
        ALTER TABLE public.curriculum_topics
            ADD COLUMN IF NOT EXISTS source_master_lesson_id UUID
            REFERENCES public.curriculum_master_lessons(id) ON DELETE SET NULL;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.freeze_content_document()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status IN ('published', 'superseded') THEN
            RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: published curriculum content cannot be deleted'
                USING ERRCODE = '55000';
        END IF;
        RETURN OLD;
    END IF;
    IF OLD.status IN ('published', 'superseded') THEN
        IF NEW.document IS DISTINCT FROM OLD.document
           OR NEW.checksum IS DISTINCT FROM OLD.checksum
           OR NEW.revision IS DISTINCT FROM OLD.revision
           OR NEW.master_chapter_id IS DISTINCT FROM OLD.master_chapter_id
           OR NEW.scope IS DISTINCT FROM OLD.scope
           OR NEW.id IS DISTINCT FROM OLD.id
           OR NEW.created_by_internal_user_id IS DISTINCT FROM OLD.created_by_internal_user_id
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: published curriculum content cannot change'
                USING ERRCODE = '55000';
        END IF;
        IF OLD.status = 'superseded' AND NEW.status IS DISTINCT FROM OLD.status THEN
            RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: superseded revision cannot change status'
                USING ERRCODE = '55000';
        END IF;
        IF OLD.status = 'published' AND NEW.status NOT IN ('published', 'superseded') THEN
            RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: published revision can only be superseded'
                USING ERRCODE = '55000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_freeze_content_document ON public.content_documents;
CREATE TRIGGER trg_freeze_content_document
BEFORE UPDATE OR DELETE ON public.content_documents
FOR EACH ROW EXECUTE FUNCTION public.freeze_content_document();

CREATE OR REPLACE FUNCTION public.freeze_content_document_publication()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'CONTENT_PUBLICATION_IMMUTABLE: publication history cannot be deleted'
            USING ERRCODE = '55000';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.published_at IS DISTINCT FROM OLD.published_at
       OR NEW.revision IS DISTINCT FROM OLD.revision
       OR NEW.checksum IS DISTINCT FROM OLD.checksum
       OR NEW.content_document_id IS DISTINCT FROM OLD.content_document_id
       OR NEW.curriculum_version_id IS DISTINCT FROM OLD.curriculum_version_id
       OR NEW.master_chapter_id IS DISTINCT FROM OLD.master_chapter_id
       OR NEW.published_by_internal_user_id IS DISTINCT FROM OLD.published_by_internal_user_id THEN
        RAISE EXCEPTION 'CONTENT_PUBLICATION_IMMUTABLE: publication identity cannot change'
            USING ERRCODE = '55000';
    END IF;
    IF OLD.is_current = false AND NEW.is_current = true THEN
        RAISE EXCEPTION 'CONTENT_PUBLICATION_IMMUTABLE: a superseded pointer cannot become current'
            USING ERRCODE = '55000';
    END IF;
    IF OLD.is_current = false AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
        RAISE EXCEPTION 'CONTENT_PUBLICATION_IMMUTABLE: supersession timestamp cannot change'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_freeze_content_document_publication ON public.content_document_publications;
CREATE TRIGGER trg_freeze_content_document_publication
BEFORE UPDATE OR DELETE ON public.content_document_publications
FOR EACH ROW EXECUTE FUNCTION public.freeze_content_document_publication();

COMMIT;
