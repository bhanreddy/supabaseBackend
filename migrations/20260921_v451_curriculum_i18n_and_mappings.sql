-- ====================================================================
-- Migration: 20260921_v451_curriculum_i18n_and_mappings.sql
-- Description: Curriculum Multilingual Translations & Backward-Compatible Views
-- Risk Level: GREEN (Additive, views and translation table)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. CURRICULUM TRANSLATIONS (Multilingual Support)
CREATE TABLE IF NOT EXISTS public.curriculum_translations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID NOT NULL,
    language_code VARCHAR(10) NOT NULL,
    field_name VARCHAR(50) NOT NULL,
    translated_text TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_translation UNIQUE (entity_type, entity_id, language_code, field_name)
);

CREATE INDEX IF NOT EXISTS idx_curriculum_translations_lookup
ON public.curriculum_translations (entity_type, entity_id, language_code);


-- 2. BACKWARD-COMPATIBLE ADAPTER VIEW: CLASSES -> GRADES
-- Allows existing SchoolIMS reporting and student roster queries to resolve standardized grades
CREATE OR REPLACE VIEW public.v_curriculum_class_mapping AS
SELECT 
    c.id AS class_id,
    c.school_id,
    c.name AS class_name,
    c.code AS class_code,
    g.id AS grade_id,
    g.code AS grade_code,
    g.name AS grade_name,
    g.sequence AS grade_sequence
FROM public.classes c
LEFT JOIN public.grade g 
    ON (g.school_id = c.school_id OR g.school_id IS NULL)
    AND (
        UPPER(TRIM(c.code)) = UPPER(TRIM(g.code))
        OR UPPER(TRIM(c.name)) = UPPER(TRIM(g.name))
        OR (UPPER(c.name) LIKE '%' || UPPER(g.code) || '%')
    )
WHERE c.deleted_at IS NULL;


-- 3. BACKWARD-COMPATIBLE ADAPTER VIEW: LEGACY SUBJECTS -> CURRICULUM SUBJECTS
CREATE OR REPLACE VIEW public.v_curriculum_subject_mapping AS
SELECT 
    s.id AS legacy_subject_id,
    s.school_id,
    s.name AS legacy_subject_name,
    s.code AS legacy_subject_code,
    cs.id AS curriculum_subject_id,
    cs.code AS curriculum_subject_code,
    cs.name AS curriculum_subject_name,
    cs.subject_type
FROM public.subjects s
LEFT JOIN public.subject cs
    ON (cs.school_id = s.school_id OR cs.school_id IS NULL)
    AND (
        UPPER(TRIM(s.code)) = UPPER(TRIM(cs.code))
        OR UPPER(TRIM(s.name)) = UPPER(TRIM(cs.name))
    )
WHERE s.deleted_at IS NULL;


-- 4. TIMESTAMPS TRIGGERS
DROP TRIGGER IF EXISTS trg_curriculum_translations_updated ON public.curriculum_translations;
CREATE TRIGGER trg_curriculum_translations_updated
BEFORE UPDATE ON public.curriculum_translations
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

COMMIT;
