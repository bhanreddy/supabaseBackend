-- ════════════════════════════════════════════════════════════════════
-- MIGRATION: 20260922_v455_rbac_v2_architecture.sql
-- DESCRIPTION: Multi-Tenant RBAC/ReBAC V2 Authorization Architecture
-- TARGET: Supabase PostgreSQL
-- PILOT RESTRICTION: Isolated strictly to school_id = 1
-- STRATEGY: Additive Expand (Zero drops of legacy tables or columns)
-- ════════════════════════════════════════════════════════════════════

-- STEP 1: PILOT CONFIGURATION REGISTRY
-- ════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rbac_pilot_config (
    school_id INTEGER PRIMARY KEY REFERENCES public.schools(id) ON DELETE RESTRICT,
    mode VARCHAR(32) NOT NULL DEFAULT 'SHADOW' CHECK (mode IN ('DISABLED', 'SHADOW', 'ENFORCED')),
    enforce_school_1 BOOLEAN NOT NULL DEFAULT false,
    activated_at TIMESTAMPTZ,
    activated_by UUID REFERENCES auth.users(id),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed Pilot School 1 in initial SHADOW mode
INSERT INTO public.rbac_pilot_config (school_id, mode, enforce_school_1, notes)
VALUES (1, 'SHADOW', false, 'Pilot tenant configuration for School ID 1')
ON CONFLICT (school_id) DO NOTHING;


-- STEP 2: CANONICAL RBAC ENTITIES
-- ════════════════════════════════════════════════════════════════════

-- 2.1 Canonical Roles
CREATE TABLE IF NOT EXISTS public.rbac_roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(128) NOT NULL,
    category VARCHAR(32) NOT NULL CHECK (category IN ('GLOBAL', 'SCHOOL_MANAGEMENT', 'ACADEMIC', 'OPERATIONAL', 'COMMUNITY')),
    is_system BOOLEAN NOT NULL DEFAULT true,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2.2 Atomic Capability Permissions
CREATE TABLE IF NOT EXISTS public.rbac_permissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(128) NOT NULL UNIQUE,
    domain VARCHAR(64) NOT NULL,
    resource VARCHAR(64) NOT NULL,
    action VARCHAR(64) NOT NULL,
    risk_level VARCHAR(16) NOT NULL DEFAULT 'LOW' CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rbac_permissions_domain ON public.rbac_permissions(domain);
CREATE INDEX IF NOT EXISTS idx_rbac_permissions_risk ON public.rbac_permissions(risk_level);

-- 2.3 Role Permissions Junction
CREATE TABLE IF NOT EXISTS public.rbac_role_permissions (
    role_id UUID NOT NULL REFERENCES public.rbac_roles(id) ON DELETE CASCADE,
    permission_id UUID NOT NULL REFERENCES public.rbac_permissions(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (role_id, permission_id)
);

-- 2.4 Scoped User Role Assignments
CREATE TABLE IF NOT EXISTS public.rbac_user_role_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role_id UUID NOT NULL REFERENCES public.rbac_roles(id) ON DELETE RESTRICT,
    school_id INTEGER REFERENCES public.schools(id) ON DELETE RESTRICT,
    scope_type VARCHAR(32) NOT NULL DEFAULT 'SCHOOL' CHECK (
        scope_type IN ('GLOBAL', 'SCHOOL', 'GRADE', 'CLASS', 'SECTION', 'SUBJECT', 'STUDENT', 'SELF', 'OWN_CHILDREN', 'CURRICULUM_PRODUCT', 'CURRICULUM_VERSION', 'ASSIGNED_CONTENT')
    ),
    scope_id UUID,
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'EXPIRED', 'REVOKED')),
    assigned_by UUID REFERENCES auth.users(id),
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_rbac_user_role_scope UNIQUE NULLS NOT DISTINCT (
        user_id, role_id, school_id, scope_type, scope_id
    )
);

CREATE INDEX IF NOT EXISTS idx_rbac_user_assignments_active 
ON public.rbac_user_role_assignments(user_id, school_id, status)
WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_rbac_user_assignments_school
ON public.rbac_user_role_assignments(school_id)
WHERE school_id IS NOT NULL;

-- 2.5 Security Audit Log
CREATE TABLE IF NOT EXISTS public.rbac_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id UUID NOT NULL,
    school_id INTEGER,
    action VARCHAR(64) NOT NULL,
    permission_code VARCHAR(128),
    resource_type VARCHAR(64),
    resource_id VARCHAR(128),
    decision VARCHAR(32) NOT NULL CHECK (decision IN ('ALLOW', 'DENY', 'SHADOW_MATCH', 'SHADOW_MISMATCH')),
    reason TEXT,
    legacy_decision VARCHAR(16),
    rbac_v2_decision VARCHAR(16),
    request_id VARCHAR(128),
    ip_address INET,
    user_agent TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rbac_audit_school_created ON public.rbac_audit_logs(school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rbac_audit_decision ON public.rbac_audit_logs(decision);
CREATE INDEX IF NOT EXISTS idx_rbac_audit_actor ON public.rbac_audit_logs(actor_id);


-- STEP 3: DEFENSIVE PILOT BOUNDARY TRIGGER
-- ════════════════════════════════════════════════════════════════════
-- Strictly blocks insertion of any tenant role assignments for non-pilot schools
CREATE OR REPLACE FUNCTION public.check_rbac_pilot_assignment_boundary()
RETURNS TRIGGER AS $$
BEGIN
    -- Global roles have school_id IS NULL
    IF NEW.school_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- Strict Pilot Boundary: Only school_id = 1 may receive RBAC V2 assignments during pilot
    IF NEW.school_id != 1 THEN
        RAISE EXCEPTION 'RBAC_PILOT_VIOLATION: Attempted to create RBAC V2 assignment for non-pilot school_id %', NEW.school_id
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_rbac_pilot_assignment_boundary ON public.rbac_user_role_assignments;
CREATE TRIGGER trg_rbac_pilot_assignment_boundary
BEFORE INSERT OR UPDATE ON public.rbac_user_role_assignments
FOR EACH ROW EXECUTE FUNCTION public.check_rbac_pilot_assignment_boundary();


-- STEP 4: TENANT-CONDITIONAL RLS FOR STUDENTS
-- ════════════════════════════════════════════════════════════════════
-- For non-pilot schools (school_id != 1): 100% legacy wildcard behavior preserved.
-- For pilot school (school_id = 1): Scoped ReBAC rules enforced when pilot is active.
CREATE OR REPLACE FUNCTION public.rbac_can_read_student(target_student_id UUID, target_school_id INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
    curr_user_id UUID := auth.uid();
    curr_school_id INTEGER := public.auth_school_id();
    pilot_enforced BOOLEAN;
    is_mgmt BOOLEAN;
    is_self BOOLEAN;
    is_linked_parent BOOLEAN;
    is_assigned_teacher BOOLEAN;
BEGIN
    -- 1. Infrastructure and SuperAdmin bypass
    IF (auth.role() = 'service_role') OR public.is_super_admin() THEN
        RETURN TRUE;
    END IF;

    -- 2. Tenant matching invariant
    IF curr_school_id IS NULL OR target_school_id != curr_school_id THEN
        RETURN FALSE;
    END IF;

    -- 3. Non-Pilot Schools (IDs 12+): 100% Legacy Wildcard Preserved
    IF target_school_id != 1 THEN
        RETURN TRUE;
    END IF;

    -- 4. School 1 Pilot Check: If pilot not enforced, fallback to legacy
    SELECT enforce_school_1 INTO pilot_enforced 
    FROM public.rbac_pilot_config 
    WHERE school_id = 1;

    IF pilot_enforced IS NOT TRUE THEN
        RETURN TRUE; -- Shadow mode: allow read to prevent user breakage
    END IF;

    -- 5. School 1 Enforced ReBAC Logic:
    -- 5.1 School Management has full school visibility
    SELECT EXISTS (
        SELECT 1 FROM public.rbac_user_role_assignments ura
        JOIN public.rbac_roles r ON r.id = ura.role_id
        WHERE ura.user_id = curr_user_id 
          AND ura.school_id = 1 
          AND ura.status = 'ACTIVE'
          AND r.code = 'SCHOOL_MANAGEMENT'
    ) INTO is_mgmt;
    IF is_mgmt THEN RETURN TRUE; END IF;

    -- 5.2 Student can read SELF only
    SELECT EXISTS (
        SELECT 1 FROM public.students s
        WHERE s.id = target_student_id AND s.auth_user_id = curr_user_id
    ) INTO is_self;
    IF is_self THEN RETURN TRUE; END IF;

    -- 5.3 Parent can read LINKED CHILDREN only
    SELECT EXISTS (
        SELECT 1 FROM public.student_parents sp
        JOIN public.parents p ON p.id = sp.parent_id
        JOIN public.users u ON u.person_id = p.person_id
        WHERE sp.student_id = target_student_id 
          AND sp.school_id = 1
          AND sp.deleted_at IS NULL
          AND u.id = curr_user_id
    ) INTO is_linked_parent;
    IF is_linked_parent THEN RETURN TRUE; END IF;

    -- 5.4 Teacher can read students in ASSIGNED SECTIONS only
    SELECT EXISTS (
        SELECT 1 FROM public.student_enrollments se
        JOIN public.class_sections cs ON cs.id = se.class_section_id
        JOIN public.staff st ON st.id = cs.class_teacher_id
        JOIN public.users u ON u.person_id = st.person_id
        WHERE se.student_id = target_student_id 
          AND se.school_id = 1
          AND se.deleted_at IS NULL
          AND u.id = curr_user_id
    ) INTO is_assigned_teacher;
    IF is_assigned_teacher THEN RETURN TRUE; END IF;

    -- Subject Teacher can also read
    SELECT EXISTS (
        SELECT 1 FROM public.student_enrollments se
        JOIN public.class_subjects csub ON csub.class_section_id = se.class_section_id
        JOIN public.staff st ON st.id = csub.teacher_id
        JOIN public.users u ON u.person_id = st.person_id
        WHERE se.student_id = target_student_id 
          AND se.school_id = 1
          AND se.deleted_at IS NULL
          AND u.id = curr_user_id
    ) INTO is_assigned_teacher;
    IF is_assigned_teacher THEN RETURN TRUE; END IF;

    -- Otherwise: DENY BY DEFAULT
    RETURN FALSE;
END;
$$;

-- Apply to students table
DROP POLICY IF EXISTS "Tenant isolation: read own school" ON public.students;
CREATE POLICY "Tenant isolation: read own school" ON public.students
FOR SELECT TO public
USING (public.rbac_can_read_student(id, school_id));
