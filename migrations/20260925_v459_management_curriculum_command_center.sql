-- ====================================================================
-- NEXSYRUS SCHOOLIMS MANAGEMENT CURRICULUM COMMAND CENTER
-- Migration: 20260925_v459_management_curriculum_command_center.sql
-- Description: Creates persistent operational state for:
--              1. Management Curriculum Exceptions (Deterministic Tracking)
--              2. NEXMAXX Academic Pilot Recommendations (Human-in-the-Loop)
--
-- Safety:
-- 1. Strictly ADDITIVE (No destructive column alterations or table drops).
-- 2. Scoped multi-tenant with school_id FK CASCADE.
-- 3. Statement timeout and lock timeout enforced.
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- ════════════════════════════════════════════════════════════════════
-- 1. MANAGEMENT CURRICULUM EXCEPTIONS TABLE
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.management_curriculum_exceptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    academic_year_id UUID REFERENCES public.academic_years(id) ON DELETE CASCADE,
    term_id UUID REFERENCES public.academic_terms(id) ON DELETE SET NULL,
    class_id UUID REFERENCES public.classes(id) ON DELETE CASCADE,
    section_id UUID REFERENCES public.sections(id) ON DELETE CASCADE,
    subject_id UUID REFERENCES public.subjects(id) ON DELETE CASCADE,
    teacher_id UUID REFERENCES public.staff(id) ON DELETE SET NULL,
    entity_type VARCHAR(50) NOT NULL DEFAULT 'CLASS_SUBJECT',
    entity_id VARCHAR(100),
    exception_type VARCHAR(64) NOT NULL
        CHECK (exception_type IN (
            'CRITICAL_PACING_DELAY',
            'LOW_MASTERY',
            'OVERDUE_LESSON',
            'CONSECUTIVE_MISSED_LESSONS',
            'LOW_TEACHER_COMPLETION',
            'COVERAGE_MASTERY_MISMATCH',
            'REMEDIATION_MISSING',
            'ASSESSMENT_EVALUATION_DELAY',
            'STALE_PROGRESS_DATA',
            'OBJECTIVE_SKIPPED',
            'ASSESSMENT_NOT_CONDUCTED',
            'PROJECTED_TERM_DELAY'
        )),
    severity VARCHAR(20) NOT NULL DEFAULT 'WARNING'
        CHECK (severity IN ('INFO', 'WARNING', 'HIGH', 'CRITICAL')),
    title VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    metric_name VARCHAR(100),
    actual_value NUMERIC(10,2),
    expected_value NUMERIC(10,2),
    variance NUMERIC(10,2),
    detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ACKNOWLEDGED', 'SNOOZED', 'RESOLVED', 'DISMISSED')),
    acknowledged_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ,
    snoozed_until TIMESTAMPTZ,
    resolved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    recommended_action TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_mgmt_curr_exception_dedup UNIQUE (school_id, academic_year_id, exception_type, entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_mgmt_curr_exceptions_lookup 
ON public.management_curriculum_exceptions (school_id, academic_year_id, status, severity);

CREATE INDEX IF NOT EXISTS idx_mgmt_curr_exceptions_class_subj 
ON public.management_curriculum_exceptions (school_id, class_id, subject_id, status);

CREATE INDEX IF NOT EXISTS idx_mgmt_curr_exceptions_teacher 
ON public.management_curriculum_exceptions (school_id, teacher_id, status);

-- ════════════════════════════════════════════════════════════════════
-- 2. NEXMAXX ACADEMIC PILOT RECOMMENDATIONS TABLE
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.nexmaxx_academic_pilot_recommendations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    academic_year_id UUID REFERENCES public.academic_years(id) ON DELETE CASCADE,
    term_id UUID REFERENCES public.academic_terms(id) ON DELETE SET NULL,
    exception_id UUID REFERENCES public.management_curriculum_exceptions(id) ON DELETE SET NULL,
    class_id UUID REFERENCES public.classes(id) ON DELETE CASCADE,
    section_id UUID REFERENCES public.sections(id) ON DELETE CASCADE,
    subject_id UUID REFERENCES public.subjects(id) ON DELETE CASCADE,
    teacher_id UUID REFERENCES public.staff(id) ON DELETE SET NULL,
    recommendation_type VARCHAR(64) NOT NULL
        CHECK (recommendation_type IN (
            'PACE_RECOVERY',
            'REVISION_PAUSE',
            'REMEDIATION_INTERVENTION',
            'TIMETABLE_SUPPORT',
            'ASSESSMENT_CATCHUP',
            'SYNC_ASSISTANCE'
        )),
    severity VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    title VARCHAR(255) NOT NULL,
    summary TEXT NOT NULL,
    reason JSONB NOT NULL DEFAULT '{}'::jsonb,
    proposed_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
    affected_entities JSONB NOT NULL DEFAULT '[]'::jsonb,
    requires_approval BOOLEAN NOT NULL DEFAULT true,
    status VARCHAR(30) NOT NULL DEFAULT 'PROPOSED'
        CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'EXECUTED', 'SNOOZED')),
    reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_notes TEXT,
    executed_at TIMESTAMPTZ,
    execution_result JSONB,
    audit_trail JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexmaxx_recs_lookup 
ON public.nexmaxx_academic_pilot_recommendations (school_id, academic_year_id, status, severity);

CREATE INDEX IF NOT EXISTS idx_nexmaxx_recs_entity 
ON public.nexmaxx_academic_pilot_recommendations (school_id, class_id, subject_id, status);

COMMIT;

-- ====================================================================
-- ROLLBACK STRATEGY (DOWN MIGRATION)
-- To safely rollback this additive migration:
-- DROP TABLE IF EXISTS public.nexmaxx_academic_pilot_recommendations CASCADE;
-- DROP TABLE IF EXISTS public.management_curriculum_exceptions CASCADE;
-- ====================================================================
