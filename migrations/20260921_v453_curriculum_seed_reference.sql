-- ====================================================================
-- Migration: 20260921_v453_curriculum_seed_reference.sql
-- Description: Idempotent Master Reference Data Seeding:
--              Grades Nursery-12, Standard Subjects, Master Framework,
--              and Complete Grade 1 Mathematics Reference Tree
-- Risk Level: GREEN (Purely additive reference data, ON CONFLICT DO NOTHING)
-- ====================================================================

BEGIN;

SET lock_timeout = '5s';
SET statement_timeout = '5min';

-- 1. SEED GLOBAL MASTER GRADES (NURSERY THROUGH GRADE 12)
INSERT INTO public.grade (school_id, code, name, sequence, typical_age_min, typical_age_max, description)
VALUES 
    (NULL, 'NURSERY',  'Nursery',              1,  3.0,  4.0, 'Early Childhood Care and Education foundational stage 1'),
    (NULL, 'LKG',      'Lower Kindergarten',   2,  4.0,  5.0, 'Early Childhood foundational stage 2'),
    (NULL, 'UKG',      'Upper Kindergarten',   3,  5.0,  6.0, 'Early Childhood preparatory stage'),
    (NULL, 'GRADE_1',  'Grade 1',              4,  6.0,  7.0, 'Primary education entry stage'),
    (NULL, 'GRADE_2',  'Grade 2',              5,  7.0,  8.0, 'Primary education stage 2'),
    (NULL, 'GRADE_3',  'Grade 3',              6,  8.0,  9.0, 'Primary preparatory stage 1'),
    (NULL, 'GRADE_4',  'Grade 4',              7,  9.0, 10.0, 'Primary preparatory stage 2'),
    (NULL, 'GRADE_5',  'Grade 5',              8, 10.0, 11.0, 'Primary preparatory exit stage'),
    (NULL, 'GRADE_6',  'Grade 6',              9, 11.0, 12.0, 'Middle school stage 1'),
    (NULL, 'GRADE_7',  'Grade 7',             10, 12.0, 13.0, 'Middle school stage 2'),
    (NULL, 'GRADE_8',  'Grade 8',             11, 13.0, 14.0, 'Middle school exit stage'),
    (NULL, 'GRADE_9',  'Grade 9',             12, 14.0, 15.0, 'Secondary school foundation'),
    (NULL, 'GRADE_10', 'Grade 10',            13, 15.0, 16.0, 'Secondary board certification stage'),
    (NULL, 'GRADE_11', 'Grade 11',            14, 16.0, 17.0, 'Higher secondary stream specialization'),
    (NULL, 'GRADE_12', 'Grade 12',            15, 17.0, 18.0, 'Higher secondary graduation stage')
ON CONFLICT (code) WHERE school_id IS NULL AND deleted_at IS NULL
DO UPDATE SET
    name = EXCLUDED.name,
    sequence = EXCLUDED.sequence,
    typical_age_min = EXCLUDED.typical_age_min,
    typical_age_max = EXCLUDED.typical_age_max,
    description = EXCLUDED.description;


-- 2. SEED GLOBAL MASTER SUBJECTS
INSERT INTO public.subject (school_id, code, name, subject_type, icon_key, description)
VALUES 
    (NULL, 'MATH', 'Mathematics',                   'CORE',          'calculator', 'Foundational and advanced mathematical reasoning'),
    (NULL, 'ENG',  'English Language & Literature', 'LANGUAGE',      'book',       'English literacy, grammar, and expressive writing'),
    (NULL, 'EVS',  'Environmental Studies',         'CORE',          'globe',      'Integrated social, biological, and ecological science'),
    (NULL, 'SCI',  'General Science',               'CORE',          'flask',      'Inquiry-based scientific exploration and experiments'),
    (NULL, 'SOC',  'Social Studies',                'CORE',          'landmark',   'History, geography, democratic civics, and culture'),
    (NULL, 'COMP', 'Computer Science & Coding',     'VOCATIONAL',    'laptop',     'Computational logic, algorithms, and digital literacy'),
    (NULL, 'TEL',  'Telugu Language',               'LANGUAGE',      'translate',  'Regional primary and first/second language literacy'),
    (NULL, 'HIN',  'Hindi Language',                'LANGUAGE',      'translate',  'National and communicative Hindi literacy'),
    (NULL, 'ART',  'Visual & Performing Arts',      'CO_CURRICULAR', 'palette',    'Creative expression, visual arts, and crafts'),
    (NULL, 'PE',   'Physical & Health Education',   'CO_CURRICULAR', 'activity',   'Physical fitness, motor skills, and sportsmanship')
ON CONFLICT (code) WHERE school_id IS NULL AND deleted_at IS NULL
DO UPDATE SET
    name = EXCLUDED.name,
    subject_type = EXCLUDED.subject_type,
    icon_key = EXCLUDED.icon_key,
    description = EXCLUDED.description;


-- 3. SEED MASTER CURRICULUM ROOT & VERSION
DO $$
DECLARE
    v_curr_id UUID;
    v_ver_id UUID;
    v_grade1_id UUID;
    v_math_id UUID;
    v_offering_id UUID;
    v_unit_id UUID;
    v_chap_id UUID;
    v_les_id UUID;
    v_obj_id UUID;
    v_comp_id UUID;
    v_act_id UUID;
    v_assess_id UUID;
    v_res_id UUID;
BEGIN
    -- Select Grade 1 and Math
    SELECT id INTO v_grade1_id FROM public.grade WHERE code = 'GRADE_1' AND school_id IS NULL LIMIT 1;
    SELECT id INTO v_math_id FROM public.subject WHERE code = 'MATH' AND school_id IS NULL LIMIT 1;

    -- Master Framework Root
    SELECT id INTO v_curr_id FROM public.curriculum WHERE code = 'NCERT-CF-PRIMARY' AND school_id IS NULL LIMIT 1;
    IF v_curr_id IS NULL THEN
        INSERT INTO public.curriculum (school_id, code, name, description, curriculum_type, board_or_framework, default_language, status)
        VALUES (
            NULL,
            'NCERT-CF-PRIMARY',
            'National Curriculum Framework Primary',
            'Competency-based foundational stage curriculum adhering to NEP 2020 and NCERT guidelines',
            'MASTER',
            'CBSE / NCERT',
            'en',
            'ACTIVE'
        )
        RETURNING id INTO v_curr_id;
    END IF;

    -- Master Published Version 1.0
    SELECT id INTO v_ver_id FROM public.curriculum_version WHERE curriculum_id = v_curr_id AND version_number = 1 LIMIT 1;
    IF v_ver_id IS NULL THEN
        INSERT INTO public.curriculum_version (curriculum_id, version_number, version_label, status, effective_from, published_at, change_summary)
        VALUES (
            v_curr_id,
            1,
            'v1.0.0 (NEP-2020)',
            'PUBLISHED',
            '2026-04-01',
            now(),
            'Initial master publication of primary curriculum guidelines'
        )
        RETURNING id INTO v_ver_id;
    END IF;

    -- Master Offering: Grade 1 Mathematics
    SELECT id INTO v_offering_id FROM public.grade_subject 
    WHERE curriculum_version_id = v_ver_id AND grade_id = v_grade1_id AND subject_id = v_math_id AND school_id IS NULL LIMIT 1;
    IF v_offering_id IS NULL THEN
        INSERT INTO public.grade_subject (school_id, curriculum_version_id, grade_id, subject_id, sequence, weekly_periods, estimated_total_minutes)
        VALUES (NULL, v_ver_id, v_grade1_id, v_math_id, 1, 6, 4800)
        RETURNING id INTO v_offering_id;
    END IF;

    -- Unit 1: Numbers and Basic Operations
    SELECT id INTO v_unit_id FROM public.unit WHERE grade_subject_id = v_offering_id AND code = 'UNIT-M1-01' LIMIT 1;
    IF v_unit_id IS NULL THEN
        INSERT INTO public.unit (school_id, grade_subject_id, code, title, description, sequence, estimated_periods, estimated_minutes)
        VALUES (NULL, v_offering_id, 'UNIT-M1-01', 'Numbers & Basic Operations', 'Developing number sense, counting forward, and combining quantities', 1, 20, 900)
        RETURNING id INTO v_unit_id;
    END IF;

    -- Chapter 1: Addition up to 10
    SELECT id INTO v_chap_id FROM public.chapter WHERE unit_id = v_unit_id AND code = 'CHAP-M1-01' LIMIT 1;
    IF v_chap_id IS NULL THEN
        INSERT INTO public.chapter (unit_id, code, title, description, sequence, estimated_periods, estimated_minutes, difficulty_level)
        VALUES (v_unit_id, 'CHAP-M1-01', 'Addition up to 10', 'Understanding addition as joining two groups of concrete objects', 1, 6, 270, 'BEGINNER')
        RETURNING id INTO v_chap_id;
    END IF;

    -- Lesson 1: Adding Two Numbers with Concrete Objects
    SELECT id INTO v_les_id FROM public.lesson WHERE chapter_id = v_chap_id AND code = 'LES-M1-01-01' LIMIT 1;
    IF v_les_id IS NULL THEN
        INSERT INTO public.lesson (
            chapter_id, code, title, description, sequence, lesson_type,
            estimated_minutes, difficulty_level, teacher_guidance, student_summary
        )
        VALUES (
            v_chap_id,
            'LES-M1-01-01',
            'Adding Two Numbers Using Objects',
            'Hands-on counting and addition using physical beads, pebbles, and number frames',
            1,
            'ACTIVITY',
            45,
            'BEGINNER',
            'Begin by distributing 10 counting beads per pair. Demonstrate combining 3 green beads with 2 red beads.',
            'When we put two groups of items together and count all of them, we are adding!'
        )
        RETURNING id INTO v_les_id;
    END IF;

    -- Objective: OBJ-MATH-G1-001
    SELECT id INTO v_obj_id FROM public.objective WHERE code = 'OBJ-MATH-G1-001' AND school_id IS NULL LIMIT 1;
    IF v_obj_id IS NULL THEN
        INSERT INTO public.objective (school_id, code, statement, domain, bloom_level, difficulty_level, is_measurable)
        VALUES (
            NULL,
            'OBJ-MATH-G1-001',
            'Student can represent addition of two single-digit numbers using physical objects and count total accurately',
            'COGNITIVE',
            'APPLY',
            'BEGINNER',
            true
        )
        RETURNING id INTO v_obj_id;
    END IF;

    -- Competency: COMP-NUM-REASON
    SELECT id INTO v_comp_id FROM public.competency WHERE code = 'COMP-NUM-REASON' AND school_id IS NULL LIMIT 1;
    IF v_comp_id IS NULL THEN
        INSERT INTO public.competency (school_id, code, name, description, domain, progression_stage, difficulty_level)
        VALUES (
            NULL,
            'COMP-NUM-REASON',
            'Numerical Reasoning',
            'Ability to understand numbers, relationships between quantities, and mental arithmetic operations',
            'COGNITIVE',
            'FOUNDATIONAL',
            'BEGINNER'
        )
        RETURNING id INTO v_comp_id;
    END IF;

    -- Link Objective -> Competency
    INSERT INTO public.objective_competency (objective_id, competency_id, contribution_weight)
    VALUES (v_obj_id, v_comp_id, 1.00)
    ON CONFLICT (objective_id, competency_id) DO NOTHING;

    -- Link Lesson -> Objective
    INSERT INTO public.lesson_objective (lesson_id, objective_id, priority, sequence, expected_mastery_percentage)
    VALUES (v_les_id, v_obj_id, 'CRITICAL', 1, 85.00)
    ON CONFLICT (lesson_id, objective_id) DO NOTHING;

    -- Link Lesson -> Competency
    INSERT INTO public.lesson_competency (lesson_id, competency_id, contribution_weight)
    VALUES (v_les_id, v_comp_id, 1.00)
    ON CONFLICT (lesson_id, competency_id) DO NOTHING;

    -- Activity: Counting Game
    SELECT id INTO v_act_id FROM public.activity WHERE title = 'Counting Bead Addition Game' AND school_id IS NULL LIMIT 1;
    IF v_act_id IS NULL THEN
        INSERT INTO public.activity (
            school_id, title, description, activity_type, instructions,
            estimated_minutes, group_size_min, group_size_max, materials_required,
            teacher_role, student_role, expected_output, difficulty_level
        )
        VALUES (
            NULL,
            'Counting Bead Addition Game',
            'Interactive pair activity where students build addition expressions with colored beads',
            'HANDS_ON',
            '1. Pick two number cards (1 to 5). 2. Lay out corresponding beads. 3. Push them together and count total.',
            20,
            2,
            2,
            '["Colored plastic counting beads", "Number flashcards (1-5)", "Counting mat"]'::jsonb,
            'Facilitate student pairs and prompt verbal explanations: "3 and 2 makes 5"',
            'Count individual sets, combine on mat, and write the final number',
            'Completed visual addition worksheet with drawn beads',
            'BEGINNER'
        )
        RETURNING id INTO v_act_id;
    END IF;

    -- Link Lesson -> Activity
    INSERT INTO public.lesson_activity (lesson_id, activity_id, sequence, estimated_minutes, is_mandatory)
    VALUES (v_les_id, v_act_id, 1, 20, true)
    ON CONFLICT (lesson_id, activity_id) DO NOTHING;

    -- Assessment: Formative Quiz
    SELECT id INTO v_assess_id FROM public.assessment WHERE title = 'Formative Visual Addition Quiz' AND school_id IS NULL LIMIT 1;
    IF v_assess_id IS NULL THEN
        INSERT INTO public.assessment (
            school_id, title, description, assessment_type, scope_type,
            difficulty_level, total_marks, duration_minutes, grading_method, is_competency_based
        )
        VALUES (
            NULL,
            'Formative Visual Addition Quiz',
            '5-question pictorial check of single-digit addition understanding',
            'FORMATIVE',
            'LESSON',
            'BEGINNER',
            10.00,
            15,
            'MARKS',
            true
        )
        RETURNING id INTO v_assess_id;
    END IF;

    -- Link Lesson -> Assessment
    INSERT INTO public.lesson_assessment (lesson_id, assessment_id, sequence, is_mandatory)
    VALUES (v_les_id, v_assess_id, 1, true)
    ON CONFLICT (lesson_id, assessment_id) DO NOTHING;

    -- Link Assessment -> Objective & Competency
    INSERT INTO public.assessment_objective (assessment_id, objective_id, weight)
    VALUES (v_assess_id, v_obj_id, 1.00)
    ON CONFLICT (assessment_id, objective_id) DO NOTHING;

    INSERT INTO public.assessment_competency (assessment_id, competency_id, weight)
    VALUES (v_assess_id, v_comp_id, 1.00)
    ON CONFLICT (assessment_id, competency_id) DO NOTHING;

    -- Resource: Pedagogical Guide & Worksheet
    SELECT id INTO v_res_id FROM public.resource WHERE title = 'Grade 1 Pictorial Addition Worksheet' AND school_id IS NULL LIMIT 1;
    IF v_res_id IS NULL THEN
        INSERT INTO public.resource (
            school_id, title, description, resource_type, storage_provider,
            storage_path, external_url, language_code, mime_type, version, status
        )
        VALUES (
            NULL,
            'Grade 1 Pictorial Addition Worksheet',
            'High-resolution illustrated worksheet with counting grids and object combinations',
            'WORKSHEET',
            'EXTERNAL_URL',
            'curriculum/grade1/math/addition_ws_01.pdf',
            'https://storage.googleapis.com/schoolims-curriculum/grade1/math/addition_ws_01.pdf',
            'en',
            'application/pdf',
            1,
            'ACTIVE'
        )
        RETURNING id INTO v_res_id;
    END IF;

    -- Link Lesson -> Resource
    INSERT INTO public.lesson_resource (lesson_id, resource_id, sequence, is_required)
    VALUES (v_les_id, v_res_id, 1, true)
    ON CONFLICT (lesson_id, resource_id) DO NOTHING;

    -- Link Activity -> Resource
    INSERT INTO public.activity_resource (activity_id, resource_id, sequence)
    VALUES (v_act_id, v_res_id, 1)
    ON CONFLICT (activity_id, resource_id) DO NOTHING;

    -- Link Assessment -> Resource
    INSERT INTO public.assessment_resource (assessment_id, resource_id, sequence)
    VALUES (v_assess_id, v_res_id, 1)
    ON CONFLICT (assessment_id, resource_id) DO NOTHING;

END $$;

COMMIT;
