-- ====================================================================
-- NEXSYRUS CURRICULUM ENGINE V1 CONTRACTS MIGRATION
-- Migration: 20260923_v456_curriculum_engine_v1_contracts.sql
-- Adheres to: NexSyrus Curriculum API Contracts v1 (51 Sections)
--
-- Safety:
-- 1. Preserves existing schools, users, staff, classes production tables.
-- 2. Safely extends curricula table with code, academic_year, current_version_id.
-- 3. Creates the generic node model, curriculum lesson plans, learning outcomes,
--    competencies, assessments, assignments, attempts, resources,
--    progress tracking, delivery logs, idempotency, and audit trails.
-- 4. Atomic transaction with statement timeouts.
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- ════════════════════════════════════════════════════════════════════
-- 1. ROOT CURRICULUM PRODUCT & VERSIONS (Sections 2, 3, 21)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curricula (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    status VARCHAR(50) NOT NULL DEFAULT 'draft',
    description TEXT,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

ALTER TABLE public.curricula
    ADD COLUMN IF NOT EXISTS code VARCHAR(100),
    ADD COLUMN IF NOT EXISTS academic_year VARCHAR(50),
    ADD COLUMN IF NOT EXISTS current_version_id UUID,
    ADD COLUMN IF NOT EXISTS board_or_framework VARCHAR(100),
    ADD COLUMN IF NOT EXISTS default_language VARCHAR(10) DEFAULT 'en',
    ADD COLUMN IF NOT EXISTS curriculum_type VARCHAR(50) DEFAULT 'STANDARD',
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ALTER COLUMN school_id DROP NOT NULL,
    ALTER COLUMN academic_year_id DROP NOT NULL,
    ALTER COLUMN class_id DROP NOT NULL,
    ALTER COLUMN subject_id DROP NOT NULL;

ALTER TABLE public.curricula DROP CONSTRAINT IF EXISTS curricula_status_check;
ALTER TABLE public.curricula ADD CONSTRAINT curricula_status_check
CHECK (lower(status) IN ('draft', 'in_review', 'approved', 'published', 'archived', 'active'));

CREATE OR REPLACE VIEW public.curriculum AS SELECT * FROM public.curricula;

CREATE TABLE IF NOT EXISTS public.curriculum_release_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    version_number VARCHAR(50) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'superseded', 'archived')),
    based_on_version_id UUID REFERENCES public.curriculum_release_versions(id) ON DELETE SET NULL,
    changelog TEXT,
    snapshot JSONB,
    checksum VARCHAR(64),
    published_at TIMESTAMPTZ,
    published_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT uq_curriculum_release_version UNIQUE (curriculum_id, version_number)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE constraint_name = 'fk_curricula_current_version'
    ) THEN
        ALTER TABLE public.curricula
        ADD CONSTRAINT fk_curricula_current_version
        FOREIGN KEY (current_version_id) 
        REFERENCES public.curriculum_release_versions(id) ON DELETE SET NULL;
    END IF;
END $$;

-- ════════════════════════════════════════════════════════════════════
-- 2. GENERIC HIERARCHY NODES (Sections 4 & 5)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    type VARCHAR(50) NOT NULL
        CHECK (type IN (
            'academic_year', 'term', 'grade', 'subject', 'unit', 'chapter', 'lesson',
            'semester', 'theme', 'module', 'week', 'learning_path', 'skill_track'
        )),
    parent_id UUID REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    code VARCHAR(100) NOT NULL,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL DEFAULT 1,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(50) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'archived')),
    version INTEGER NOT NULL DEFAULT 1,
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_curr_nodes_version ON public.curriculum_nodes(curriculum_version_id);
CREATE INDEX IF NOT EXISTS idx_curr_nodes_parent ON public.curriculum_nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_curr_nodes_type ON public.curriculum_nodes(type);
CREATE INDEX IF NOT EXISTS idx_curr_nodes_seq ON public.curriculum_nodes(parent_id, sequence);

-- ════════════════════════════════════════════════════════════════════
-- 3. COMPETENCIES & LEARNING OUTCOMES (Sections 7 & 8)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.competencies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    code VARCHAR(100) NOT NULL,
    name VARCHAR(255) NOT NULL,
    category VARCHAR(100) NOT NULL,
    description TEXT,
    status VARCHAR(50) NOT NULL DEFAULT 'active',
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_competency_code_school UNIQUE (code, school_id)
);

CREATE TABLE IF NOT EXISTS public.learning_outcomes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    code VARCHAR(100) NOT NULL,
    statement TEXT NOT NULL,
    domain VARCHAR(50) NOT NULL
        CHECK (domain IN ('knowledge', 'understanding', 'application', 'analysis', 'evaluation', 'creation', 'skill', 'attitude')),
    competency_id UUID REFERENCES public.competencies(id) ON DELETE SET NULL,
    bloom_level VARCHAR(50)
        CHECK (bloom_level IN ('remember', 'understand', 'apply', 'analyze', 'evaluate', 'create')),
    expected_mastery_percentage NUMERIC(5,2) DEFAULT 80.0,
    measurable BOOLEAN NOT NULL DEFAULT true,
    sequence INTEGER NOT NULL DEFAULT 1,
    status VARCHAR(50) NOT NULL DEFAULT 'draft',
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_learning_outcome_code_version UNIQUE (curriculum_version_id, code)
);

CREATE INDEX IF NOT EXISTS idx_outcomes_node ON public.learning_outcomes(node_id);
CREATE INDEX IF NOT EXISTS idx_outcomes_competency ON public.learning_outcomes(competency_id);

CREATE TABLE IF NOT EXISTS public.node_outcome_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    outcome_id UUID NOT NULL REFERENCES public.learning_outcomes(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_node_outcome UNIQUE (node_id, outcome_id)
);

-- ════════════════════════════════════════════════════════════════════
-- 4. CURRICULUM LESSON PLANS (Section 6)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_lesson_plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    duration_minutes INTEGER NOT NULL DEFAULT 45,
    teaching_mode VARCHAR(50) NOT NULL DEFAULT 'classroom'
        CHECK (teaching_mode IN ('classroom', 'activity', 'project', 'lab', 'hybrid', 'digital')),
    objectives UUID[] NOT NULL DEFAULT '{}',
    prerequisites TEXT[] NOT NULL DEFAULT '{}',
    materials UUID[] NOT NULL DEFAULT '{}',
    introduction JSONB,
    activities JSONB NOT NULL DEFAULT '[]'::jsonb,
    explanation JSONB NOT NULL DEFAULT '[]'::jsonb,
    guided_practice JSONB,
    independent_practice JSONB,
    assessment_strategy TEXT,
    differentiation JSONB,
    remediation JSONB,
    extension JSONB,
    homework JSONB,
    teacher_notes TEXT,
    ai_metadata JSONB,
    status VARCHAR(50) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'archived')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_curr_lesson_plans_lesson ON public.curriculum_lesson_plans(lesson_id);

-- ════════════════════════════════════════════════════════════════════
-- 5. ASSESSMENTS, ASSIGNMENTS & ATTEMPTS (Sections 9, 10, 11)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.curriculum_v1_assessments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_release_versions(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    type VARCHAR(50) NOT NULL
        CHECK (type IN ('diagnostic', 'formative', 'summative', 'quiz', 'worksheet', 'project', 'oral', 'activity', 'homework', 'observation')),
    delivery_mode VARCHAR(50) NOT NULL DEFAULT 'offline'
        CHECK (delivery_mode IN ('offline', 'online', 'hybrid')),
    total_marks NUMERIC(6,2),
    passing_marks NUMERIC(6,2),
    duration_minutes INTEGER,
    instructions TEXT,
    outcomes UUID[] NOT NULL DEFAULT '{}',
    grading_strategy VARCHAR(50) NOT NULL DEFAULT 'marks'
        CHECK (grading_strategy IN ('marks', 'percentage', 'rubric', 'mastery')),
    status VARCHAR(50) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'archived')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.curriculum_assessment_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    assessment_id UUID NOT NULL REFERENCES public.curriculum_v1_assessments(id) ON DELETE CASCADE,
    type VARCHAR(50) NOT NULL
        CHECK (type IN (
            'mcq', 'multiple_select', 'true_false', 'fill_blank', 'match',
            'short_answer', 'long_answer', 'numeric', 'oral', 'practical',
            'activity', 'project', 'observation'
        )),
    question TEXT NOT NULL,
    options JSONB,
    correct_answer JSONB,
    marks NUMERIC(5,2) NOT NULL DEFAULT 1.0,
    outcomes UUID[] NOT NULL DEFAULT '{}',
    difficulty VARCHAR(30) DEFAULT 'medium'
        CHECK (difficulty IN ('easy', 'medium', 'hard')),
    sequence INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.assessment_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    assessment_id UUID NOT NULL REFERENCES public.curriculum_v1_assessments(id) ON DELETE CASCADE,
    class_id UUID NOT NULL,
    section_ids TEXT[] NOT NULL DEFAULT '{}',
    student_ids UUID[] NOT NULL DEFAULT '{}',
    available_from TIMESTAMPTZ NOT NULL,
    due_at TIMESTAMPTZ NOT NULL,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.assessment_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    assignment_id UUID NOT NULL REFERENCES public.assessment_assignments(id) ON DELETE CASCADE,
    student_id UUID NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'in_progress'
        CHECK (status IN ('in_progress', 'submitted', 'graded', 'abandoned')),
    answers JSONB NOT NULL DEFAULT '[]'::jsonb,
    score NUMERIC(6,2),
    idempotency_key VARCHAR(100),
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    submitted_at TIMESTAMPTZ,
    graded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ════════════════════════════════════════════════════════════════════
-- 6. RESOURCES & ATTACHMENTS (Sections 12 & 13)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.learning_resources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    resource_type VARCHAR(50) NOT NULL
        CHECK (resource_type IN ('pdf', 'image', 'video', 'audio', 'worksheet', 'presentation', 'external_link', 'interactive', 'teacher_guide', 'student_material')),
    storage_provider VARCHAR(50) NOT NULL DEFAULT 'supabase'
        CHECK (storage_provider IN ('r2', 'supabase', 'external')),
    object_key TEXT,
    external_url TEXT,
    mime_type VARCHAR(100),
    size_bytes BIGINT,
    checksum VARCHAR(64),
    upload_status VARCHAR(30) NOT NULL DEFAULT 'pending'
        CHECK (upload_status IN ('pending', 'ready', 'failed')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.resource_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    resource_id UUID NOT NULL REFERENCES public.learning_resources(id) ON DELETE CASCADE,
    entity_type VARCHAR(50) NOT NULL
        CHECK (entity_type IN ('curriculum', 'grade', 'subject', 'unit', 'chapter', 'lesson', 'lesson_plan', 'activity', 'assessment', 'question', 'outcome')),
    entity_id UUID NOT NULL,
    purpose VARCHAR(50) NOT NULL DEFAULT 'student_material',
    sequence INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ════════════════════════════════════════════════════════════════════
-- 7. PROGRESS, DELIVERY & EVIDENCE (Sections 14, 15, 16, 17, 18, 19)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.lesson_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    lesson_id UUID NOT NULL REFERENCES public.curriculum_nodes(id) ON DELETE CASCADE,
    class_id UUID NOT NULL,
    section_id UUID,
    teacher_id UUID NOT NULL REFERENCES public.users(id) ON DELETE SET NULL,
    planned_date DATE NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'planned'
        CHECK (status IN ('planned', 'in_progress', 'completed', 'cancelled')),
    actual_duration_minutes INTEGER,
    coverage_percentage NUMERIC(5,2) DEFAULT 0.0,
    teacher_notes TEXT,
    outcomes_covered UUID[] NOT NULL DEFAULT '{}',
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.student_outcome_progress (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL,
    outcome_id UUID NOT NULL REFERENCES public.learning_outcomes(id) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL DEFAULT 'not_started'
        CHECK (status IN ('not_started', 'introduced', 'developing', 'proficient', 'mastered', 'needs_remediation')),
    mastery_score NUMERIC(5,2) DEFAULT 0.0,
    confidence NUMERIC(4,3) DEFAULT 0.000,
    evidence_count INTEGER NOT NULL DEFAULT 0,
    last_assessed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_student_outcome UNIQUE (school_id, student_id, outcome_id)
);

CREATE TABLE IF NOT EXISTS public.progress_evidence (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL,
    outcome_id UUID NOT NULL REFERENCES public.learning_outcomes(id) ON DELETE CASCADE,
    source_type VARCHAR(50) NOT NULL
        CHECK (source_type IN ('assessment', 'quiz', 'worksheet', 'project', 'activity', 'teacher_observation', 'homework', 'oral', 'AI_analysis')),
    source_id UUID,
    score NUMERIC(6,2) NOT NULL,
    max_score NUMERIC(6,2) NOT NULL,
    ai_generated BOOLEAN NOT NULL DEFAULT false,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.student_remediation_plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    student_id UUID NOT NULL,
    outcome_ids UUID[] NOT NULL DEFAULT '{}',
    reason TEXT NOT NULL,
    strategy TEXT NOT NULL,
    recommended_resources UUID[] NOT NULL DEFAULT '{}',
    status VARCHAR(50) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'completed', 'abandoned')),
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ════════════════════════════════════════════════════════════════════
-- 8. SCHOOL OVERRIDES & AUDIT TRAIL (Sections 28 & 32)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.school_curriculum_overrides_v1 (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    curriculum_id UUID NOT NULL REFERENCES public.curricula(id) ON DELETE CASCADE,
    base_entity_type VARCHAR(50) NOT NULL,
    base_entity_id UUID NOT NULL,
    override_type VARCHAR(50) NOT NULL
        CHECK (override_type IN ('replace', 'hide', 'append', 'reorder')),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    effective_from TIMESTAMPTZ,
    effective_until TIMESTAMPTZ,
    status VARCHAR(30) NOT NULL DEFAULT 'active'
        CHECK (status IN ('draft', 'active', 'inactive')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.curriculum_audit_logs_v1 (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER,
    actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID NOT NULL,
    before JSONB,
    after JSONB,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
    request_id VARCHAR(100)
);

CREATE INDEX IF NOT EXISTS idx_audit_v1_entity ON public.curriculum_audit_logs_v1(entity_type, entity_id);

-- ════════════════════════════════════════════════════════════════════
-- 9. AI PROPOSALS & IDEMPOTENCY & EVENTS (Sections 40, 42, 44)
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.ai_curriculum_proposals (
    proposal_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID NOT NULL,
    generated_content JSONB NOT NULL,
    model VARCHAR(100) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'accepted', 'rejected')),
    reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.curriculum_idempotency_keys (
    key VARCHAR(128) PRIMARY KEY,
    school_id INTEGER,
    request_path VARCHAR(255) NOT NULL,
    response_status INTEGER NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
);

CREATE TABLE IF NOT EXISTS public.curriculum_domain_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type VARCHAR(100) NOT NULL,
    school_id INTEGER NOT NULL,
    entity_id UUID NOT NULL,
    version_id UUID,
    actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_events_type_school ON public.curriculum_domain_events(type, school_id);

COMMIT;
