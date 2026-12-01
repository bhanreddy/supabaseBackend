-- =====================================================================
-- Migration: 20260924_v458_student_learning_journey.sql
-- Description: Student Learning Journey, Competency Mastery Engine,
--              Attempt Telemetry, Remediation Journey, and Offline Sync Queue
-- Scope: Multi-tenant, strictly enforces school_id scoping.
-- =====================================================================

-- Transaction managed by client

-- 1. Student Learning Journey (Student-level active journey & learning state)
CREATE TABLE IF NOT EXISTS public.student_learning_journey (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    current_lesson_id UUID,
    learning_state VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED'
        CHECK (learning_state IN (
            'NOT_STARTED', 'STARTED', 'LEARNING', 'PRACTICING', 
            'READY_FOR_MASTERY', 'ASSESSED', 'MASTERED', 
            'PROFICIENT', 'NEEDS_REMEDIATION', 'REMEDIATING', 'REASSESS', 'ADVANCED'
        )),
    streak_days INTEGER NOT NULL DEFAULT 1,
    today_study_time_seconds INTEGER NOT NULL DEFAULT 0,
    daily_goal_percentage INTEGER NOT NULL DEFAULT 0,
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resume_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_student_learning_journey UNIQUE (school_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_student_journey_student 
ON public.student_learning_journey (school_id, student_id, learning_state);

-- 2. Student Lesson Progress (Structured lesson block tracking & resume state)
CREATE TABLE IF NOT EXISTS public.student_lesson_progress (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED'
        CHECK (status IN ('NOT_STARTED', 'STARTED', 'IN_PROGRESS', 'COMPLETED', 'FAST_TRACKED')),
    completion_percentage INTEGER NOT NULL DEFAULT 0 CHECK (completion_percentage >= 0 AND completion_percentage <= 100),
    current_block_id VARCHAR(64) DEFAULT 'block_discover',
    total_time_seconds INTEGER NOT NULL DEFAULT 0,
    resume_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ,
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_student_lesson_progress UNIQUE (school_id, student_id, lesson_id)
);

CREATE INDEX IF NOT EXISTS idx_student_lesson_progress_lookup 
ON public.student_lesson_progress (school_id, student_id, lesson_id, status);

-- 3. Student Resource Progress (Measurable resource completion signals)
CREATE TABLE IF NOT EXISTS public.student_resource_progress (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL,
    resource_id VARCHAR(64) NOT NULL,
    resource_type VARCHAR(32) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED'
        CHECK (status IN ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED')),
    completion_percentage INTEGER NOT NULL DEFAULT 0,
    duration_consumed_seconds INTEGER NOT NULL DEFAULT 0,
    completion_rule JSONB NOT NULL DEFAULT '{}'::jsonb,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_student_resource_progress UNIQUE (school_id, student_id, resource_id)
);

CREATE INDEX IF NOT EXISTS idx_student_resource_progress_lookup 
ON public.student_resource_progress (school_id, student_id, lesson_id);

-- 4. Student Practice Session (Guided practice, challenge & remediation sessions)
CREATE TABLE IF NOT EXISTS public.student_practice_session (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL,
    session_type VARCHAR(32) NOT NULL DEFAULT 'PRACTICE'
        CHECK (session_type IN ('PRACTICE', 'MASTERY_CHECK', 'REMEDIATION_PRACTICE', 'CHALLENGE')),
    status VARCHAR(32) NOT NULL DEFAULT 'IN_PROGRESS'
        CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'ABANDONED')),
    total_questions INTEGER NOT NULL DEFAULT 0,
    answered_questions INTEGER NOT NULL DEFAULT 0,
    correct_count INTEGER NOT NULL DEFAULT 0,
    hints_used_count INTEGER NOT NULL DEFAULT 0,
    accuracy_percentage NUMERIC(5,2) DEFAULT 0.00,
    total_time_ms INTEGER NOT NULL DEFAULT 0,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_practice_session_lookup 
ON public.student_practice_session (school_id, student_id, lesson_id, session_type);

-- 5. Student Question Attempt (Granular attempt intelligence telemetry)
CREATE TABLE IF NOT EXISTS public.student_question_attempt (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    practice_session_id UUID REFERENCES public.student_practice_session(id) ON DELETE SET NULL,
    lesson_id UUID NOT NULL,
    competency_id VARCHAR(64) NOT NULL,
    question_id VARCHAR(64) NOT NULL,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    answer TEXT NOT NULL,
    correct BOOLEAN NOT NULL,
    response_time_ms INTEGER NOT NULL DEFAULT 0,
    hint_used BOOLEAN NOT NULL DEFAULT false,
    difficulty VARCHAR(16) NOT NULL DEFAULT 'MEDIUM' CHECK (difficulty IN ('EASY', 'MEDIUM', 'HARD')),
    offline_client_uuid VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_question_attempt_analytics 
ON public.student_question_attempt (school_id, student_id, competency_id, correct);

-- 6. Student Competency Mastery (Mastery Model & NEX MAXX Intelligence)
CREATE TABLE IF NOT EXISTS public.student_competency_mastery (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL,
    competency_name VARCHAR(255) NOT NULL,
    subject_code VARCHAR(32) NOT NULL DEFAULT 'MATH',
    mastery_score NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (mastery_score >= 0 AND mastery_score <= 100),
    mastery_state VARCHAR(32) NOT NULL DEFAULT 'NEEDS_SUPPORT'
        CHECK (mastery_state IN ('NEEDS_SUPPORT', 'DEVELOPING', 'PROFICIENT', 'MASTERED', 'ADVANCED')),
    confidence_score NUMERIC(5,2) NOT NULL DEFAULT 50.00,
    practice_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    assessment_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    recent_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    assignment_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    teacher_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    consistency_score NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    remediation_count INTEGER NOT NULL DEFAULT 0,
    first_measured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_measured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    mastered_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_student_competency_mastery UNIQUE (school_id, student_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_student_competency_mastery_lookup 
ON public.student_competency_mastery (school_id, student_id, competency_id);

-- 7. Student Competency Mastery History (Immutable Audit Trail)
CREATE TABLE IF NOT EXISTS public.student_competency_mastery_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL,
    old_mastery_score NUMERIC(5,2),
    new_mastery_score NUMERIC(5,2) NOT NULL,
    old_state VARCHAR(32),
    new_state VARCHAR(32) NOT NULL,
    trigger_event VARCHAR(64) NOT NULL,
    reason TEXT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_mastery_history_stream 
ON public.student_competency_mastery_history (school_id, student_id, competency_id, recorded_at);

-- 8. Student Remediation Plan (Targeted Remediation Engine)
CREATE TABLE IF NOT EXISTS public.student_remediation_plan (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL,
    competency_id VARCHAR(64) NOT NULL,
    concept_title VARCHAR(255) NOT NULL,
    trigger_reason TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'ASSIGNED'
        CHECK (status IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'DISMISSED')),
    current_step INTEGER NOT NULL DEFAULT 1,
    total_steps INTEGER NOT NULL DEFAULT 5,
    steps_definition JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_remediation_plan_lookup 
ON public.student_remediation_plan (school_id, student_id, status);

-- 9. Student Remediation Activity (Step-by-step remediation execution)
CREATE TABLE IF NOT EXISTS public.student_remediation_activity (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    plan_id UUID NOT NULL REFERENCES public.student_remediation_plan(id) ON DELETE CASCADE,
    step_number INTEGER NOT NULL,
    activity_type VARCHAR(32) NOT NULL
        CHECK (activity_type IN ('RELEARN', 'WORKED_EXAMPLE', 'GUIDED_QUESTION', 'INDEPENDENT_QUESTIONS', 'QUICK_CHECK')),
    title VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED')),
    score NUMERIC(5,2),
    response_payload JSONB DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. Student Learning Event (Universal Event Stream)
CREATE TABLE IF NOT EXISTS public.student_learning_event (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    lesson_id UUID,
    competency_id VARCHAR(64),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_learning_event_stream 
ON public.student_learning_event (school_id, student_id, event_type, created_at);

-- 11. Student Recommendation (Student-facing Next Best Action)
CREATE TABLE IF NOT EXISTS public.student_recommendation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    reason TEXT NOT NULL,
    action_type VARCHAR(32) NOT NULL,
    target_id VARCHAR(64),
    priority VARCHAR(16) NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 12. Learning Sync Queue (Offline-first resilient telemetry queue)
CREATE TABLE IF NOT EXISTS public.learning_sync_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    client_uuid VARCHAR(128) NOT NULL,
    action_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED', 'DUPLICATE')),
    error_message TEXT,
    processed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_learning_sync_client_uuid UNIQUE (school_id, client_uuid)
);

CREATE INDEX IF NOT EXISTS idx_learning_sync_queue_status 
ON public.learning_sync_queue (school_id, status, created_at);

-- End of migration
