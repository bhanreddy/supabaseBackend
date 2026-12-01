-- ====================================================================
-- CURRICULUM IMPORT & SEED PIPELINE SCHEMA MIGRATION
-- Migration: 20260924_v457_curriculum_import_pipeline.sql
-- Adheres to: Mandatory School 1 Isolation & Educational Research Provenance
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. Import Run Auditing & Tracking (Strictly scoped to school_id = 1)
CREATE TABLE IF NOT EXISTS public.curriculum_import_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    package_key VARCHAR(128) NOT NULL,
    package_version VARCHAR(50) NOT NULL,
    package_checksum VARCHAR(64) NOT NULL,
    plan_fingerprint VARCHAR(64),
    curriculum_id UUID REFERENCES public.curricula(id) ON DELETE SET NULL,
    curriculum_version_id UUID REFERENCES public.curriculum_release_versions(id) ON DELETE SET NULL,
    mode VARCHAR(20) NOT NULL CHECK (mode IN ('preview', 'apply')),
    status VARCHAR(30) NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'rolled_back')),
    counts JSONB NOT NULL DEFAULT '{}'::jsonb,
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    errors JSONB NOT NULL DEFAULT '[]'::jsonb,
    actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    actor_email VARCHAR(255),
    idempotency_key VARCHAR(128),
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_import_school_id CHECK (school_id = 1)
);

CREATE INDEX IF NOT EXISTS idx_curr_import_runs_school_pkg ON public.curriculum_import_runs(school_id, package_key, package_version);
CREATE INDEX IF NOT EXISTS idx_curr_import_runs_idempotency ON public.curriculum_import_runs(school_id, idempotency_key);

-- 2. Educational Source Citations & Provenance
CREATE TABLE IF NOT EXISTS public.curriculum_entity_provenance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    entity_type VARCHAR(50) NOT NULL CHECK (entity_type IN ('curriculum', 'node', 'outcome', 'competency', 'lesson_plan', 'assessment', 'question', 'resource')),
    entity_id UUID NOT NULL,
    external_key VARCHAR(128) NOT NULL,
    source_key VARCHAR(128) NOT NULL,
    source_title VARCHAR(255) NOT NULL,
    publisher_or_author VARCHAR(255),
    url_or_identifier TEXT,
    locator VARCHAR(100),
    retrieval_date DATE,
    checksum VARCHAR(64),
    excerpt_or_note TEXT,
    provenance_type VARCHAR(30) NOT NULL DEFAULT 'sourced' CHECK (provenance_type IN ('sourced', 'inferred', 'illustrative')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_provenance_school_id CHECK (school_id = 1),
    CONSTRAINT uq_entity_provenance UNIQUE (curriculum_version_id, entity_type, entity_id, source_key)
);

CREATE INDEX IF NOT EXISTS idx_curr_provenance_entity ON public.curriculum_entity_provenance(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_curr_provenance_curriculum ON public.curriculum_entity_provenance(curriculum_id, curriculum_version_id);

-- 3. External Key to Entity UUID Mapping (For Idempotency & 3-Way Diff Drift Detection)
CREATE TABLE IF NOT EXISTS public.curriculum_import_entity_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    import_run_id UUID NOT NULL REFERENCES public.curriculum_import_runs(id) ON DELETE CASCADE,
    package_key VARCHAR(128) NOT NULL,
    package_version VARCHAR(50) NOT NULL,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    entity_type VARCHAR(50) NOT NULL CHECK (entity_type IN ('curriculum', 'node', 'outcome', 'competency', 'lesson_plan', 'assessment', 'question', 'resource')),
    external_key VARCHAR(128) NOT NULL,
    entity_id UUID NOT NULL,
    content_hash VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_mapping_school_id CHECK (school_id = 1),
    CONSTRAINT uq_import_entity_mapping UNIQUE (school_id, curriculum_version_id, entity_type, external_key)
);

CREATE INDEX IF NOT EXISTS idx_curr_mappings_lookup ON public.curriculum_import_entity_mappings(school_id, curriculum_version_id, entity_type, external_key);

COMMIT;
