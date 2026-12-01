-- ====================================================================
-- Migration: 20260921_v447_curriculum_core.sql
-- Description: Core Curriculum Domain Architecture:
--              Curriculum, CurriculumVersion, Grade, Subject, GradeSubject
-- Risk Level: GREEN (Additive, no destructive modifications)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. CURRICULUM (Root Framework / Board Definition)
-- Supports both NexSyrus Global Master (school_id IS NULL) and School Overrides (school_id IS NOT NULL)
CREATE TABLE IF NOT EXISTS public.curriculum (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    curriculum_type VARCHAR(30) NOT NULL DEFAULT 'MASTER'
        CHECK (curriculum_type IN ('MASTER', 'SCHOOL_CUSTOM', 'DERIVED', 'EXPERIMENTAL', 'ARCHIVED')),
    board_or_framework VARCHAR(100),
    default_language VARCHAR(10) NOT NULL DEFAULT 'en',
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

-- Uniqueness: Global curriculum code must be unique among globals; tenant curriculum code unique per school
CREATE UNIQUE INDEX IF NOT EXISTS uq_curriculum_global_code
ON public.curriculum (code)
WHERE school_id IS NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_curriculum_school_code
ON public.curriculum (school_id, code)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_curriculum_school_status
ON public.curriculum (school_id, status)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_curriculum_board
ON public.curriculum (board_or_framework, status)
WHERE deleted_at IS NULL;


-- 2. CURRICULUM VERSION
-- Immutable once PUBLISHED to guarantee historical student and lesson integrity
CREATE TABLE IF NOT EXISTS public.curriculum_version (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_id UUID NOT NULL REFERENCES public.curriculum(id) ON DELETE RESTRICT,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    version_label VARCHAR(50) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'REVIEW', 'APPROVED', 'PUBLISHED', 'RETIRED')),
    effective_from DATE,
    effective_to DATE,
    published_at TIMESTAMPTZ,
    created_from_version_id UUID REFERENCES public.curriculum_version(id) ON DELETE SET NULL,
    change_summary TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT chk_curriculum_version_dates CHECK (
        effective_to IS NULL OR effective_from IS NULL OR effective_from <= effective_to
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_curriculum_version_number
ON public.curriculum_version (curriculum_id, version_number)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_curriculum_version_lookup
ON public.curriculum_version (curriculum_id, status)
WHERE deleted_at IS NULL;


-- 3. GRADE (Reusable Educational Level Nursery through Grade 12)
CREATE TABLE IF NOT EXISTS public.grade (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(100) NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    description TEXT,
    typical_age_min NUMERIC(3,1) CHECK (typical_age_min IS NULL OR typical_age_min >= 0),
    typical_age_max NUMERIC(3,1) CHECK (typical_age_max IS NULL OR typical_age_max >= 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT chk_grade_age_range CHECK (
        typical_age_max IS NULL OR typical_age_min IS NULL OR typical_age_min <= typical_age_max
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_grade_global_code
ON public.grade (code)
WHERE school_id IS NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_grade_school_code
ON public.grade (school_id, code)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_grade_order
ON public.grade (school_id, sequence)
WHERE deleted_at IS NULL;


-- 4. SUBJECT (Reusable Academic Subject Definition)
CREATE TABLE IF NOT EXISTS public.subject (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(100) NOT NULL,
    description TEXT,
    subject_type VARCHAR(30) NOT NULL DEFAULT 'CORE'
        CHECK (subject_type IN ('CORE', 'ELECTIVE', 'CO_CURRICULAR', 'LANGUAGE', 'VOCATIONAL', 'FOUNDATIONAL')),
    icon_key VARCHAR(100),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_subject_global_code
ON public.subject (code)
WHERE school_id IS NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_subject_school_code
ON public.subject (school_id, code)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_subject_school_type
ON public.subject (school_id, subject_type)
WHERE deleted_at IS NULL;


-- 5. GRADE_SUBJECT (Curriculum Offering: Grade + Subject under a Curriculum Version)
CREATE TABLE IF NOT EXISTS public.grade_subject (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_version(id) ON DELETE RESTRICT,
    grade_id UUID NOT NULL REFERENCES public.grade(id) ON DELETE RESTRICT,
    subject_id UUID NOT NULL REFERENCES public.subject(id) ON DELETE RESTRICT,
    academic_year_id UUID REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    term_id UUID REFERENCES public.academic_terms(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    weekly_periods INTEGER NOT NULL DEFAULT 5 CHECK (weekly_periods >= 0),
    estimated_total_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_total_minutes >= 0),
    credit_units NUMERIC(4,2) NOT NULL DEFAULT 1.00 CHECK (credit_units >= 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

-- Unique constraint: Global master offering
CREATE UNIQUE INDEX IF NOT EXISTS uq_grade_subject_global
ON public.grade_subject (curriculum_version_id, grade_id, subject_id)
WHERE school_id IS NULL AND academic_year_id IS NULL AND term_id IS NULL AND deleted_at IS NULL;

-- Unique constraint: School-scoped offering with optional year/term
CREATE UNIQUE INDEX IF NOT EXISTS uq_grade_subject_school
ON public.grade_subject (
    school_id, 
    curriculum_version_id, 
    grade_id, 
    subject_id, 
    COALESCE(academic_year_id, '00000000-0000-0000-0000-000000000000'::uuid), 
    COALESCE(term_id, '00000000-0000-0000-0000-000000000000'::uuid)
)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_grade_subject_version_grade
ON public.grade_subject (curriculum_version_id, grade_id, sequence)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_grade_subject_school_lookup
ON public.grade_subject (school_id, grade_id, subject_id)
WHERE deleted_at IS NULL;


-- 6. IMMUTABILITY TRIGGER FOR PUBLISHED CURRICULUM VERSIONS
CREATE OR REPLACE FUNCTION public.check_curriculum_version_immutability()
RETURNS TRIGGER AS $$
BEGIN
    -- Once a version is PUBLISHED, its content identity cannot be modified
    IF OLD.status = 'PUBLISHED' THEN
        -- Allow changing status to RETIRED only
        IF NEW.status NOT IN ('PUBLISHED', 'RETIRED') THEN
            RAISE EXCEPTION 'Published curriculum version % cannot be transitioned to % status', OLD.id, NEW.status;
        END IF;

        -- Disallow altering foundational structural identifiers
        IF OLD.version_number != NEW.version_number OR OLD.curriculum_id != NEW.curriculum_id THEN
            RAISE EXCEPTION 'Published curriculum version % is immutable and cannot alter version_number or curriculum_id', OLD.id;
        END IF;
    END IF;

    -- If transitioning to PUBLISHED, record published_at timestamp
    IF NEW.status = 'PUBLISHED' AND (OLD.status IS NULL OR OLD.status != 'PUBLISHED') THEN
        NEW.published_at = COALESCE(NEW.published_at, now());
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_curriculum_version_immutability ON public.curriculum_version;
CREATE TRIGGER trg_curriculum_version_immutability
BEFORE UPDATE ON public.curriculum_version
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_version_immutability();


-- 7. TIMESTAMPS TRIGGERS
DROP TRIGGER IF EXISTS trg_curriculum_updated ON public.curriculum;
CREATE TRIGGER trg_curriculum_updated
BEFORE UPDATE ON public.curriculum
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_curriculum_version_updated ON public.curriculum_version;
CREATE TRIGGER trg_curriculum_version_updated
BEFORE UPDATE ON public.curriculum_version
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_grade_updated ON public.grade;
CREATE TRIGGER trg_grade_updated
BEFORE UPDATE ON public.grade
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_subject_updated ON public.subject;
CREATE TRIGGER trg_subject_updated
BEFORE UPDATE ON public.subject
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_grade_subject_updated ON public.grade_subject;
CREATE TRIGGER trg_grade_subject_updated
BEFORE UPDATE ON public.grade_subject
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

COMMIT;
