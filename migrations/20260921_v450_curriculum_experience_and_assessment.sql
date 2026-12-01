-- ====================================================================
-- Migration: 20260921_v450_curriculum_experience_and_assessment.sql
-- Description: Learning Experience & Assessment Domain Architecture:
--              Activity, Assessment, Resource, and Junction Tables
-- Risk Level: GREEN (Additive, reusable instructional assets)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. ACTIVITY (Reusable Instructional Experiences)
CREATE TABLE IF NOT EXISTS public.activity (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    activity_type VARCHAR(50) NOT NULL
        CHECK (activity_type IN ('EXPERIMENT', 'GAME', 'DISCUSSION', 'ROLE_PLAY', 'PROJECT', 'HANDS_ON', 'OBSERVATION', 'GROUP_WORK', 'INDIVIDUAL_PRACTICE', 'OUTDOOR', 'AI_ASSISTED')),
    instructions TEXT NOT NULL,
    estimated_minutes INTEGER NOT NULL DEFAULT 20 CHECK (estimated_minutes > 0),
    group_size_min INTEGER NOT NULL DEFAULT 1 CHECK (group_size_min >= 1),
    group_size_max INTEGER NOT NULL DEFAULT 1 CHECK (group_size_max >= group_size_min),
    materials_required JSONB NOT NULL DEFAULT '[]'::jsonb,
    teacher_role TEXT,
    student_role TEXT,
    expected_output TEXT,
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_activity_school_type
ON public.activity (school_id, activity_type)
WHERE deleted_at IS NULL;


-- 2. ASSESSMENT (Instructional Competency Assessments)
CREATE TABLE IF NOT EXISTS public.assessment (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    assessment_type VARCHAR(50) NOT NULL
        CHECK (assessment_type IN ('DIAGNOSTIC', 'FORMATIVE', 'SUMMATIVE', 'PRACTICE', 'QUIZ', 'WORKSHEET', 'PROJECT', 'OBSERVATION', 'ORAL', 'PRACTICAL', 'AI_GENERATED')),
    scope_type VARCHAR(30) NOT NULL DEFAULT 'LESSON'
        CHECK (scope_type IN ('LESSON', 'CHAPTER', 'UNIT', 'TERM', 'ANNUAL')),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    total_marks NUMERIC(6,2) CHECK (total_marks IS NULL OR total_marks >= 0),
    duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes > 0),
    grading_method VARCHAR(30) NOT NULL DEFAULT 'MARKS'
        CHECK (grading_method IN ('MARKS', 'RUBRIC', 'PASS_FAIL', 'PERCENTAGE', 'GRADE_POINT')),
    is_competency_based BOOLEAN NOT NULL DEFAULT true,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_assessment_school_type
ON public.assessment (school_id, assessment_type, scope_type)
WHERE deleted_at IS NULL;


-- 3. RESOURCE (Pedagogical Media, Worksheets, Guides)
CREATE TABLE IF NOT EXISTS public.resource (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    resource_type VARCHAR(50) NOT NULL
        CHECK (resource_type IN ('VIDEO', 'PDF', 'WORKSHEET', 'FLASHCARD', 'IMAGE', 'AUDIO', 'SIMULATION', 'PRESENTATION', 'TEACHER_GUIDE', 'STUDENT_HANDOUT', 'QUESTION_BANK', 'INTERACTIVE')),
    storage_provider VARCHAR(50) NOT NULL DEFAULT 'GCS'
        CHECK (storage_provider IN ('GCS', 'SUPABASE_STORAGE', 'EXTERNAL_URL', 'EMBED')),
    storage_path TEXT,
    external_url TEXT,
    language_code VARCHAR(10) NOT NULL DEFAULT 'en',
    mime_type VARCHAR(100),
    file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
    duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_resource_school_type
ON public.resource (school_id, resource_type, language_code)
WHERE deleted_at IS NULL;


-- 4. JUNCTION TABLES

-- Lesson -> Activity
CREATE TABLE IF NOT EXISTS public.lesson_activity (
    lesson_id UUID NOT NULL REFERENCES public.lesson(id) ON DELETE CASCADE,
    activity_id UUID NOT NULL REFERENCES public.activity(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    estimated_minutes INTEGER CHECK (estimated_minutes IS NULL OR estimated_minutes > 0),
    is_mandatory BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (lesson_id, activity_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_activity_seq
ON public.lesson_activity (lesson_id, sequence);

-- Lesson -> Assessment
CREATE TABLE IF NOT EXISTS public.lesson_assessment (
    lesson_id UUID NOT NULL REFERENCES public.lesson(id) ON DELETE CASCADE,
    assessment_id UUID NOT NULL REFERENCES public.assessment(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    is_mandatory BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (lesson_id, assessment_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_assessment_seq
ON public.lesson_assessment (lesson_id, sequence);

-- Lesson -> Resource
CREATE TABLE IF NOT EXISTS public.lesson_resource (
    lesson_id UUID NOT NULL REFERENCES public.lesson(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES public.resource(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    is_required BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (lesson_id, resource_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_resource_seq
ON public.lesson_resource (lesson_id, sequence);

-- Activity -> Resource
CREATE TABLE IF NOT EXISTS public.activity_resource (
    activity_id UUID NOT NULL REFERENCES public.activity(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES public.resource(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (activity_id, resource_id)
);

-- Assessment -> Resource
CREATE TABLE IF NOT EXISTS public.assessment_resource (
    assessment_id UUID NOT NULL REFERENCES public.assessment(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES public.resource(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (assessment_id, resource_id)
);

-- Assessment -> Objective
CREATE TABLE IF NOT EXISTS public.assessment_objective (
    assessment_id UUID NOT NULL REFERENCES public.assessment(id) ON DELETE CASCADE,
    objective_id UUID NOT NULL REFERENCES public.objective(id) ON DELETE RESTRICT,
    weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (weight >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (assessment_id, objective_id)
);

CREATE INDEX IF NOT EXISTS idx_assessment_obj_obj
ON public.assessment_objective (objective_id);

-- Assessment -> Competency
CREATE TABLE IF NOT EXISTS public.assessment_competency (
    assessment_id UUID NOT NULL REFERENCES public.assessment(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competency(id) ON DELETE RESTRICT,
    weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (weight >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (assessment_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_assessment_comp_comp
ON public.assessment_competency (competency_id);


-- 5. TIMESTAMPS TRIGGERS
DROP TRIGGER IF EXISTS trg_activity_updated ON public.activity;
CREATE TRIGGER trg_activity_updated
BEFORE UPDATE ON public.activity
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_assessment_updated ON public.assessment;
CREATE TRIGGER trg_assessment_updated
BEFORE UPDATE ON public.assessment
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_resource_updated ON public.resource;
CREATE TRIGGER trg_resource_updated
BEFORE UPDATE ON public.resource
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

COMMIT;
