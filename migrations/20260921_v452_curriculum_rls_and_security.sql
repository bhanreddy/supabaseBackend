-- ====================================================================
-- Migration: 20260921_v452_curriculum_rls_and_security.sql
-- Description: Row Level Security Policies, RBAC Permissions, & Feature Flag
-- Risk Level: GREEN (Enforces isolation, additive permissions and feature registration)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. ENABLE AND FORCE ROW LEVEL SECURITY ON ALL CURRICULUM TABLES
ALTER TABLE public.curriculum ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum FORCE ROW LEVEL SECURITY;

ALTER TABLE public.curriculum_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_version FORCE ROW LEVEL SECURITY;

ALTER TABLE public.grade ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.grade FORCE ROW LEVEL SECURITY;

ALTER TABLE public.subject ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subject FORCE ROW LEVEL SECURITY;

ALTER TABLE public.grade_subject ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.grade_subject FORCE ROW LEVEL SECURITY;

ALTER TABLE public.unit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unit FORCE ROW LEVEL SECURITY;

ALTER TABLE public.chapter ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson FORCE ROW LEVEL SECURITY;

ALTER TABLE public.objective ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.objective FORCE ROW LEVEL SECURITY;

ALTER TABLE public.competency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competency FORCE ROW LEVEL SECURITY;

ALTER TABLE public.objective_competency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.objective_competency FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson_objective ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_objective FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson_competency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_competency FORCE ROW LEVEL SECURITY;

ALTER TABLE public.activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_activity FORCE ROW LEVEL SECURITY;

ALTER TABLE public.assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson_assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_assessment FORCE ROW LEVEL SECURITY;

ALTER TABLE public.assessment_objective ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_objective FORCE ROW LEVEL SECURITY;

ALTER TABLE public.assessment_competency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_competency FORCE ROW LEVEL SECURITY;

ALTER TABLE public.resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.resource FORCE ROW LEVEL SECURITY;

ALTER TABLE public.lesson_resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_resource FORCE ROW LEVEL SECURITY;

ALTER TABLE public.activity_resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_resource FORCE ROW LEVEL SECURITY;

ALTER TABLE public.assessment_resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_resource FORCE ROW LEVEL SECURITY;

ALTER TABLE public.curriculum_translations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.curriculum_translations FORCE ROW LEVEL SECURITY;


-- 2. DIRECT TENANT / MASTER TABLES POLICIES (school_id column present)
-- Helper loop to apply consistent SELECT / ALL policies
DO $$
DECLARE
    tbl text;
    tables text[] := ARRAY[
        'curriculum', 'grade', 'subject', 'grade_subject',
        'unit', 'objective', 'competency', 'activity',
        'assessment', 'resource'
    ];
BEGIN
    FOREACH tbl IN ARRAY tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I_select_policy ON public.%I', tbl, tbl);
        EXECUTE format('
            CREATE POLICY %I_select_policy ON public.%I
            FOR SELECT TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR school_id IS NULL
                OR school_id = public.auth_school_id()
            )
        ', tbl, tbl);

        EXECUTE format('DROP POLICY IF EXISTS %I_modify_policy ON public.%I', tbl, tbl);
        EXECUTE format('
            CREATE POLICY %I_modify_policy ON public.%I
            FOR ALL TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR (
                    school_id IS NOT NULL
                    AND school_id = public.auth_school_id()
                    AND public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
                )
            )
            WITH CHECK (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR (
                    school_id IS NOT NULL
                    AND school_id = public.auth_school_id()
                    AND public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
                )
            )
        ', tbl, tbl);
    END LOOP;
END $$;


-- 3. HIERARCHICAL & JUNCTION TABLES POLICIES
-- curriculum_version
DROP POLICY IF EXISTS curriculum_version_select ON public.curriculum_version;
CREATE POLICY curriculum_version_select ON public.curriculum_version
FOR SELECT TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.curriculum c
        WHERE c.id = curriculum_version.curriculum_id
          AND (c.school_id IS NULL OR c.school_id = public.auth_school_id())
    )
);

DROP POLICY IF EXISTS curriculum_version_modify ON public.curriculum_version;
CREATE POLICY curriculum_version_modify ON public.curriculum_version
FOR ALL TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.curriculum c
        WHERE c.id = curriculum_version.curriculum_id
          AND c.school_id IS NOT NULL
          AND c.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal'])
    )
)
WITH CHECK (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.curriculum c
        WHERE c.id = curriculum_version.curriculum_id
          AND c.school_id IS NOT NULL
          AND c.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal'])
    )
);

-- chapter
DROP POLICY IF EXISTS chapter_select ON public.chapter;
CREATE POLICY chapter_select ON public.chapter
FOR SELECT TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.unit u
        WHERE u.id = chapter.unit_id
          AND (u.school_id IS NULL OR u.school_id = public.auth_school_id())
    )
);

DROP POLICY IF EXISTS chapter_modify ON public.chapter;
CREATE POLICY chapter_modify ON public.chapter
FOR ALL TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.unit u
        WHERE u.id = chapter.unit_id
          AND u.school_id IS NOT NULL
          AND u.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal', 'staff', 'teacher'])
    )
)
WITH CHECK (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.unit u
        WHERE u.id = chapter.unit_id
          AND u.school_id IS NOT NULL
          AND u.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal', 'staff', 'teacher'])
    )
);

-- lesson
DROP POLICY IF EXISTS lesson_select ON public.lesson;
CREATE POLICY lesson_select ON public.lesson
FOR SELECT TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.chapter ch
        JOIN public.unit u ON ch.unit_id = u.id
        WHERE ch.id = lesson.chapter_id
          AND (u.school_id IS NULL OR u.school_id = public.auth_school_id())
    )
);

DROP POLICY IF EXISTS lesson_modify ON public.lesson;
CREATE POLICY lesson_modify ON public.lesson
FOR ALL TO authenticated
USING (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.chapter ch
        JOIN public.unit u ON ch.unit_id = u.id
        WHERE ch.id = lesson.chapter_id
          AND u.school_id IS NOT NULL
          AND u.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal', 'staff', 'teacher'])
    )
)
WITH CHECK (
    auth.role() = 'service_role'
    OR public.is_super_admin()
    OR EXISTS (
        SELECT 1 FROM public.chapter ch
        JOIN public.unit u ON ch.unit_id = u.id
        WHERE ch.id = lesson.chapter_id
          AND u.school_id IS NOT NULL
          AND u.school_id = public.auth_school_id()
          AND public.auth_has_role(ARRAY['admin', 'principal', 'staff', 'teacher'])
    )
);

-- Junction tables default read for authenticated, modify for authorized staff
DO $$
DECLARE
    junc text;
    junctions text[] := ARRAY[
        'objective_competency', 'lesson_objective', 'lesson_competency',
        'lesson_activity', 'lesson_assessment', 'lesson_resource',
        'activity_resource', 'assessment_resource', 'assessment_objective',
        'assessment_competency', 'curriculum_translations'
    ];
BEGIN
    FOREACH junc IN ARRAY junctions LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I_select ON public.%I', junc, junc);
        EXECUTE format('
            CREATE POLICY %I_select ON public.%I
            FOR SELECT TO authenticated
            USING (true)
        ', junc, junc);

        EXECUTE format('DROP POLICY IF EXISTS %I_modify ON public.%I', junc, junc);
        EXECUTE format('
            CREATE POLICY %I_modify ON public.%I
            FOR ALL TO authenticated
            USING (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
            )
            WITH CHECK (
                auth.role() = ''service_role''
                OR public.is_super_admin()
                OR public.auth_has_role(ARRAY[''admin'', ''principal'', ''staff'', ''teacher''])
            )
        ', junc, junc);
    END LOOP;
END $$;


-- 4. REGISTER FEATURE IN UNIVERSAL FEATURE ACCESS GATEWAY
INSERT INTO public.features (
    key, 
    name, 
    description, 
    category, 
    min_plan_tier, 
    hero_archetype, 
    is_active, 
    is_beta, 
    is_maintenance, 
    rollout_strategy, 
    metadata
)
VALUES (
    'curriculum_v2',
    'Competency Curriculum Architecture',
    'Competency-based curriculum hierarchy, learning outcomes, Bloom taxonomy alignment, and pedagogical resource libraries',
    'academics',
    'premium',
    'ORBIT',
    true,
    true,
    false,
    'INTERNAL_ONLY',
    '{"benefits": ["Competency and learning outcome mastery tracking", "Multi-version board and school curriculum support", "Adaptive learning foundation"]}'::jsonb
)
ON CONFLICT (key) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    category = EXCLUDED.category,
    metadata = EXCLUDED.metadata;

-- Link to Premium and Enterprise plans
INSERT INTO public.plan_features (plan_id, feature_key, enabled)
VALUES 
    ('premium', 'curriculum_v2', true),
    ('enterprise', 'curriculum_v2', true)
ON CONFLICT DO NOTHING;


-- 5. SEED RBAC PERMISSIONS FOR CURRICULUM SUBSYSTEM
INSERT INTO public.permissions (school_id, code, name)
SELECT s.id, v.code, v.name
FROM public.schools s
CROSS JOIN (VALUES
    ('curriculum.view',     'View curriculum frameworks, grades, subjects, and lessons'),
    ('curriculum.create',   'Draft school-specific curriculum, units, and lessons'),
    ('curriculum.edit',     'Edit existing school curriculum items and lesson sequences'),
    ('curriculum.publish',  'Approve and publish school curriculum versions'),
    ('curriculum.manage',   'Full administrative management over curriculum, boards, and overrides'),
    ('assessment.view',     'View competency assessments, rubrics, and diagnostic quizzes'),
    ('assessment.manage',   'Create and author instructional assessments and items'),
    ('competency.view',     'View competencies, progression stages, and learning outcomes'),
    ('competency.manage',   'Define and update school-specific competencies and objectives')
) AS v(code, name)
WHERE NOT EXISTS (
    SELECT 1 FROM public.permissions p
    WHERE p.school_id = s.id AND p.code = v.code
);

-- Admin & Principal get full permissions
INSERT INTO public.role_permissions (school_id, role_id, permission_id)
SELECT p.school_id, r.id, p.id
FROM public.permissions p
JOIN public.roles r ON r.school_id = p.school_id AND r.code IN ('admin', 'principal')
WHERE p.code LIKE 'curriculum.%' OR p.code LIKE 'assessment.%' OR p.code LIKE 'competency.%'
ON CONFLICT DO NOTHING;

-- Teachers & Staff get authoring and viewing permissions
INSERT INTO public.role_permissions (school_id, role_id, permission_id)
SELECT p.school_id, r.id, p.id
FROM public.permissions p
JOIN public.roles r ON r.school_id = p.school_id AND r.code IN ('staff', 'teacher')
WHERE p.code IN (
    'curriculum.view', 'curriculum.create', 'curriculum.edit',
    'assessment.view', 'assessment.manage',
    'competency.view'
)
ON CONFLICT DO NOTHING;

-- Students & Parents get view permissions
INSERT INTO public.role_permissions (school_id, role_id, permission_id)
SELECT p.school_id, r.id, p.id
FROM public.permissions p
JOIN public.roles r ON r.school_id = p.school_id AND r.code IN ('student', 'parent')
WHERE p.code IN ('curriculum.view', 'assessment.view', 'competency.view')
ON CONFLICT DO NOTHING;

COMMIT;
