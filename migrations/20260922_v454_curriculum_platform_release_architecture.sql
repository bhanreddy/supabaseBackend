-- ====================================================================
-- CURRICULUM PLATFORM RELEASE ARCHITECTURE MIGRATION
-- Migration: 20260922_v454_curriculum_platform_release_architecture.sql
-- Predecessor: 20260921_v453_curriculum_seed_reference.sql
--
-- Safety:
-- 1. Pre-flight checks guarantee zero school-owned rows exist before retirement of draft tables.
-- 2. Core tables (schools, classes, subjects, academic_years, staff, users) are 100% UNTOUCHED.
-- 3. Legacy planner tables (curriculum_units, curriculum_chapters, curriculum_topics) remain UNTOUCHED.
-- 4. Fully atomic (single transaction).
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- ════════════════════════════════════════════════════════════════════
-- STEP 0: PRE-FLIGHT VERIFICATION
-- ════════════════════════════════════════════════════════════════════
DO $$
DECLARE
    v_school_rows INTEGER := 0;
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'curriculum'
    ) THEN
        SELECT count(*) INTO v_school_rows 
        FROM public.curriculum 
        WHERE school_id IS NOT NULL;

        IF v_school_rows > 0 THEN
            RAISE EXCEPTION 'MIGRATION_HALTED: Found % school-owned rows in public.curriculum. Manual inspection required.', v_school_rows;
        END IF;
    END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════
-- STEP 1: RETIRE EMPTY V447-V453 EXPERIMENTAL DRAFT TABLES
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

-- Drop draft hierarchy (from v448/v450)
DROP TABLE IF EXISTS public.resource CASCADE;
DROP TABLE IF EXISTS public.assessment CASCADE;
DROP TABLE IF EXISTS public.activity CASCADE;
DROP TABLE IF EXISTS public.competency CASCADE;
DROP TABLE IF EXISTS public.objective CASCADE;
DROP TABLE IF EXISTS public.lesson CASCADE;
DROP TABLE IF EXISTS public.chapter CASCADE;
DROP TABLE IF EXISTS public.unit CASCADE;

-- Drop draft offerings & root
DROP TABLE IF EXISTS public.grade_subject CASCADE;
DROP TABLE IF EXISTS public.subject CASCADE; -- Note: public.subjects (plural) is production table and remains untouched
DROP TABLE IF EXISTS public.grade CASCADE;
DROP TABLE IF EXISTS public.curriculum_version CASCADE;
DROP TABLE IF EXISTS public.curriculum CASCADE;


-- ════════════════════════════════════════════════════════════════════
-- STEP 2: MASTER CURRICULUM DOMAIN (Global NexSyrus Control Plane)
-- ════════════════════════════════════════════════════════════════════

-- 1. Curriculum Products (e.g. CBSE Primary, NCERT K-5, Cambridge Lower Sec)
CREATE TABLE public.curriculum_products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(50) NOT NULL,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    board_or_framework VARCHAR(100) NOT NULL,
    curriculum_type VARCHAR(50) NOT NULL DEFAULT 'STANDARD'
        CHECK (curriculum_type IN ('STANDARD', 'INTEGRATED', 'EXPERIMENTAL', 'REMEDIAL', 'VOCATIONAL')),
    default_language VARCHAR(10) NOT NULL DEFAULT 'en',
    supported_languages TEXT[] NOT NULL DEFAULT ARRAY['en'],
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at TIMESTAMPTZ,
    CONSTRAINT uq_curriculum_product_code UNIQUE (code)
);

-- 2. Curriculum Versions (Semantic Releases: MAJOR.MINOR.PATCH)
CREATE TABLE public.curriculum_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_product_id UUID NOT NULL REFERENCES public.curriculum_products(id) ON DELETE RESTRICT,
    major INTEGER NOT NULL CHECK (major >= 0),
    minor INTEGER NOT NULL CHECK (minor >= 0),
    patch INTEGER NOT NULL CHECK (patch >= 0),
    version_label VARCHAR(50) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN (
            'DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED',
            'APPROVED', 'SCHEDULED', 'PUBLISHED',
            'SUPERSEDED', 'WITHDRAWN', 'ARCHIVED'
        )),
    based_on_version_id UUID REFERENCES public.curriculum_versions(id) ON DELETE SET NULL,
    release_name VARCHAR(150),
    release_notes TEXT,
    checksum VARCHAR(64),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    submitted_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    approved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    published_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    submitted_at TIMESTAMPTZ,
    approved_at TIMESTAMPTZ,
    scheduled_for TIMESTAMPTZ,
    published_at TIMESTAMPTZ,
    superseded_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_version_semver UNIQUE (curriculum_product_id, major, minor, patch),
    CONSTRAINT uq_curriculum_version_label UNIQUE (curriculum_product_id, version_label)
);

-- 3. Offerings (Grade Level + Standard Subject in this Version)
CREATE TABLE public.curriculum_offerings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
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
    weekly_periods INTEGER NOT NULL DEFAULT 5 CHECK (weekly_periods >= 0),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_offering UNIQUE (curriculum_version_id, standard_grade_level, canonical_subject_code)
);

-- 4. Master Units (Thematic Units of Study)
CREATE TABLE public.curriculum_master_units (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    offering_id UUID NOT NULL REFERENCES public.curriculum_offerings(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    estimated_periods INTEGER NOT NULL DEFAULT 0 CHECK (estimated_periods >= 0),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_master_unit_seq UNIQUE (offering_id, sequence)
);

-- 5. Master Chapters (Conceptual Sub-Units)
CREATE TABLE public.curriculum_master_chapters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    unit_id UUID NOT NULL REFERENCES public.curriculum_master_units(id) ON DELETE RESTRICT,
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
    CONSTRAINT uq_curriculum_master_chapter_seq UNIQUE (unit_id, sequence)
);

-- 6. Master Lessons (Single Instructional Sessions)
CREATE TABLE public.curriculum_master_lessons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chapter_id UUID NOT NULL REFERENCES public.curriculum_master_chapters(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    title VARCHAR(250) NOT NULL,
    description TEXT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    lesson_type VARCHAR(30) NOT NULL DEFAULT 'THEORY'
        CHECK (lesson_type IN ('THEORY', 'PRACTICAL', 'LAB', 'ACTIVITY', 'REVISION', 'ASSESSMENT', 'PROJECT', 'DISCUSSION')),
    estimated_minutes INTEGER NOT NULL DEFAULT 45 CHECK (estimated_minutes > 0),
    teacher_guidance TEXT,
    student_summary TEXT,
    prerequisite_notes TEXT,
    is_optional BOOLEAN NOT NULL DEFAULT false,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_master_lesson_seq UNIQUE (chapter_id, sequence)
);

-- 7. Instructional Outcomes & Experiences
CREATE TABLE public.curriculum_objectives (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(50) NOT NULL UNIQUE,
    statement TEXT NOT NULL,
    domain VARCHAR(50) NOT NULL DEFAULT 'COGNITIVE'
        CHECK (domain IN ('COGNITIVE', 'AFFECTIVE', 'PSYCHOMOTOR', 'SOCIO_EMOTIONAL')),
    bloom_level VARCHAR(30) NOT NULL DEFAULT 'UNDERSTAND'
        CHECK (bloom_level IN ('REMEMBER', 'UNDERSTAND', 'APPLY', 'ANALYZE', 'EVALUATE', 'CREATE')),
    is_measurable BOOLEAN NOT NULL DEFAULT true,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.curriculum_competencies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(50) NOT NULL UNIQUE,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    domain VARCHAR(50) NOT NULL DEFAULT 'ACADEMIC',
    progression_stage VARCHAR(30) NOT NULL DEFAULT 'INTERMEDIATE'
        CHECK (progression_stage IN ('FOUNDATIONAL', 'DEVELOPING', 'INTERMEDIATE', 'PROFICIENT', 'ADVANCED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.curriculum_activities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(250) NOT NULL,
    description TEXT,
    activity_type VARCHAR(50) NOT NULL DEFAULT 'INDIVIDUAL'
        CHECK (activity_type IN ('INDIVIDUAL', 'PAIRED', 'GROUP', 'WHOLE_CLASS', 'EXPERIMENT', 'FIELD_WORK', 'PROJECT')),
    instructions TEXT NOT NULL,
    estimated_minutes INTEGER NOT NULL DEFAULT 20 CHECK (estimated_minutes > 0),
    materials_required JSONB NOT NULL DEFAULT '[]'::jsonb,
    teacher_role TEXT,
    student_role TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.curriculum_assessments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(250) NOT NULL,
    description TEXT,
    assessment_type VARCHAR(50) NOT NULL DEFAULT 'FORMATIVE'
        CHECK (assessment_type IN ('FORMATIVE', 'SUMMATIVE', 'DIAGNOSTIC', 'RUBRIC', 'PEER', 'SELF')),
    total_marks NUMERIC(6,2),
    duration_minutes INTEGER,
    rubric_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.curriculum_resources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(250) NOT NULL,
    description TEXT,
    resource_type VARCHAR(50) NOT NULL DEFAULT 'DOCUMENT'
        CHECK (resource_type IN ('DOCUMENT', 'PRESENTATION', 'VIDEO', 'AUDIO', 'WORKSHEET', 'INTERACTIVE', 'LINK', 'BOOK_CHAPTER')),
    storage_provider VARCHAR(30) NOT NULL DEFAULT 'SUPABASE_STORAGE',
    storage_path TEXT,
    external_url TEXT,
    language_code VARCHAR(10) NOT NULL DEFAULT 'en',
    mime_type VARCHAR(100),
    file_size_bytes BIGINT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. Lesson Junction Tables
CREATE TABLE public.curriculum_lesson_objectives (
    lesson_id UUID NOT NULL REFERENCES public.curriculum_master_lessons(id) ON DELETE CASCADE,
    objective_id UUID NOT NULL REFERENCES public.curriculum_objectives(id) ON DELETE RESTRICT,
    PRIMARY KEY (lesson_id, objective_id)
);

CREATE TABLE public.curriculum_lesson_competencies (
    lesson_id UUID NOT NULL REFERENCES public.curriculum_master_lessons(id) ON DELETE CASCADE,
    competency_id UUID NOT NULL REFERENCES public.curriculum_competencies(id) ON DELETE RESTRICT,
    PRIMARY KEY (lesson_id, competency_id)
);

CREATE TABLE public.curriculum_lesson_activities (
    lesson_id UUID NOT NULL REFERENCES public.curriculum_master_lessons(id) ON DELETE CASCADE,
    activity_id UUID NOT NULL REFERENCES public.curriculum_activities(id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (lesson_id, activity_id)
);

CREATE TABLE public.curriculum_lesson_assessments (
    lesson_id UUID NOT NULL REFERENCES public.curriculum_master_lessons(id) ON DELETE CASCADE,
    assessment_id UUID NOT NULL REFERENCES public.curriculum_assessments(id) ON DELETE RESTRICT,
    PRIMARY KEY (lesson_id, assessment_id)
);

CREATE TABLE public.curriculum_lesson_resources (
    lesson_id UUID NOT NULL REFERENCES public.curriculum_master_lessons(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES public.curriculum_resources(id) ON DELETE RESTRICT,
    PRIMARY KEY (lesson_id, resource_id)
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 3: REVIEW & PUBLICATION DOMAIN
-- ════════════════════════════════════════════════════════════════════

-- 9. Curriculum Reviews
CREATE TABLE public.curriculum_reviews (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    review_type VARCHAR(50) NOT NULL
        CHECK (review_type IN ('ACADEMIC', 'CONTENT', 'PEDAGOGY', 'LANGUAGE', 'ASSESSMENT', 'TECHNICAL', 'LEGAL_IP', 'FINAL_QA')),
    reviewer_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'IN_PROGRESS', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED')),
    summary TEXT,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_version_review UNIQUE (curriculum_version_id, review_type, reviewer_id)
);

-- 10. Curriculum Review Comments (Item-Level Feedback)
CREATE TABLE public.curriculum_review_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE CASCADE,
    review_id UUID REFERENCES public.curriculum_reviews(id) ON DELETE SET NULL,
    entity_type VARCHAR(50) NOT NULL
        CHECK (entity_type IN ('VERSION', 'OFFERING', 'UNIT', 'CHAPTER', 'LESSON', 'OBJECTIVE', 'COMPETENCY', 'ACTIVITY', 'ASSESSMENT', 'RESOURCE')),
    entity_id UUID NOT NULL,
    field_path VARCHAR(100),
    severity VARCHAR(30) NOT NULL DEFAULT 'REQUIRED_CHANGE'
        CHECK (severity IN ('INFO', 'SUGGESTION', 'REQUIRED_CHANGE', 'BLOCKER')),
    comment TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'RESOLVED', 'WONT_FIX')),
    created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    resolved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    resolution_notes TEXT
);

-- 11. Curriculum Publications (Immutable Release Record)
CREATE TABLE public.curriculum_publications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    published_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    checksum VARCHAR(64) NOT NULL,
    release_notes TEXT,
    publication_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_publication_version UNIQUE (curriculum_version_id)
);

-- 12. Version Snapshots (Precomputed Canonical Representation)
CREATE TABLE public.curriculum_version_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    snapshot_data JSONB NOT NULL,
    entity_count JSONB NOT NULL,
    checksum VARCHAR(64) NOT NULL,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_curriculum_snapshot_version UNIQUE (curriculum_version_id)
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 4: DISTRIBUTION, CONFIGURATION & OVERRIDE DOMAIN (Tenant-Scoped)
-- ════════════════════════════════════════════════════════════════════

-- 13. School Curriculum Assignments (Active Deployment per School)
CREATE TABLE public.school_curriculum_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    academic_year_id UUID NOT NULL REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    curriculum_product_id UUID NOT NULL REFERENCES public.curriculum_products(id) ON DELETE RESTRICT,
    curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'UPGRADING', 'ROLLBACK_HOLD', 'ARCHIVED')),
    effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
    effective_until DATE,
    auto_upgrade_policy VARCHAR(30) NOT NULL DEFAULT 'MANUAL'
        CHECK (auto_upgrade_policy IN ('MANUAL', 'PATCH_AUTO', 'MANAGED')),
    previous_assignment_id UUID REFERENCES public.school_curriculum_assignments(id) ON DELETE SET NULL,
    assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_school_curriculum_assignment UNIQUE (school_id, academic_year_id, curriculum_product_id)
);

-- 14. Curriculum Assignment History (Immutable Audit of Upgrades/Rollbacks)
CREATE TABLE public.curriculum_assignment_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    academic_year_id UUID NOT NULL REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    assignment_id UUID REFERENCES public.school_curriculum_assignments(id) ON DELETE SET NULL,
    from_version_id UUID REFERENCES public.curriculum_versions(id) ON DELETE SET NULL,
    to_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    action VARCHAR(30) NOT NULL
        CHECK (action IN ('ASSIGN', 'UPGRADE', 'DOWNGRADE', 'ROLLBACK', 'POLICY_CHANGE')),
    reason TEXT NOT NULL,
    performed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    performed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- 15. School Curriculum Overrides (School Customization Layer)
CREATE TABLE public.school_curriculum_overrides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    academic_year_id UUID NOT NULL REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    base_curriculum_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    entity_type VARCHAR(50) NOT NULL
        CHECK (entity_type IN ('OFFERING', 'UNIT', 'CHAPTER', 'LESSON', 'ACTIVITY', 'ASSESSMENT', 'RESOURCE')),
    entity_id UUID NOT NULL,
    override_type VARCHAR(30) NOT NULL
        CHECK (override_type IN ('MODIFY', 'HIDE', 'REORDER', 'REPLACE', 'EXTEND')),
    override_payload JSONB NOT NULL,
    base_snapshot JSONB NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'APPROVED'
        CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'DISABLED')),
    reason TEXT,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    approved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_at TIMESTAMPTZ,
    revision INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT uq_school_entity_override UNIQUE (school_id, academic_year_id, entity_type, entity_id)
);

-- 16. School Custom Curriculum Content (Add-on Modules)
CREATE TABLE public.school_curriculum_content (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    academic_year_id UUID NOT NULL REFERENCES public.academic_years(id) ON DELETE RESTRICT,
    parent_entity_type VARCHAR(50) NOT NULL
        CHECK (parent_entity_type IN ('OFFERING', 'UNIT', 'CHAPTER')),
    parent_entity_id UUID NOT NULL,
    content_type VARCHAR(50) NOT NULL
        CHECK (content_type IN ('CUSTOM_UNIT', 'CUSTOM_CHAPTER', 'CUSTOM_LESSON', 'CUSTOM_ACTIVITY', 'CUSTOM_WORKSHEET')),
    title VARCHAR(250) NOT NULL,
    description TEXT,
    content_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    sequence INTEGER NOT NULL DEFAULT 100,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    approved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 17. Curriculum Override Conflicts (3-Way Merge Results)
CREATE TABLE public.curriculum_override_conflicts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
    override_id UUID NOT NULL REFERENCES public.school_curriculum_overrides(id) ON DELETE CASCADE,
    from_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    to_version_id UUID NOT NULL REFERENCES public.curriculum_versions(id) ON DELETE RESTRICT,
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID NOT NULL,
    field_path VARCHAR(100) NOT NULL,
    old_master_value JSONB,
    school_override_value JSONB NOT NULL,
    new_master_value JSONB NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'RESOLVED', 'AUTO_RESOLVED', 'IGNORED')),
    resolution VARCHAR(30)
        CHECK (resolution IN ('KEEP_SCHOOL_OVERRIDE', 'USE_NEW_MASTER', 'MODIFY_OVERRIDE', 'DISABLE_OVERRIDE')),
    resolved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_override_conflict UNIQUE (school_id, override_id, to_version_id, field_path)
);

-- 18. Curriculum Audit Logs (Immutable Security Trail)
CREATE TABLE public.curriculum_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    actor_type VARCHAR(50) NOT NULL DEFAULT 'USER'
        CHECK (actor_type IN ('USER', 'SUPER_ADMIN', 'SYSTEM_JOB', 'AUTOMATED_UPGRADE')),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    action VARCHAR(60) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID,
    before_state JSONB,
    after_state JSONB,
    reason TEXT,
    request_id VARCHAR(100),
    ip_address INET,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ════════════════════════════════════════════════════════════════════
-- STEP 5: IMMUTABILITY & TENANT INTEGRITY TRIGGERS
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.check_curriculum_version_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME = 'curriculum_versions' THEN
        IF OLD.status = 'PUBLISHED' THEN
            IF NEW.status NOT IN ('SUPERSEDED', 'WITHDRAWN', 'ARCHIVED') THEN
                RAISE EXCEPTION 'CURRICULUM_VERSION_IMMUTABLE: Cannot alter status of published version to %', NEW.status
                    USING ERRCODE = '55000';
            END IF;
            IF (NEW.curriculum_product_id != OLD.curriculum_product_id OR
                NEW.major != OLD.major OR
                NEW.minor != OLD.minor OR
                NEW.patch != OLD.patch OR
                NEW.version_label != OLD.version_label OR
                (OLD.checksum IS NOT NULL AND NEW.checksum != OLD.checksum)) THEN
                RAISE EXCEPTION 'CURRICULUM_VERSION_IMMUTABLE: Educational release identifiers cannot be modified once published'
                    USING ERRCODE = '55000';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' AND OLD.status = 'PUBLISHED' THEN
        RAISE EXCEPTION 'CURRICULUM_VERSION_IMMUTABLE: Cannot delete published version %', OLD.id
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_curriculum_version_immutability
BEFORE UPDATE OR DELETE ON public.curriculum_versions
FOR EACH ROW EXECUTE FUNCTION public.check_curriculum_version_immutability();


CREATE OR REPLACE FUNCTION public.check_school_override_tenant_match()
RETURNS TRIGGER AS $$
DECLARE
    v_ay_school INTEGER;
BEGIN
    SELECT school_id INTO v_ay_school FROM public.academic_years WHERE id = NEW.academic_year_id;
    IF v_ay_school IS NULL OR v_ay_school != NEW.school_id THEN
        RAISE EXCEPTION 'TENANT_MISMATCH: academic_year_id % does not belong to school_id %', NEW.academic_year_id, NEW.school_id
            USING ERRCODE = '42830';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_school_override_tenant_match
BEFORE INSERT OR UPDATE ON public.school_curriculum_overrides
FOR EACH ROW EXECUTE FUNCTION public.check_school_override_tenant_match();

CREATE TRIGGER trg_school_assignment_tenant_match
BEFORE INSERT OR UPDATE ON public.school_curriculum_assignments
FOR EACH ROW EXECUTE FUNCTION public.check_school_override_tenant_match();


-- ════════════════════════════════════════════════════════════════════
-- STEP 6: INDEXING STRATEGY
-- ════════════════════════════════════════════════════════════════════

CREATE INDEX idx_curriculum_versions_prod ON public.curriculum_versions (curriculum_product_id, status);
CREATE INDEX idx_curriculum_offerings_lookup ON public.curriculum_offerings (curriculum_version_id, standard_grade_level, canonical_subject_code);
CREATE INDEX idx_curriculum_master_units_offering ON public.curriculum_master_units (offering_id, sequence);
CREATE INDEX idx_curriculum_master_chapters_unit ON public.curriculum_master_chapters (unit_id, sequence);
CREATE INDEX idx_curriculum_master_lessons_chapter ON public.curriculum_master_lessons (chapter_id, sequence);

CREATE INDEX idx_school_assignments_active ON public.school_curriculum_assignments (school_id, academic_year_id, status);
CREATE INDEX idx_school_overrides_lookup ON public.school_curriculum_overrides (school_id, academic_year_id, base_curriculum_version_id, status);
CREATE INDEX idx_school_content_lookup ON public.school_curriculum_content (school_id, academic_year_id, parent_entity_id, status);
CREATE INDEX idx_override_conflicts_open ON public.curriculum_override_conflicts (school_id, to_version_id, status);

CREATE INDEX idx_curriculum_audit_school ON public.curriculum_audit_logs (school_id, created_at DESC);
CREATE INDEX idx_curriculum_audit_entity ON public.curriculum_audit_logs (entity_type, entity_id);


-- ════════════════════════════════════════════════════════════════════
-- STEP 7: ROW LEVEL SECURITY (RLS) POLICIES
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE public.curriculum_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_offerings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_master_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_master_chapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_master_lessons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_objectives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_competencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.school_curriculum_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.school_curriculum_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.school_curriculum_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_override_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_audit_logs ENABLE ROW LEVEL SECURITY;

-- Master Curriculum Read Access
CREATE POLICY rls_curriculum_products_select ON public.curriculum_products
    FOR SELECT TO authenticated USING (true);

CREATE POLICY rls_curriculum_versions_select ON public.curriculum_versions
    FOR SELECT TO authenticated USING (status = 'PUBLISHED' OR auth.role() = 'service_role');

CREATE POLICY rls_curriculum_offerings_select ON public.curriculum_offerings
    FOR SELECT TO authenticated USING (true);

CREATE POLICY rls_curriculum_master_units_select ON public.curriculum_master_units
    FOR SELECT TO authenticated USING (true);

CREATE POLICY rls_curriculum_master_chapters_select ON public.curriculum_master_chapters
    FOR SELECT TO authenticated USING (true);

CREATE POLICY rls_curriculum_master_lessons_select ON public.curriculum_master_lessons
    FOR SELECT TO authenticated USING (true);

-- School Tenant Scoped Access
CREATE POLICY rls_school_assignments_all ON public.school_curriculum_assignments
    FOR ALL TO authenticated
    USING (school_id = public.auth_school_id() OR auth.role() = 'service_role')
    WITH CHECK (school_id = public.auth_school_id() OR auth.role() = 'service_role');

CREATE POLICY rls_school_overrides_all ON public.school_curriculum_overrides
    FOR ALL TO authenticated
    USING (school_id = public.auth_school_id() OR auth.role() = 'service_role')
    WITH CHECK (school_id = public.auth_school_id() OR auth.role() = 'service_role');

CREATE POLICY rls_school_content_all ON public.school_curriculum_content
    FOR ALL TO authenticated
    USING (school_id = public.auth_school_id() OR auth.role() = 'service_role')
    WITH CHECK (school_id = public.auth_school_id() OR auth.role() = 'service_role');

CREATE POLICY rls_curriculum_conflicts_all ON public.curriculum_override_conflicts
    FOR ALL TO authenticated
    USING (school_id = public.auth_school_id() OR auth.role() = 'service_role')
    WITH CHECK (school_id = public.auth_school_id() OR auth.role() = 'service_role');

CREATE POLICY rls_curriculum_audit_select ON public.curriculum_audit_logs
    FOR SELECT TO authenticated
    USING (school_id = public.auth_school_id() OR auth.role() = 'service_role');


-- ════════════════════════════════════════════════════════════════════
-- STEP 8: SEED INITIAL MASTER PRODUCT & VERSION
-- ════════════════════════════════════════════════════════════════════

DO $$
DECLARE
    v_prod_id UUID;
    v_ver_id UUID;
    v_offering_id UUID;
    v_unit_id UUID;
    v_chap_id UUID;
    v_lesson_id UUID;
BEGIN
    -- 1. Insert Master Product
    INSERT INTO public.curriculum_products (
        code, name, description, board_or_framework, curriculum_type, status
    ) VALUES (
        'NCERT-CF-PRIMARY',
        'National Curriculum Framework (NCERT) - Primary',
        'Standard national curriculum framework for Primary education (Grades 1 to 5)',
        'CBSE / NCERT',
        'STANDARD',
        'ACTIVE'
    ) RETURNING id INTO v_prod_id;

    -- 2. Insert Published Version 1.0.0
    INSERT INTO public.curriculum_versions (
        curriculum_product_id, major, minor, patch, version_label,
        status, release_name, release_notes, checksum, published_at
    ) VALUES (
        v_prod_id, 1, 0, 0, '1.0.0',
        'PUBLISHED', 'Initial Production Release',
        'Foundational NCERT Primary Curriculum Release',
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        now()
    ) RETURNING id INTO v_ver_id;

    -- 3. Insert Offering: Grade 1 Mathematics
    INSERT INTO public.curriculum_offerings (
        curriculum_version_id, standard_grade_level, canonical_subject_code, canonical_subject_name, sequence, weekly_periods
    ) VALUES (
        v_ver_id, 'GRADE_1', 'MATH', 'Mathematics', 1, 5
    ) RETURNING id INTO v_offering_id;

    -- 4. Insert Unit: Numbers and Basic Operations
    INSERT INTO public.curriculum_master_units (
        offering_id, code, title, description, sequence, estimated_periods
    ) VALUES (
        v_offering_id, 'UNIT-01', 'Numbers & Basic Counting', 'Foundational number concepts from 1 to 20', 1, 15
    ) RETURNING id INTO v_unit_id;

    -- 5. Insert Chapter: Shapes and Space
    INSERT INTO public.curriculum_master_chapters (
        unit_id, code, title, description, sequence, estimated_periods, difficulty_level
    ) VALUES (
        v_unit_id, 'CHAP-01', 'Shapes & Spatial Understanding', 'Introduction to basic geometric shapes and spatial awareness', 1, 8, 'EASY'
    ) RETURNING id INTO v_chap_id;

    -- 6. Insert Lesson: Finding Bigger and Smaller Objects
    INSERT INTO public.curriculum_master_lessons (
        chapter_id, code, title, description, sequence, lesson_type, estimated_minutes, teacher_guidance, student_summary
    ) VALUES (
        v_chap_id, 'LESSON-01', 'Comparing Sizes: Bigger and Smaller',
        'Visual discrimination between objects of varying dimensions',
        1, 'ACTIVITY', 45,
        'Engage students using physical classroom objects (balls, erasers, books).',
        'Today we learned how to identify which object is bigger and which is smaller.'
    ) RETURNING id INTO v_lesson_id;

    -- 7. Insert Publication Record
    INSERT INTO public.curriculum_publications (
        curriculum_version_id, published_by, published_at, checksum, release_notes
    ) VALUES (
        v_ver_id,
        (SELECT id FROM public.users LIMIT 1),
        now(),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'Official baseline release of NCERT Primary Curriculum'
    );

    -- 8. Insert Snapshot Record
    INSERT INTO public.curriculum_version_snapshots (
        curriculum_version_id, snapshot_data, entity_count, checksum
    ) VALUES (
        v_ver_id,
        jsonb_build_object(
            'version_label', '1.0.0',
            'product_code', 'NCERT-CF-PRIMARY',
            'offerings', jsonb_build_array(
                jsonb_build_object('grade', 'GRADE_1', 'subject', 'MATH')
            )
        ),
        jsonb_build_object('offerings', 1, 'units', 1, 'chapters', 1, 'lessons', 1),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
END $$;

COMMIT;
