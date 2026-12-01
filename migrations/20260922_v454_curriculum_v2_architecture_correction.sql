-- ====================================================================
-- CURRICULUM V2
-- ENVIRONMENT-SAFE MIGRATION
--
-- DO NOT RUN MANUALLY AGAINST PRODUCTION
--
-- Expected predecessor: 20260921_v453_curriculum_seed_reference.sql
-- Expected migration runner: scripts/migrate_release.js / scripts/run_curriculum_migrations.js
-- Transaction requirement: YES (Single transaction)
-- Rollback model: Additive correction / Soft deprecation / Feature-flag gating
-- Validation: SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'curriculum_v2_%' OR table_name LIKE 'curriculum_template_%'
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- ════════════════════════════════════════════════════════════════════
-- STEP 1: RETIRE EMPTY V447-V453 EXPERIMENTAL DRAFT TABLES
-- All tables verified to contain ZERO tenant rows in production catalog.
-- ════════════════════════════════════════════════════════════════════

DROP VIEW IF EXISTS public.v_curriculum_class_mapping CASCADE;
DROP VIEW IF EXISTS public.v_curriculum_subject_mapping CASCADE;
DROP FUNCTION IF EXISTS public.check_curriculum_version_immutability() CASCADE;

-- Drop draft junction tables
DROP TABLE IF EXISTS public.assessment_competency CASCADE;
DROP TABLE IF EXISTS public.assessment_objective CASCADE;
DROP TABLE IF EXISTS public.assessment_resource CASCADE;
DROP TABLE IF EXISTS public.activity_resource CASCADE;
DROP TABLE IF EXISTS public.lesson_resource CASCADE;
DROP TABLE IF EXISTS public.lesson_assessment CASCADE;
DROP TABLE IF EXISTS public.lesson_activity CASCADE;
DROP TABLE IF EXISTS public.lesson_competency CASCADE;
DROP TABLE IF EXISTS public.lesson_objective CASCADE;
DROP TABLE IF EXISTS public.objective_competency CASCADE;
DROP TABLE IF EXISTS public.curriculum_translations CASCADE;

-- Drop draft experience & hierarchy
DROP TABLE IF EXISTS public.resource CASCADE;
DROP TABLE IF EXISTS public.assessment CASCADE;
DROP TABLE IF EXISTS public.activity CASCADE;
DROP TABLE IF EXISTS public.competency CASCADE;
DROP TABLE IF EXISTS public.objective CASCADE;
DROP TABLE IF EXISTS public.lesson CASCADE;
DROP TABLE IF EXISTS public.chapter CASCADE;
DROP TABLE IF EXISTS public.unit CASCADE;

-- Drop draft offerings & root
-- CRITICAL NOTE: public.subjects and public.classes (production tables) remain completely UNTOUCHED
DROP TABLE IF EXISTS public.grade_subject CASCADE;
DROP TABLE IF EXISTS public.subject CASCADE;
DROP TABLE IF EXISTS public.grade CASCADE;
DROP TABLE IF EXISTS public.curriculum_version CASCADE;
DROP TABLE IF EXISTS public.curriculum CASCADE;


-- ════════════════════════════════════════════════════════════════════
-- STEP 2: PLATFORM TEMPLATE CATALOG DOMAIN (Global NexSyrus Templates)
-- Isolated from tenant domain. No school_id column.
-- ════════════════════════════════════════════════════════════════════

-- 1. Template Programs
CREATE TABLE public.curriculum_template_programs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(50) NOT NULL,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    board_or_framework VARCHAR(100) NOT NULL,
    default_language VARCHAR(10) NOT NULL DEFAULT 'en',
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_program_code UNIQUE (code)
);

-- 2. Template Versions
CREATE TABLE public.curriculum_template_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_program_id UUID NOT NULL REFERENCES public.curriculum_template_programs(id) ON DELETE RESTRICT,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    version_label VARCHAR(50) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'PUBLISHED', 'RETIRED')),
    change_summary TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_version_number UNIQUE (template_program_id, version_number)
);

-- 3. Template Subject Offerings
CREATE TABLE public.curriculum_template_offerings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_version_id UUID NOT NULL REFERENCES public.curriculum_template_versions(id) ON DELETE RESTRICT,
    standard_grade_level VARCHAR(20) NOT NULL
        CHECK (standard_grade_level IN (
            'NURSERY', 'LKG', 'UKG',
            'GRADE_1', 'GRADE_2', 'GRADE_3', 'GRADE_4', 'GRADE_5',
            'GRADE_6', 'GRADE_7', 'GRADE_8', 'GRADE_9', 'GRADE_10',
            'GRADE_11', 'GRADE_12'
        )),
    canonical_subject_code VARCHAR(50) NOT NULL,
    canonical_subject_name VARCHAR(100) NOT NULL,
    subject_type VARCHAR(30) NOT NULL DEFAULT 'CORE'
        CHECK (subject_type IN ('CORE', 'ELECTIVE', 'CO_CURRICULAR', 'LANGUAGE', 'VOCATIONAL', 'FOUNDATIONAL')),
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_offering UNIQUE (template_version_id, standard_grade_level, canonical_subject_code)
);

-- 4. Template Units
CREATE TABLE public.curriculum_template_units (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    offering_id UUID NOT NULL REFERENCES public.curriculum_template_offerings(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 0 CHECK (estimated_periods >= 0),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_unit_sequence UNIQUE (offering_id, sequence)
);

-- 5. Template Chapters
CREATE TABLE public.curriculum_template_chapters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    unit_id UUID NOT NULL REFERENCES public.curriculum_template_units(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 1 CHECK (estimated_periods >= 0),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_chapter_sequence UNIQUE (unit_id, sequence)
);

-- 6. Template Lessons
CREATE TABLE public.curriculum_template_lessons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chapter_id UUID NOT NULL REFERENCES public.curriculum_template_chapters(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    lesson_type VARCHAR(30) NOT NULL DEFAULT 'THEORY'
        CHECK (lesson_type IN ('THEORY', 'PRACTICAL', 'LAB', 'ACTIVITY', 'REVISION', 'ASSESSMENT', 'PROJECT', 'DISCUSSION')),
    estimated_minutes INTEGER NOT NULL DEFAULT 45 CHECK (estimated_minutes > 0),
    teacher_guidance TEXT,
    student_summary TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_template_lesson_sequence UNIQUE (chapter_id, sequence)
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 3: SCHOOL CURRICULUM DOMAIN (Strict Multi-Tenancy)
-- Every table has school_id INTEGER NOT NULL, UNIQUE (school_id, id),
-- and composite foreign keys to parent nodes.
-- ════════════════════════════════════════════════════════════════════

-- 1. School Curriculum Programs
CREATE TABLE public.curriculum_v2_programs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    board_or_framework VARCHAR(100),
    default_language VARCHAR(10) NOT NULL DEFAULT 'en',
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    source_template_program_id UUID REFERENCES public.curriculum_template_programs(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_program_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_program_code UNIQUE (school_id, code)
);

-- 2. School Curriculum Versions
CREATE TABLE public.curriculum_v2_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    program_id UUID NOT NULL,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    version_label VARCHAR(50) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'REVIEW', 'APPROVED', 'PUBLISHED', 'RETIRED')),
    effective_from DATE,
    effective_to DATE,
    published_at TIMESTAMPTZ,
    source_template_version_id UUID REFERENCES public.curriculum_template_versions(id) ON DELETE SET NULL,
    created_from_version_id UUID,
    change_summary TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_version_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_version_num UNIQUE (school_id, program_id, version_number),
    CONSTRAINT fk_curriculum_v2_version_program FOREIGN KEY (school_id, program_id)
        REFERENCES public.curriculum_v2_programs(school_id, id) ON DELETE RESTRICT,
    CONSTRAINT chk_curriculum_v2_version_dates CHECK (
        effective_to IS NULL OR effective_from IS NULL OR effective_from <= effective_to
    )
);

-- 3. School Class-to-Standard-Grade Mappings (Explicit, Deterministic)
CREATE TABLE public.curriculum_v2_class_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    class_id UUID NOT NULL REFERENCES public.classes(id) ON DELETE RESTRICT,
    standard_grade_level VARCHAR(20) NOT NULL
        CHECK (standard_grade_level IN (
            'NURSERY', 'LKG', 'UKG',
            'GRADE_1', 'GRADE_2', 'GRADE_3', 'GRADE_4', 'GRADE_5',
            'GRADE_6', 'GRADE_7', 'GRADE_8', 'GRADE_9', 'GRADE_10',
            'GRADE_11', 'GRADE_12'
        )),
    verified_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_v2_class_mapping_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_class_mapping UNIQUE (school_id, class_id)
);

-- 4. School Offerings (Version + Class + Subject)
CREATE TABLE public.curriculum_v2_offerings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    version_id UUID NOT NULL,
    class_id UUID NOT NULL REFERENCES public.classes(id) ON DELETE RESTRICT,
    subject_id UUID NOT NULL REFERENCES public.subjects(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    weekly_periods INTEGER NOT NULL DEFAULT 5 CHECK (weekly_periods >= 0),
    estimated_total_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_total_minutes >= 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
    source_template_offering_id UUID REFERENCES public.curriculum_template_offerings(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_offering_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_offering_unique UNIQUE (school_id, version_id, class_id, subject_id),
    CONSTRAINT fk_curriculum_v2_offering_version FOREIGN KEY (school_id, version_id)
        REFERENCES public.curriculum_v2_versions(school_id, id) ON DELETE RESTRICT
);

-- 5. School Curriculum Units
CREATE TABLE public.curriculum_v2_units (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    offering_id UUID NOT NULL,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 0 CHECK (estimated_periods >= 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    source_template_unit_id UUID REFERENCES public.curriculum_template_units(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_unit_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_unit_sequence UNIQUE (school_id, offering_id, sequence),
    CONSTRAINT fk_curriculum_v2_unit_offering FOREIGN KEY (school_id, offering_id)
        REFERENCES public.curriculum_v2_offerings(school_id, id) ON DELETE RESTRICT
);

-- 6. School Curriculum Chapters
CREATE TABLE public.curriculum_v2_chapters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    unit_id UUID NOT NULL,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 1 CHECK (estimated_periods >= 0),
    difficulty_level VARCHAR(20) NOT NULL DEFAULT 'MEDIUM'
        CHECK (difficulty_level IN ('BEGINNER', 'EASY', 'MEDIUM', 'HARD', 'ADVANCED')),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    source_template_chapter_id UUID REFERENCES public.curriculum_template_chapters(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_chapter_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_chapter_sequence UNIQUE (school_id, unit_id, sequence),
    CONSTRAINT fk_curriculum_v2_chapter_unit FOREIGN KEY (school_id, unit_id)
        REFERENCES public.curriculum_v2_units(school_id, id) ON DELETE RESTRICT
);

-- 7. School Curriculum Lessons
CREATE TABLE public.curriculum_v2_lessons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    chapter_id UUID NOT NULL,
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
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    source_template_lesson_id UUID REFERENCES public.curriculum_template_lessons(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_lesson_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_lesson_sequence UNIQUE (school_id, chapter_id, sequence),
    CONSTRAINT fk_curriculum_v2_lesson_chapter FOREIGN KEY (school_id, chapter_id)
        REFERENCES public.curriculum_v2_chapters(school_id, id) ON DELETE RESTRICT
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 4: LEARNING OUTCOMES & PEDAGOGICAL ASSETS
-- ════════════════════════════════════════════════════════════════════

-- 1. Objectives (Bloom's Taxonomy)
CREATE TABLE public.curriculum_v2_objectives (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,
    bloom_level VARCHAR(20) NOT NULL
        CHECK (bloom_level IN ('REMEMBER', 'UNDERSTAND', 'APPLY', 'ANALYZE', 'EVALUATE', 'CREATE')),
    domain VARCHAR(20) NOT NULL DEFAULT 'COGNITIVE'
        CHECK (domain IN ('COGNITIVE', 'AFFECTIVE', 'PSYCHOMOTOR')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_objective_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_objective_code UNIQUE (school_id, code)
);

-- 2. Competencies
CREATE TABLE public.curriculum_v2_competencies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(200) NOT NULL,
    statement TEXT NOT NULL,
    progression_stage VARCHAR(50),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_competency_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_competency_code UNIQUE (school_id, code)
);

-- 3. Activities
CREATE TABLE public.curriculum_v2_activities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    instructions TEXT NOT NULL,
    activity_type VARCHAR(30) NOT NULL DEFAULT 'INDIVIDUAL'
        CHECK (activity_type IN ('INDIVIDUAL', 'PAIR', 'GROUP', 'WHOLE_CLASS', 'EXPERIMENT', 'PROJECT', 'ROLEPLAY')),
    estimated_minutes INTEGER NOT NULL DEFAULT 15 CHECK (estimated_minutes > 0),
    materials_needed JSONB NOT NULL DEFAULT '[]'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_activity_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_activity_code UNIQUE (school_id, code)
);

-- 4. Assessments
CREATE TABLE public.curriculum_v2_assessments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    instructions TEXT,
    assessment_type VARCHAR(30) NOT NULL DEFAULT 'FORMATIVE'
        CHECK (assessment_type IN ('FORMATIVE', 'DIAGNOSTIC', 'SUMMATIVE', 'PEER', 'SELF', 'EXIT_TICKET', 'RUBRIC')),
    max_score NUMERIC(5,2) CHECK (max_score IS NULL OR max_score > 0),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_assessment_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_assessment_code UNIQUE (school_id, code)
);

-- 5. Resources (Pedagogical Assets with Signed Private Storage URLs)
CREATE TABLE public.curriculum_v2_resources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    title VARCHAR(250) NOT NULL,
    resource_type VARCHAR(30) NOT NULL
        CHECK (resource_type IN ('PDF', 'VIDEO', 'SLIDE', 'IMAGE', 'AUDIO', 'DOCUMENT', 'WORKSHEET', 'INTERACTIVE_SIMULATION')),
    storage_path TEXT NOT NULL,
    file_size_bytes BIGINT,
    mime_type VARCHAR(100),
    language_code VARCHAR(10) NOT NULL DEFAULT 'en',
    is_proprietary BOOLEAN NOT NULL DEFAULT true,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_resource_tenant_id UNIQUE (school_id, id)
);

-- 6. Junction Tables (With Strict Tenant Composite Keys)
CREATE TABLE public.curriculum_v2_lesson_objectives (
    school_id INTEGER NOT NULL,
    lesson_id UUID NOT NULL,
    objective_id UUID NOT NULL,
    is_primary BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (school_id, lesson_id, objective_id),
    CONSTRAINT fk_c2_lo_lesson FOREIGN KEY (school_id, lesson_id)
        REFERENCES public.curriculum_v2_lessons(school_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_c2_lo_objective FOREIGN KEY (school_id, objective_id)
        REFERENCES public.curriculum_v2_objectives(school_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.curriculum_v2_lesson_activities (
    school_id INTEGER NOT NULL,
    lesson_id UUID NOT NULL,
    activity_id UUID NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (school_id, lesson_id, activity_id),
    CONSTRAINT fk_c2_la_lesson FOREIGN KEY (school_id, lesson_id)
        REFERENCES public.curriculum_v2_lessons(school_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_c2_la_activity FOREIGN KEY (school_id, activity_id)
        REFERENCES public.curriculum_v2_activities(school_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.curriculum_v2_lesson_assessments (
    school_id INTEGER NOT NULL,
    lesson_id UUID NOT NULL,
    assessment_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (school_id, lesson_id, assessment_id),
    CONSTRAINT fk_c2_las_lesson FOREIGN KEY (school_id, lesson_id)
        REFERENCES public.curriculum_v2_lessons(school_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_c2_las_assessment FOREIGN KEY (school_id, assessment_id)
        REFERENCES public.curriculum_v2_assessments(school_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.curriculum_v2_lesson_resources (
    school_id INTEGER NOT NULL,
    lesson_id UUID NOT NULL,
    resource_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (school_id, lesson_id, resource_id),
    CONSTRAINT fk_c2_lr_lesson FOREIGN KEY (school_id, lesson_id)
        REFERENCES public.curriculum_v2_lessons(school_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_c2_lr_resource FOREIGN KEY (school_id, resource_id)
        REFERENCES public.curriculum_v2_resources(school_id, id) ON DELETE RESTRICT
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 5: ACADEMIC ASSIGNMENT & CLASSROOM EXECUTION DOMAIN
-- ════════════════════════════════════════════════════════════════════

-- 1. Academic Assignments (Curriculum Version bound to Class Section & Academic Year)
CREATE TABLE public.curriculum_v2_academic_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    version_id UUID NOT NULL,
    class_section_id UUID NOT NULL REFERENCES public.class_sections(id) ON DELETE RESTRICT,
    subject_id UUID NOT NULL REFERENCES public.subjects(id) ON DELETE RESTRICT,
    academic_year_id UUID NOT NULL REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    term_id UUID REFERENCES public.academic_terms(id) ON DELETE RESTRICT,
    assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_assignment_tenant_id UNIQUE (school_id, id),
    CONSTRAINT fk_curriculum_v2_assignment_version FOREIGN KEY (school_id, version_id)
        REFERENCES public.curriculum_v2_versions(school_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX uq_curriculum_v2_active_assignment
ON public.curriculum_v2_academic_assignments (school_id, class_section_id, subject_id, academic_year_id)
WHERE is_active = true AND deleted_at IS NULL;

-- 2. Lesson Executions (Real-time Teacher Delivery & Idempotency)
CREATE TABLE public.curriculum_v2_lesson_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    assignment_id UUID NOT NULL,
    lesson_id UUID NOT NULL,
    class_section_id UUID NOT NULL REFERENCES public.class_sections(id) ON DELETE RESTRICT,
    teacher_id UUID NOT NULL REFERENCES public.staff(id) ON DELETE RESTRICT,
    execution_status VARCHAR(30) NOT NULL DEFAULT 'COMPLETED'
        CHECK (execution_status IN ('PLANNED', 'IN_PROGRESS', 'COMPLETED', 'PARTIALLY_COMPLETED', 'SKIPPED')),
    completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    actual_minutes INTEGER CHECK (actual_minutes IS NULL OR actual_minutes >= 0),
    teacher_remarks TEXT,
    client_operation_uuid UUID NOT NULL,
    sync_source VARCHAR(30) NOT NULL DEFAULT 'WEB'
        CHECK (sync_source IN ('WEB', 'MOBILE_ONLINE', 'MOBILE_OFFLINE_SYNC')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_v2_execution_tenant_id UNIQUE (school_id, id),
    CONSTRAINT uq_curriculum_v2_execution_idempotency UNIQUE (school_id, client_operation_uuid),
    CONSTRAINT fk_curriculum_v2_execution_assignment FOREIGN KEY (school_id, assignment_id)
        REFERENCES public.curriculum_v2_academic_assignments(school_id, id) ON DELETE RESTRICT,
    CONSTRAINT fk_curriculum_v2_execution_lesson FOREIGN KEY (school_id, lesson_id)
        REFERENCES public.curriculum_v2_lessons(school_id, id) ON DELETE RESTRICT
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 6: AI GOVERNANCE & AUDIT TRAIL DOMAIN
-- ════════════════════════════════════════════════════════════════════

-- 1. AI Generation Runs
CREATE TABLE public.curriculum_v2_ai_generation_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    target_entity_type VARCHAR(50) NOT NULL
        CHECK (target_entity_type IN ('PROGRAM', 'VERSION', 'UNIT', 'CHAPTER', 'LESSON', 'ACTIVITY', 'ASSESSMENT', 'OBJECTIVE')),
    target_entity_id UUID,
    provider VARCHAR(50) NOT NULL,
    model VARCHAR(100) NOT NULL,
    prompt_version VARCHAR(50) NOT NULL,
    input_hash VARCHAR(64) NOT NULL,
    output_hash VARCHAR(64),
    initiated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REJECTED')),
    error_code VARCHAR(50),
    error_message TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_v2_ai_run_tenant_id UNIQUE (school_id, id)
);

-- 2. Audit Events
CREATE TABLE public.curriculum_v2_audit_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    event_type VARCHAR(50) NOT NULL,
    target_entity_type VARCHAR(50) NOT NULL,
    target_entity_id UUID NOT NULL,
    actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    request_id VARCHAR(100),
    before_state JSONB,
    after_state JSONB,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_c2_audit_events_lookup
ON public.curriculum_v2_audit_events (school_id, target_entity_type, target_entity_id, created_at DESC);


-- ════════════════════════════════════════════════════════════════════
-- STEP 7: TENANT INTEGRITY TRIGGERS (Zero-Lock Parent Validation)
-- Ensures references to legacy core tables (classes, subjects,
-- class_sections, staff) belong strictly to the SAME school.
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.check_curriculum_v2_parent_tenant_match()
RETURNS TRIGGER AS $$
DECLARE
    v_parent_school_id INTEGER;
BEGIN
    -- Check class_id if present
    IF TG_TABLE_NAME IN ('curriculum_v2_class_mappings', 'curriculum_v2_offerings') AND NEW.class_id IS NOT NULL THEN
        SELECT school_id INTO v_parent_school_id FROM public.classes WHERE id = NEW.class_id;
        IF v_parent_school_id IS NULL OR v_parent_school_id != NEW.school_id THEN
            RAISE EXCEPTION 'Tenant integrity violation: class % belongs to school %, not %', NEW.class_id, v_parent_school_id, NEW.school_id;
        END IF;
    END IF;

    -- Check subject_id if present
    IF TG_TABLE_NAME IN ('curriculum_v2_offerings', 'curriculum_v2_academic_assignments') AND NEW.subject_id IS NOT NULL THEN
        SELECT school_id INTO v_parent_school_id FROM public.subjects WHERE id = NEW.subject_id;
        IF v_parent_school_id IS NULL OR v_parent_school_id != NEW.school_id THEN
            RAISE EXCEPTION 'Tenant integrity violation: subject % belongs to school %, not %', NEW.subject_id, v_parent_school_id, NEW.school_id;
        END IF;
    END IF;

    -- Check class_section_id if present
    IF TG_TABLE_NAME IN ('curriculum_v2_academic_assignments', 'curriculum_v2_lesson_executions') AND NEW.class_section_id IS NOT NULL THEN
        SELECT school_id INTO v_parent_school_id FROM public.class_sections WHERE id = NEW.class_section_id;
        IF v_parent_school_id IS NULL OR v_parent_school_id != NEW.school_id THEN
            RAISE EXCEPTION 'Tenant integrity violation: class_section % belongs to school %, not %', NEW.class_section_id, v_parent_school_id, NEW.school_id;
        END IF;
    END IF;

    -- Check teacher_id if present
    IF TG_TABLE_NAME = 'curriculum_v2_lesson_executions' AND NEW.teacher_id IS NOT NULL THEN
        SELECT school_id INTO v_parent_school_id FROM public.staff WHERE id = NEW.teacher_id;
        IF v_parent_school_id IS NULL OR v_parent_school_id != NEW.school_id THEN
            RAISE EXCEPTION 'Tenant integrity violation: staff % belongs to school %, not %', NEW.teacher_id, v_parent_school_id, NEW.school_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Attach triggers to NEW curriculum tables only (ZERO lock overhead on core tables)
CREATE TRIGGER trg_c2_class_mapping_tenant
BEFORE INSERT OR UPDATE ON public.curriculum_v2_class_mappings
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_v2_parent_tenant_match();

CREATE TRIGGER trg_c2_offering_tenant
BEFORE INSERT OR UPDATE ON public.curriculum_v2_offerings
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_v2_parent_tenant_match();

CREATE TRIGGER trg_c2_assignment_tenant
BEFORE INSERT OR UPDATE ON public.curriculum_v2_academic_assignments
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_v2_parent_tenant_match();

CREATE TRIGGER trg_c2_execution_tenant
BEFORE INSERT OR UPDATE ON public.curriculum_v2_lesson_executions
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_v2_parent_tenant_match();


-- ════════════════════════════════════════════════════════════════════
-- STEP 8: IMMUTABILITY ENFORCEMENT FOR PUBLISHED VERSIONS
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.check_curriculum_v2_version_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'PUBLISHED' THEN
        -- Allow transition to RETIRED only
        IF NEW.status NOT IN ('PUBLISHED', 'RETIRED') THEN
            RAISE EXCEPTION 'Published version % cannot transition to status %', OLD.id, NEW.status;
        END IF;

        -- Forbid modifying structural identifiers
        IF OLD.program_id != NEW.program_id OR OLD.version_number != NEW.version_number OR OLD.school_id != NEW.school_id THEN
            RAISE EXCEPTION 'Published version % is immutable and cannot alter structural identifiers', OLD.id;
        END IF;
    END IF;

    IF NEW.status = 'PUBLISHED' AND (OLD.status IS NULL OR OLD.status != 'PUBLISHED') THEN
        NEW.published_at = COALESCE(NEW.published_at, now());
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE TRIGGER trg_c2_version_immutability
BEFORE UPDATE ON public.curriculum_v2_versions
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_v2_version_immutability();


-- ════════════════════════════════════════════════════════════════════
-- STEP 9: ROW LEVEL SECURITY POLICIES (Defense-In-Depth, Zero USING (true))
-- ════════════════════════════════════════════════════════════════════

-- Enable and Force RLS on all tables
DO $$
DECLARE
    tbl text;
    c2_tables text[] := ARRAY[
        'curriculum_v2_programs', 'curriculum_v2_versions', 'curriculum_v2_class_mappings',
        'curriculum_v2_offerings', 'curriculum_v2_units', 'curriculum_v2_chapters',
        'curriculum_v2_lessons', 'curriculum_v2_objectives', 'curriculum_v2_competencies',
        'curriculum_v2_activities', 'curriculum_v2_assessments', 'curriculum_v2_resources',
        'curriculum_v2_lesson_objectives', 'curriculum_v2_lesson_activities',
        'curriculum_v2_lesson_assessments', 'curriculum_v2_lesson_resources',
        'curriculum_v2_academic_assignments', 'curriculum_v2_lesson_executions',
        'curriculum_v2_ai_generation_runs', 'curriculum_v2_audit_events'
    ];
BEGIN
    FOREACH tbl IN ARRAY c2_tables LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

        -- Strict tenant select policy: NO USING (true)
        EXECUTE format('
            CREATE POLICY %I_tenant_select ON public.%I
            FOR SELECT TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR school_id = public.auth_school_id()
            )
        ', tbl, tbl);

        -- Strict tenant write policy
        EXECUTE format('
            CREATE POLICY %I_tenant_modify ON public.%I
            FOR ALL TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR (
                    school_id = public.auth_school_id()
                    AND public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
                )
            )
            WITH CHECK (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR (
                    school_id = public.auth_school_id()
                    AND public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
                )
            )
        ', tbl, tbl);
    END LOOP;
END $$;

-- RLS for Platform Templates (Read-only for authenticated users, modify for super-admin/service-role)
DO $$
DECLARE
    tbl text;
    tmpl_tables text[] := ARRAY[
        'curriculum_template_programs', 'curriculum_template_versions',
        'curriculum_template_offerings', 'curriculum_template_units',
        'curriculum_template_chapters', 'curriculum_template_lessons'
    ];
BEGIN
    FOREACH tbl IN ARRAY tmpl_tables LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

        EXECUTE format('
            CREATE POLICY %I_template_read ON public.%I
            FOR SELECT TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR status = ''PUBLISHED''
            )
        ', tbl, tbl);

        EXECUTE format('
            CREATE POLICY %I_template_modify ON public.%I
            FOR ALL TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
            )
            WITH CHECK (
                auth.role() = ''service_role''
                OR public.is_super_admin()
            )
        ', tbl, tbl);
    END LOOP;
END $$;

COMMIT;
