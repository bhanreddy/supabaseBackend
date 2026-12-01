-- ====================================================================
-- Migration: 20260921_v449_curriculum_learning_outcomes.sql
-- Description: Learning Outcomes Domain Architecture:
--              Objective, Competency, LessonObjective,
--              LessonCompetency, ObjectiveCompetency
-- Risk Level: GREEN (Additive, outcome and competency structures)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. OBJECTIVE (Measurable Learning Outcomes)
CREATE TABLE IF NOT EXISTS public.objective (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    statement TEXT NOT NULL,
    domain VARCHAR(50) NOT NULL DEFAULT 'COGNITIVE'
        CHECK (domain IN ('COGNITIVE', 'AFFECTIVE', 'PSYCHOMOTOR', 'SOCIO_EMOTIONAL')),
    bloom_level VARCHAR(30) NOT NULL DEFAULT 'UNDERSTAND'
        CHECK (bloom_level IN ('REMEMBER', 'UNDERSTAND', 'APPLY', 'ANALYZE', 'EVALUATE', 'CREATE')),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    is_measurable BOOLEAN NOT NULL DEFAULT true,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_objective_global_code
ON public.objective (code)
WHERE school_id IS NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_objective_school_code
ON public.objective (school_id, code)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_objective_domain_bloom
ON public.objective (domain, bloom_level)
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_objective_school
ON public.objective (school_id, status)
WHERE deleted_at IS NULL;


-- 2. COMPETENCY (Longitudinal Skills & Capabilities)
CREATE TABLE IF NOT EXISTS public.competency (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(150) NOT NULL,
    description TEXT,
    domain VARCHAR(50) NOT NULL DEFAULT 'COGNITIVE',
    progression_stage VARCHAR(30) NOT NULL DEFAULT 'DEVELOPING'
        CHECK (progression_stage IN ('FOUNDATIONAL', 'EMERGING', 'DEVELOPING', 'PROFICIENT', 'ADVANCED')),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_competency_global_code
ON public.competency (code)
WHERE school_id IS NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_competency_school_code
ON public.competency (school_id, code)
WHERE school_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_competency_stage
ON public.competency (progression_stage, domain)
WHERE deleted_at IS NULL;


-- 3. OBJECTIVE_COMPETENCY (Matrix mapping granular objectives to broader competencies)
CREATE TABLE IF NOT EXISTS public.objective_competency (
    objective_id UUID NOT NULL REFERENCES public.objective(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competency(id) ON DELETE RESTRICT,
    contribution_weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (contribution_weight >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (objective_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_obj_comp_competency
ON public.objective_competency (competency_id);


-- 4. LESSON_OBJECTIVE (Lesson -> Learning Outcome Link)
CREATE TABLE IF NOT EXISTS public.lesson_objective (
    lesson_id UUID NOT NULL REFERENCES public.lesson(id) ON DELETE CASCADE,
    objective_id UUID NOT NULL REFERENCES public.objective(id) ON DELETE RESTRICT,
    priority VARCHAR(20) NOT NULL DEFAULT 'NORMAL'
        CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'CRITICAL')),
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    expected_mastery_percentage NUMERIC(5,2) NOT NULL DEFAULT 80.00
        CHECK (expected_mastery_percentage BETWEEN 0 AND 100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (lesson_id, objective_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_objective_obj
ON public.lesson_objective (objective_id);

CREATE INDEX IF NOT EXISTS idx_lesson_objective_seq
ON public.lesson_objective (lesson_id, sequence);


-- 5. LESSON_COMPETENCY (Lesson -> Competency Link)
CREATE TABLE IF NOT EXISTS public.lesson_competency (
    lesson_id UUID NOT NULL REFERENCES public.lesson(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competency(id) ON DELETE RESTRICT,
    contribution_weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (contribution_weight >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (lesson_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_competency_comp
ON public.lesson_competency (competency_id);


-- 6. TIMESTAMPS TRIGGERS
DROP TRIGGER IF EXISTS trg_objective_updated ON public.objective;
CREATE TRIGGER trg_objective_updated
BEFORE UPDATE ON public.objective
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

DROP TRIGGER IF EXISTS trg_competency_updated ON public.competency;
CREATE TRIGGER trg_competency_updated
BEFORE UPDATE ON public.competency
FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

COMMIT;
