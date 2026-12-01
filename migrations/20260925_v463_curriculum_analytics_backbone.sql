-- ==============================================================================
-- MIGRATION: 20260925_v463_curriculum_analytics_backbone.sql
-- DESCRIPTION: Production-grade Curriculum Analytics & Event Backbone Schema
-- INVARIANTS:
--   1. Immutable raw event store (curriculum_events) with idempotency constraint.
--   2. Strict school_id tenant isolation.
--   3. Transactional Outbox (curriculum_event_outbox) for reliable delivery.
--   4. Analytics read models / projections for fast query responses.
-- ==============================================================================

-- ══════════════════════════════════════════════════════════════════════════════
-- 1. APPEND-ONLY RAW EVENT STORE: curriculum_events
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_events (
    id BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(128) NOT NULL,
    event_name VARCHAR(64) NOT NULL,
    event_version INTEGER NOT NULL DEFAULT 1,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    academic_year_id UUID,
    actor_id VARCHAR(128),
    actor_role VARCHAR(32),
    entity_type VARCHAR(64) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    session_id VARCHAR(128),
    correlation_id VARCHAR(128),
    source_app VARCHAR(64) NOT NULL DEFAULT 'schoolims_web',
    source_version VARCHAR(32) DEFAULT '1.0.0',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_events_event_id UNIQUE (event_id)
);

CREATE INDEX IF NOT EXISTS idx_curriculum_events_school_occurred
ON public.curriculum_events (school_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_curriculum_events_school_name_occurred
ON public.curriculum_events (school_id, event_name, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_curriculum_events_school_entity
ON public.curriculum_events (school_id, entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_curriculum_events_school_actor
ON public.curriculum_events (school_id, actor_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_curriculum_events_correlation
ON public.curriculum_events (correlation_id)
WHERE correlation_id IS NOT NULL;

-- ══════════════════════════════════════════════════════════════════════════════
-- 2. TRANSACTIONAL OUTBOX: curriculum_event_outbox
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_event_outbox (
    id BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(128) NOT NULL UNIQUE,
    event_name VARCHAR(64) NOT NULL,
    event_version INTEGER NOT NULL DEFAULT 1,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    event_data JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_curriculum_outbox_pending
ON public.curriculum_event_outbox (status, next_retry_at ASC)
WHERE status = 'PENDING';

-- ══════════════════════════════════════════════════════════════════════════════
-- 3. PROJECTION: Daily Lesson Engagement (curriculum_lesson_engagement_daily)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_lesson_engagement_daily (
    id BIGSERIAL PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    lesson_id VARCHAR(64) NOT NULL,
    academic_year_id UUID REFERENCES public.academic_years(id) ON DELETE SET NULL,
    date DATE NOT NULL,
    total_opens INTEGER NOT NULL DEFAULT 0,
    unique_students INTEGER NOT NULL DEFAULT 0,
    unique_teachers INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_lesson_engagement_daily UNIQUE (school_id, lesson_id, date)
);

CREATE INDEX IF NOT EXISTS idx_cled_school_date
ON public.curriculum_lesson_engagement_daily (school_id, date DESC);

-- ══════════════════════════════════════════════════════════════════════════════
-- 4. PROJECTION: Daily Resource Usage (curriculum_resource_usage_daily)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_resource_usage_daily (
    id BIGSERIAL PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    resource_id VARCHAR(64) NOT NULL,
    resource_type VARCHAR(32) NOT NULL,
    lesson_id VARCHAR(64),
    date DATE NOT NULL,
    total_views INTEGER NOT NULL DEFAULT 0,
    total_completions INTEGER NOT NULL DEFAULT 0,
    total_duration_seconds BIGINT NOT NULL DEFAULT 0,
    unique_users INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_resource_usage_daily UNIQUE (school_id, resource_id, date)
);

CREATE INDEX IF NOT EXISTS idx_crud_school_date
ON public.curriculum_resource_usage_daily (school_id, date DESC);

-- ══════════════════════════════════════════════════════════════════════════════
-- 5. PROJECTION: Student Assessment Summary (curriculum_student_assessment_summary)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_student_assessment_summary (
    id BIGSERIAL PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL,
    assessment_id UUID NOT NULL,
    latest_attempt_id UUID NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    latest_score NUMERIC(6,2) NOT NULL,
    max_score NUMERIC(6,2) NOT NULL,
    percentage NUMERIC(5,2) NOT NULL,
    status VARCHAR(30) NOT NULL,
    first_attempt_at TIMESTAMPTZ NOT NULL,
    latest_attempt_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_student_assessment_summary UNIQUE (school_id, student_id, assessment_id)
);

CREATE INDEX IF NOT EXISTS idx_csas_school_student
ON public.curriculum_student_assessment_summary (school_id, student_id);

-- ══════════════════════════════════════════════════════════════════════════════
-- 6. PROJECTION: Academic Plan Pacing Status (curriculum_plan_pacing_status)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_plan_pacing_status (
    id BIGSERIAL PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    academic_plan_id UUID NOT NULL UNIQUE,
    class_id UUID NOT NULL,
    section_id UUID NOT NULL,
    subject_id UUID NOT NULL,
    teacher_id UUID,
    current_status VARCHAR(30) NOT NULL DEFAULT 'ON_TRACK',
    previous_status VARCHAR(30),
    variance NUMERIC(6,2) NOT NULL DEFAULT 0.00,
    projected_delay_days INTEGER NOT NULL DEFAULT 0,
    delay_transition_at TIMESTAMPTZ,
    delay_reason TEXT,
    is_delayed BOOLEAN NOT NULL DEFAULT false,
    last_evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cpps_school_status
ON public.curriculum_plan_pacing_status (school_id, current_status);

-- ══════════════════════════════════════════════════════════════════════════════
-- 7. PROJECTION: Teacher Progress Summary (curriculum_teacher_progress_summary)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_teacher_progress_summary (
    id BIGSERIAL PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    teacher_id UUID NOT NULL,
    academic_year_id UUID,
    total_assigned_plans INTEGER NOT NULL DEFAULT 0,
    on_track_plans INTEGER NOT NULL DEFAULT 0,
    delayed_plans INTEGER NOT NULL DEFAULT 0,
    completed_lessons_count INTEGER NOT NULL DEFAULT 0,
    last_activity_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_teacher_progress_summary UNIQUE (school_id, teacher_id)
);

CREATE INDEX IF NOT EXISTS idx_ctps_school_teacher
ON public.curriculum_teacher_progress_summary (school_id, teacher_id);
