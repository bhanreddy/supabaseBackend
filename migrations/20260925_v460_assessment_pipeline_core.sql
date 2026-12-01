-- ====================================================================
-- NEXSYRUS ASSESSMENT PIPELINE CORE MIGRATION
-- Migration: 20260925_v460_assessment_pipeline_core.sql
-- Invariant: Question -> Assessment Snapshot -> Assignment -> Attempt
--            -> Response -> Evaluation -> Result -> Evidence -> Mastery
-- Safety:
-- 1. Strictly additive schema with statement and lock timeouts.
-- 2. Enforces school_id tenant isolation.
-- 3. Fully backwards compatible with legacy marks and existing attempts.
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- ════════════════════════════════════════════════════════════════════
-- 1. REUSABLE QUESTION BANK & CURRICULUM MAPPINGS (ASM-002)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.question_bank_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_node_id UUID REFERENCES public.curriculum_nodes(id) ON DELETE SET NULL,
    code VARCHAR(100),
    title TEXT,
    question_text TEXT NOT NULL,
    question_type VARCHAR(50) NOT NULL CHECK (question_type IN (
        'mcq', 'multiple_select', 'true_false', 'fill_blank', 'match',
        'short_answer', 'long_answer', 'numeric', 'oral', 'practical',
        'rubric_project', 'observation'
    )),
    difficulty VARCHAR(20) NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
    bloom_level VARCHAR(30) CHECK (bloom_level IN ('remember', 'understand', 'apply', 'analyze', 'evaluate', 'create')),
    default_marks NUMERIC(6,2) NOT NULL DEFAULT 1.00 CHECK (default_marks > 0),
    options JSONB,
    correct_answer JSONB,
    rubric JSONB,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(30) NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_qbi_school_node 
ON public.question_bank_items(school_id, curriculum_node_id) 
WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_qbi_type_diff 
ON public.question_bank_items(question_type, difficulty) 
WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.question_competency_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id UUID NOT NULL REFERENCES public.question_bank_items(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE RESTRICT,
    weight NUMERIC(4,3) NOT NULL DEFAULT 1.000 CHECK (weight > 0 AND weight <= 1.000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_question_competency UNIQUE (question_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_qcm_competency 
ON public.question_competency_mappings(competency_id);

CREATE TABLE IF NOT EXISTS public.question_outcome_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id UUID NOT NULL REFERENCES public.question_bank_items(id) ON DELETE CASCADE,
    outcome_id UUID NOT NULL REFERENCES public.learning_outcomes(id) ON DELETE CASCADE,
    weight NUMERIC(4,3) NOT NULL DEFAULT 1.000 CHECK (weight > 0 AND weight <= 1.000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_question_outcome UNIQUE (question_id, outcome_id)
);

CREATE INDEX IF NOT EXISTS idx_qom_outcome 
ON public.question_outcome_mappings(outcome_id);

-- ════════════════════════════════════════════════════════════════════
-- 2. ASSESSMENT QUESTION SNAPSHOTS & PUBLICATION FREEZE (ASM-004)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.assessment_question_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    assessment_id UUID NOT NULL REFERENCES public.curriculum_v1_assessments(id) ON DELETE CASCADE,
    question_id UUID NOT NULL REFERENCES public.question_bank_items(id) ON DELETE RESTRICT,
    question_version INTEGER NOT NULL DEFAULT 1,
    sequence INTEGER NOT NULL DEFAULT 1,
    marks NUMERIC(6,2) NOT NULL CHECK (marks > 0),
    question_snapshot JSONB NOT NULL,
    competency_weights JSONB NOT NULL DEFAULT '[]'::jsonb,
    outcome_weights JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_assessment_question_seq UNIQUE (assessment_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_aqs_assessment 
ON public.assessment_question_snapshots(assessment_id);

CREATE INDEX IF NOT EXISTS idx_aqs_question 
ON public.assessment_question_snapshots(question_id);

ALTER TABLE public.curriculum_v1_assessments
    ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS published_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS question_count INTEGER NOT NULL DEFAULT 0;

-- ════════════════════════════════════════════════════════════════════
-- 3. ATTEMPTS & QUESTION-LEVEL RESPONSES (ASM-006)
-- ════════════════════════════════════════════════════════════════════

-- Expand assessment_attempts status lifecycle safely
ALTER TABLE public.assessment_attempts
    DROP CONSTRAINT IF EXISTS assessment_attempts_status_check;

ALTER TABLE public.assessment_attempts
    ADD CONSTRAINT assessment_attempts_status_check
    CHECK (status IN ('not_started', 'in_progress', 'submitted', 'evaluating', 'evaluated', 'graded', 'abandoned', 'invalidated'));

ALTER TABLE public.assessment_attempts
    ADD COLUMN IF NOT EXISTS max_score NUMERIC(6,2),
    ADD COLUMN IF NOT EXISTS percentage NUMERIC(5,2),
    ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS evaluated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS evaluated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS public.student_question_responses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    attempt_id UUID NOT NULL REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
    snapshot_question_id UUID NOT NULL REFERENCES public.assessment_question_snapshots(id) ON DELETE CASCADE,
    question_id UUID NOT NULL REFERENCES public.question_bank_items(id) ON DELETE CASCADE,
    question_version INTEGER NOT NULL DEFAULT 1,
    student_answer JSONB NOT NULL,
    normalized_answer JSONB,
    response_time_ms INTEGER NOT NULL DEFAULT 0,
    marks_awarded NUMERIC(6,2),
    max_marks NUMERIC(6,2) NOT NULL,
    is_correct BOOLEAN,
    evaluation_status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        CHECK (evaluation_status IN ('PENDING', 'AUTO_EVALUATED', 'MANUALLY_EVALUATED', 'MODERATED', 'REQUIRES_REVIEW')),
    evaluation_method VARCHAR(30)
        CHECK (evaluation_method IN ('AUTO', 'TEACHER', 'RULE_BASED', 'AI_ASSISTED', 'MODERATED')),
    evaluator_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    feedback TEXT,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    evaluated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_attempt_snapshot_question UNIQUE (attempt_id, snapshot_question_id)
);

CREATE INDEX IF NOT EXISTS idx_sqr_school_attempt 
ON public.student_question_responses(school_id, attempt_id);

CREATE INDEX IF NOT EXISTS idx_sqr_question 
ON public.student_question_responses(question_id);

-- ════════════════════════════════════════════════════════════════════
-- 4. EVALUATIONS & CANONICAL RESULTS (ASM-007, ASM-008)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.response_evaluations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    response_id UUID NOT NULL REFERENCES public.student_question_responses(id) ON DELETE CASCADE,
    evaluation_version INTEGER NOT NULL DEFAULT 1,
    marks_awarded NUMERIC(6,2) NOT NULL CHECK (marks_awarded >= 0),
    is_correct BOOLEAN NOT NULL,
    rubric_scores JSONB,
    evaluation_method VARCHAR(30) NOT NULL CHECK (evaluation_method IN ('AUTO', 'TEACHER', 'RULE_BASED', 'AI_ASSISTED', 'MODERATED')),
    evaluated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason TEXT,
    is_current BOOLEAN NOT NULL DEFAULT true,
    superseded_at TIMESTAMPTZ,
    CONSTRAINT uq_response_eval_version UNIQUE (response_id, evaluation_version)
);

CREATE INDEX IF NOT EXISTS idx_re_response_current 
ON public.response_evaluations(response_id) 
WHERE is_current = true;

CREATE TABLE IF NOT EXISTS public.assessment_results (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    attempt_id UUID NOT NULL UNIQUE REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    assessment_id UUID NOT NULL REFERENCES public.curriculum_v1_assessments(id) ON DELETE CASCADE,
    total_score NUMERIC(6,2) NOT NULL CHECK (total_score >= 0),
    maximum_score NUMERIC(6,2) NOT NULL CHECK (maximum_score > 0),
    percentage NUMERIC(5,2) NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
    correct_count INTEGER NOT NULL DEFAULT 0,
    incorrect_count INTEGER NOT NULL DEFAULT 0,
    partial_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    competency_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
    objective_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
    difficulty_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'REVISED', 'INVALIDATED')),
    published_at TIMESTAMPTZ,
    published_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ar_school_student 
ON public.assessment_results(school_id, student_id, calculated_at DESC);

CREATE INDEX IF NOT EXISTS idx_ar_assessment 
ON public.assessment_results(assessment_id, status);

-- ════════════════════════════════════════════════════════════════════
-- 5. IMMUTABLE MASTERY EVIDENCE & PROFILE ALIGNMENT (ASM-009, ASM-010)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.mastery_evidence (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    assessment_id UUID NOT NULL REFERENCES public.curriculum_v1_assessments(id) ON DELETE CASCADE,
    attempt_id UUID NOT NULL REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
    response_id UUID NOT NULL REFERENCES public.student_question_responses(id) ON DELETE CASCADE,
    evaluation_id UUID NOT NULL REFERENCES public.response_evaluations(id) ON DELETE CASCADE,
    question_id UUID NOT NULL REFERENCES public.question_bank_items(id) ON DELETE CASCADE,
    objective_id UUID REFERENCES public.learning_outcomes(id) ON DELETE SET NULL,
    competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE CASCADE,
    score_ratio NUMERIC(5,4) NOT NULL CHECK (score_ratio >= 0.0000 AND score_ratio <= 1.0000),
    marks_awarded NUMERIC(6,2) NOT NULL,
    max_marks NUMERIC(6,2) NOT NULL,
    difficulty VARCHAR(20) NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
    assessment_type VARCHAR(50) NOT NULL,
    evidence_weight NUMERIC(5,4) NOT NULL DEFAULT 1.0000 CHECK (evidence_weight > 0),
    evidence_source VARCHAR(50) NOT NULL CHECK (evidence_source IN ('FORMAL_ASSESSMENT', 'PRACTICE', 'OMR_EXAM', 'REMEDIATION_CHECK', 'LEGACY_CONSOLIDATED_MARK')),
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUPERSEDED', 'REVERSED')),
    superseded_by_evidence_id UUID REFERENCES public.mastery_evidence(id) ON DELETE SET NULL,
    reversal_reason TEXT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    algorithm_version VARCHAR(20) NOT NULL DEFAULT 'v1.0',
    CONSTRAINT uq_evidence_idempotency UNIQUE (response_id, evaluation_id, competency_id, algorithm_version)
);

CREATE INDEX IF NOT EXISTS idx_me_student_competency 
ON public.mastery_evidence(school_id, student_id, competency_id, status);

CREATE INDEX IF NOT EXISTS idx_me_recorded_at 
ON public.mastery_evidence(student_id, recorded_at DESC);

-- Align student_competency_mastery for UUID FK and explainability
ALTER TABLE public.student_competency_mastery
    ADD COLUMN IF NOT EXISTS competency_uuid UUID REFERENCES public.competencies(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS trend VARCHAR(20) DEFAULT 'STABLE' CHECK (trend IN ('IMPROVING', 'STABLE', 'DECLINING')),
    ADD COLUMN IF NOT EXISTS evidence_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS algorithm_version VARCHAR(20) DEFAULT 'v1.0',
    ADD COLUMN IF NOT EXISTS evidence_summary JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMIT;
