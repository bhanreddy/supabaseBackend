-- Expand-only authoring safeguards. Requires the Phase 1 migration.
-- Rollback application exposure first; retain checkpoints and receipts after use.
BEGIN;
SET lock_timeout = '5s';
SET statement_timeout = '5min';
DO $$ BEGIN
  IF to_regclass('public.content_documents') IS NULL THEN
    RAISE EXCEPTION 'NEXMAXX_PREREQUISITE_MISSING: apply content document migration first';
  END IF;
END $$;

ALTER TABLE public.content_documents
  ADD COLUMN edit_version INTEGER NOT NULL DEFAULT 1 CHECK (edit_version > 0),
  ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version > 0),
  ADD COLUMN updated_by_internal_user_id UUID REFERENCES public.internal_users(id) ON DELETE RESTRICT;

CREATE TABLE public.content_document_edits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_document_id UUID NOT NULL REFERENCES public.content_documents(id) ON DELETE RESTRICT,
  edit_version INTEGER NOT NULL CHECK (edit_version > 0),
  document JSONB NOT NULL,
  checksum CHAR(64) NOT NULL,
  actor_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
  request_id VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (content_document_id, edit_version)
);
-- Preserve the last known state when expanding an existing installation.
INSERT INTO public.content_document_edits (content_document_id,edit_version,document,checksum,actor_internal_user_id)
SELECT id,edit_version,document,checksum,created_by_internal_user_id FROM public.content_documents;

CREATE TABLE public.curriculum_authoring_requests (
  actor_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
  operation VARCHAR(64) NOT NULL,
  request_key VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_internal_user_id, operation, request_key)
);
CREATE INDEX idx_curriculum_authoring_requests_created ON public.curriculum_authoring_requests(created_at);

CREATE TABLE public.chapter_edit_leases (
  master_chapter_id UUID NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
  actor_internal_user_id UUID NOT NULL REFERENCES public.internal_users(id) ON DELETE RESTRICT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(master_chapter_id,actor_internal_user_id),
  CHECK(expires_at > last_seen_at)
);
CREATE INDEX idx_chapter_edit_leases_expiry ON public.chapter_edit_leases(expires_at);

CREATE OR REPLACE FUNCTION public.freeze_content_document() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('published','superseded') THEN
      RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: published content cannot be deleted' USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IN ('published','superseded') THEN
    IF (to_jsonb(NEW) - 'status' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'updated_at')
       OR (OLD.status='superseded' AND NEW.status IS DISTINCT FROM OLD.status)
       OR (OLD.status='published' AND NEW.status NOT IN ('published','superseded')) THEN
      RAISE EXCEPTION 'CONTENT_DOCUMENT_IMMUTABLE: published content cannot change' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION public.freeze_content_document_edit() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'CONTENT_CHECKPOINT_IMMUTABLE: recovery history cannot be changed' USING ERRCODE='55000';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_freeze_content_document_edit BEFORE UPDATE OR DELETE ON public.content_document_edits
FOR EACH ROW EXECUTE FUNCTION public.freeze_content_document_edit();

-- Older API instances that omit edit generations must fail rather than silently
-- overwriting drafts while new instances enforce compare-and-swap tokens.
CREATE FUNCTION public.assert_content_edit_generation() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IN ('published','superseded') THEN RETURN NEW; END IF;
  IF NEW.document IS DISTINCT FROM OLD.document OR NEW.checksum IS DISTINCT FROM OLD.checksum THEN
    IF OLD.status<>'draft' OR NEW.edit_version<>OLD.edit_version+1 THEN
      RAISE EXCEPTION 'CONTENT_EDIT_PRECONDITION_REQUIRED: update content through the current authoring API' USING ERRCODE='55000';
    END IF;
  ELSIF NEW.edit_version IS DISTINCT FROM OLD.edit_version THEN
    RAISE EXCEPTION 'CONTENT_EDIT_PRECONDITION_REQUIRED: an edit generation requires a content change' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_assert_content_edit_generation BEFORE UPDATE ON public.content_documents
FOR EACH ROW EXECUTE FUNCTION public.assert_content_edit_generation();

ALTER TABLE public.content_document_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_authoring_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter_edit_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.content_document_edits,public.curriculum_authoring_requests,public.chapter_edit_leases FROM PUBLIC;
COMMIT;
