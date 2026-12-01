-- ====================================================================
-- Migration: 20260921_v448_curriculum_content_hierarchy.sql
-- Description: Content Hierarchy Domain Architecture:
--              Unit, Chapter, Lesson
-- Risk Level: GREEN (Additive, isolated hierarchy tables)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. UNIT (Major Thematic / Subject Division)
CREATE TABLE IF NOT EXISTS public.unit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    grade_subject_id UUID NOT NULL REFERENCES public.grade_subject(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 0 CHECK (estimated_periods >= 0),
    estimated_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_sequence
ON public.unit (grade_subject_id, sequence)
WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_code
ON public.unit (grade_subject_id, code)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_unit_lookup
ON public.unit (grade_subject_id, sequence)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_unit_school
ON public.unit (school_id, status)
WHERE deleted_at IS NULL;


-- 2. CHAPTER (Structured Topic / Instructional Module)
CREATE TABLE IF NOT EXISTS public.chapter (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    unit_id UUID NOT NULL REFERENCES public.unit(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 1 CHECK (estimated_periods >= 0),
    estimated_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_chapter_sequence
ON public.chapter (unit_id, sequence)
WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_chapter_code
ON public.chapter (unit_id, code)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chapter_lookup
ON public.chapter (unit_id, sequence)
WHERE deleted_at IS NULL;


-- 3. LESSON (Granular Instructional Unit)
CREATE TABLE IF NOT EXISTS public.lesson (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chapter_id UUID NOT NULL REFERENCES public.chapter(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    lesson_type VARCHAR(30) NOT NULL DEFAULT 'THEORY'
        CHECK (lesson_type IN ('THEORY', 'PRACTICAL', 'LAB', 'ACTIVITY', 'REVISION', 'ASSESSMENT', 'PROJECT', 'DISCUSSION')),
    estimated_minutes INTEGER NOT NULL DEFAULT 45 CHECK (estimated_minutes > 0),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    teacher_guidance TEXT,
    student_summary TEXT,
    prerequisite_notes TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_lesson_sequence
ON public.lesson (chapter_id, sequence)
WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_lesson_code
ON public.lesson (chapter_id, code)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_lesson_lookup
ON public.lesson (chapter_id, sequence)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_lesson_type_difficulty
ON public.lesson (lesson_type, difficulty_level)
WHERE deleted_at IS NULL;


-- 4. TIMESTAMPS TRIGGERS
DROP TRIGGER IF EXISTS trg_unit_updated ON public.unit;
CREATE TRIGGER trg_unit_updated
BEFORE UPDATE ON public.unit
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_chapter_updated ON public.chapter;
CREATE TRIGGER trg_chapter_updated
BEFORE UPDATE ON public.chapter
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_lesson_updated ON public.lesson;
CREATE TRIGGER trg_lesson_updated
BEFORE UPDATE ON public.lesson
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

COMMIT;
