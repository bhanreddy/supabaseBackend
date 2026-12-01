-- ==============================================================================
-- MIGRATION: 20260925_v461_deterministic_remediation_engine.sql
-- DESCRIPTION: Deterministic Remediation Engine Schema (REM-001 through REM-015)
-- AUTHOR: NEXMAXX Principal Architect
-- DATE: 2026-09-25
-- ==============================================================================

-- 1. COMPETENCY PREREQUISITES GRAPH (REM-003)
CREATE TABLE IF NOT EXISTS public.competency_prerequisites (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE CASCADE,
    prerequisite_competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE CASCADE,
    required_mastery_score NUMERIC(5,2) NOT NULL DEFAULT 60.00 
        CHECK (required_mastery_score >= 0 AND required_mastery_score <= 100),
    dependency_weight NUMERIC(4,3) NOT NULL DEFAULT 1.000 
        CHECK (dependency_weight > 0),
    dependency_type VARCHAR(20) NOT NULL DEFAULT 'HARD' 
        CHECK (dependency_type IN ('HARD', 'SOFT', 'SUPPORTING')),
    priority INTEGER NOT NULL DEFAULT 1,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_competency_prerequisite UNIQUE (school_id, competency_id, prerequisite_competency_id),
    CONSTRAINT chk_no_self_prerequisite CHECK (competency_id <> prerequisite_competency_id)
);

CREATE INDEX IF NOT EXISTS idx_cp_school_competency 
ON public.competency_prerequisites(school_id, competency_id) 
WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_cp_school_prereq 
ON public.competency_prerequisites(school_id, prerequisite_competency_id) 
WHERE is_active = true;

-- 2. REMEDIATION RECOMMENDATIONS (REM-009, REM-010)
CREATE TABLE IF NOT EXISTS public.remediation_recommendations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    target_competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE CASCADE,
    root_gap_competency_id UUID REFERENCES public.competencies(id) ON DELETE CASCADE,
    mastery_score_at_creation NUMERIC(5,2) NOT NULL,
    confidence_at_creation NUMERIC(4,3) NOT NULL,
    evidence_count_at_creation INTEGER NOT NULL DEFAULT 0,
    recommendation_type VARCHAR(50) NOT NULL,
    severity VARCHAR(20) NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
    decision_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    algorithm_version VARCHAR(30) NOT NULL DEFAULT 'remediation-v1',
    status VARCHAR(30) NOT NULL DEFAULT 'IDENTIFIED' 
        CHECK (status IN ('IDENTIFIED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'REASSESSMENT_REQUIRED', 'RESOLVED', 'CANCELLED', 'SUPERSEDED')),
    teacher_notes TEXT,
    approved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rr_school_student_status 
ON public.remediation_recommendations(school_id, student_id, status);

CREATE INDEX IF NOT EXISTS idx_rr_student_target 
ON public.remediation_recommendations(student_id, target_competency_id, status);

-- 3. REMEDIATION ASSIGNMENTS (REM-011, REM-012)
CREATE TABLE IF NOT EXISTS public.remediation_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    recommendation_id UUID NOT NULL REFERENCES public.remediation_recommendations(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.competencies(id) ON DELETE CASCADE,
    assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    assignment_source VARCHAR(30) NOT NULL DEFAULT 'TEACHER' 
        CHECK (assignment_source IN ('SYSTEM', 'TEACHER', 'ACADEMIC_PILOT', 'MANAGEMENT')),
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    status VARCHAR(30) NOT NULL DEFAULT 'ASSIGNED' 
        CHECK (status IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'REASSESSMENT_REQUIRED', 'RESOLVED', 'ABANDONED')),
    activity_sequence JSONB NOT NULL DEFAULT '[]'::jsonb,
    reassessment_assessment_id UUID REFERENCES public.curriculum_v1_assessments(id) ON DELETE SET NULL,
    reassessment_attempt_id UUID REFERENCES public.assessment_attempts(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ra_school_student_status 
ON public.remediation_assignments(school_id, student_id, status);

CREATE INDEX IF NOT EXISTS idx_ra_recommendation 
ON public.remediation_assignments(recommendation_id);

-- 4. REMEDIATION AUDIT LOGS (REM-014)
CREATE TABLE IF NOT EXISTS public.remediation_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    recommendation_id UUID REFERENCES public.remediation_recommendations(id) ON DELETE SET NULL,
    assignment_id UUID REFERENCES public.remediation_assignments(id) ON DELETE SET NULL,
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    action VARCHAR(50) NOT NULL,
    actor_id UUID,
    actor_role VARCHAR(50) NOT NULL DEFAULT 'SYSTEM',
    old_state VARCHAR(50),
    new_state VARCHAR(50),
    reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ral_school_student 
ON public.remediation_audit_logs(school_id, student_id, created_at DESC);
