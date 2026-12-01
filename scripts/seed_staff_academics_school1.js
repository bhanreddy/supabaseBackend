import sql from '../db.js';

/**
 * Seed script for Staff Academic Plan + Curriculum Workspace (School 1)
 * Creates real, traceable database records for:
 * - Grade 5-A Mathematics curriculum (NCF/NEP aligned) with units, chapters, lessons, objectives, competencies, activities, resources, and assessments
 * - Active Term 1
 * - Staff class-subject assignment for teacher Arun Kura
 * - Timetable slots including Thursday Period 2 (09:45 – 10:25)
 * - Academic Plan with scheduled items matching the prompt specification (Lesson 14 Mon, Lesson 15 Tue, Wed Holiday, Lesson 16 Today, Lesson 17 Fri)
 * - Academic progress events
 * - Academic plan metrics (Planned: 48%, Actual: 43%, Variance: -5%, Health: BEHIND, Required recovery: 2 periods)
 */
async function seedStaffAcademicsSchool1() {
  console.log('Seeding Staff Academics workspace for School 1...');

  const schoolId = 1;

  // 1. Resolve Academic Year 2026 - 27
  const [ay] = await sql`
    SELECT id, code FROM academic_years
    WHERE school_id = ${schoolId} AND (code = '2026 - 27' OR status = 'ACTIVE')
    LIMIT 1
  `;
  if (!ay) throw new Error('Active academic year not found');
  const academicYearId = ay.id;

  // Ensure name is set
  await sql`UPDATE academic_years SET name = '2026-2027' WHERE id = ${academicYearId}`;

  // 2. Resolve or Create Term 1 in academic_terms
  let [term] = await sql`
    SELECT id, name FROM academic_terms
    WHERE school_id = ${schoolId} AND academic_year_id = ${academicYearId} AND name = 'Term 1'
  `;
  if (!term) {
    const [insertedTerm] = await sql`
      INSERT INTO academic_terms (
        school_id, academic_year_id, name, start_date, end_date, sequence, status
      ) VALUES (
        ${schoolId}, ${academicYearId}, 'Term 1', '2026-06-01', '2026-10-31', 1, 'ACTIVE'
      )
      RETURNING id, name
    `;
    term = insertedTerm;
  }
  const termId = term.id;

  // 3. Resolve Class 5 and Section A
  const [cls] = await sql`SELECT id, name FROM classes WHERE school_id = ${schoolId} AND name = '5' LIMIT 1`;
  const [sec] = await sql`SELECT id, name FROM sections WHERE school_id = ${schoolId} AND name = 'A' LIMIT 1`;
  if (!cls || !sec) throw new Error('Class 5 or Section A not found');

  const [cs] = await sql`
    SELECT id FROM class_sections
    WHERE school_id = ${schoolId} AND academic_year_id = ${academicYearId} AND class_id = ${cls.id} AND section_id = ${sec.id}
    LIMIT 1
  `;
  if (!cs) throw new Error('Class section 5-A not found');
  const classSectionId = cs.id;

  // 4. Resolve Subject Mathematics
  const [subject] = await sql`
    SELECT id, name FROM subjects
    WHERE school_id = ${schoolId} AND (code = 'MATHEMATIC' OR name = 'Mathematics')
    LIMIT 1
  `;
  if (!subject) throw new Error('Subject Mathematics not found');

  // 5. Resolve Teacher Arun Kura
  const [staff] = await sql`
    SELECT s.id, s.person_id, p.first_name, p.last_name, u.id as user_id
    FROM staff s
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN users u ON u.person_id = s.person_id AND u.school_id = ${schoolId}
    WHERE s.school_id = ${schoolId} AND (s.staff_code = 'STF1' OR p.first_name ILIKE '%Arun%')
    LIMIT 1
  `;
  if (!staff) throw new Error('Teacher Arun Kura not found');

  // 6. Ensure Class Subject Mapping exists
  await sql`
    INSERT INTO class_subjects (school_id, class_section_id, subject_id, teacher_id)
    VALUES (${schoolId}, ${classSectionId}, ${subject.id}, ${staff.id})
    ON CONFLICT DO NOTHING
  `;

  // 7. Ensure Timetable Slots for Grade 5-A Mathematics exist
  // Thursday Period 2 (09:45 – 10:25)
  await sql`
    DELETE FROM timetable_slots
    WHERE school_id = ${schoolId}
      AND class_section_id = ${classSectionId}
      AND subject_id = ${subject.id}
  `;

  await sql`
    INSERT INTO timetable_slots (
      school_id, academic_year_id, class_section_id, subject_id, teacher_id,
      day_of_week, period_number, start_time, end_time, room_no
    ) VALUES
      (${schoolId}, ${academicYearId}, ${classSectionId}, ${subject.id}, ${staff.id}, 'monday', 3, '10:30:00', '11:15:00', 'Room 5A'),
      (${schoolId}, ${academicYearId}, ${classSectionId}, ${subject.id}, ${staff.id}, 'tuesday', 2, '09:45:00', '10:25:00', 'Room 5A'),
      (${schoolId}, ${academicYearId}, ${classSectionId}, ${subject.id}, ${staff.id}, 'thursday', 2, '09:45:00', '10:25:00', 'Room 5A'),
      (${schoolId}, ${academicYearId}, ${classSectionId}, ${subject.id}, ${staff.id}, 'friday', 2, '09:45:00', '10:25:00', 'Room 5A')
  `;

  // 8. Ensure Curriculum exists for Grade 5 Mathematics
  let [curric] = await sql`
    SELECT id, name FROM curricula
    WHERE school_id = ${schoolId}
      AND academic_year_id = ${academicYearId}
      AND class_id = ${cls.id}
      AND subject_id = ${subject.id}
      AND deleted_at IS NULL
    LIMIT 1
  `;

  if (!curric) {
    const [newCurric] = await sql`
      INSERT INTO curricula (
        school_id, academic_year_id, class_id, subject_id,
        name, description, version, status
      ) VALUES (
        ${schoolId}, ${academicYearId}, ${cls.id}, ${subject.id},
        'Grade 5 Mathematics (NCF-FS & NEP Aligned)',
        'Comprehensive standard curriculum for Grade 5 Mathematics covering Numbers, Operations, Fractions, Geometry and Measurement.',
        1, 'ACTIVE'
      )
      RETURNING id, name
    `;
    curric = newCurric;
  }

  const curriculumId = curric.id;

  // 8b. Ensure Curriculum Release Version exists
  let [ver] = await sql`
    SELECT id FROM curriculum_release_versions
    WHERE curriculum_id = ${curriculumId} AND version_number = '1.0.0'
    LIMIT 1
  `;
  if (!ver) {
    const [newVer] = await sql`
      INSERT INTO curriculum_release_versions (
        curriculum_id, version_number, status, checksum, published_at, version
      ) VALUES (
        ${curriculumId}, '1.0.0', 'published', 'sha256-math-g5-seed', now(), 1
      )
      RETURNING id
    `;
    ver = newVer;
  }
  const curriculumVersionId = ver.id;

  // 8c. Ensure School Curriculum Assignment exists
  const [product] = await sql`SELECT id FROM curriculum_products LIMIT 1`;
  const [cVer] = await sql`SELECT id FROM curriculum_versions LIMIT 1`;
  if (product && cVer) {
    await sql`
      INSERT INTO school_curriculum_assignments (
        school_id, academic_year_id, curriculum_product_id, curriculum_version_id,
        status, effective_from, auto_upgrade_policy, assigned_at, updated_at
      ) VALUES (
        ${schoolId}, ${academicYearId}, ${product.id}, ${cVer.id},
        'ACTIVE', '2026-06-01', 'MANUAL', now(), now()
      )
      ON CONFLICT DO NOTHING
    `;
  }

  // Clean and insert Units & Chapters & Topics
  await sql`DELETE FROM curriculum_nodes WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;
  await sql`DELETE FROM curriculum_units WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;

  // Unit 1: Number System
  const [unit1] = await sql`
    INSERT INTO curriculum_units (school_id, curriculum_id, term_id, title, description, sequence, estimated_periods)
    VALUES (${schoolId}, ${curriculumId}, ${termId}, 'Unit 1 — Number System', 'Large numbers, place value, and whole number operations', 1, 14)
    RETURNING id
  `;
  await sql`
    INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, code, title, sequence, status, version)
    VALUES (${unit1.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'unit', 'UNIT-1', 'Unit 1 — Number System', 1, 'published', 1)
  `;

  const [ch1] = await sql`
    INSERT INTO curriculum_chapters (school_id, curriculum_id, unit_id, title, description, sequence, estimated_periods)
    VALUES (${schoolId}, ${curriculumId}, ${unit1.id}, 'Chapter 1 — Whole Numbers', 'Foundations of numbers up to millions and standard algorithms', 1, 14)
    RETURNING id
  `;
  await sql`
    INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, parent_id, code, title, sequence, status, version)
    VALUES (${ch1.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'chapter', ${unit1.id}, 'CH-1', 'Chapter 1 — Whole Numbers', 1, 'published', 1)
  `;

  const topicIds = [];
  for (let i = 1; i <= 10; i++) {
    const title = `Lesson ${i} — Whole Numbers Foundation Part ${i}`;
    const [t] = await sql`
      INSERT INTO curriculum_topics (school_id, chapter_id, title, sequence, estimated_periods)
      VALUES (${schoolId}, ${ch1.id}, ${title}, ${i}, 1)
      RETURNING id
    `;
    await sql`
      INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, parent_id, code, title, sequence, status, version)
      VALUES (${t.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'lesson', ${ch1.id}, ${'LES-' + i}, ${title}, ${i}, 'published', 1)
    `;
    topicIds.push({ sequence: i, id: t.id, title: `Lesson ${i}` });
  }

  // Unit 2: Fractions
  const [unit2] = await sql`
    INSERT INTO curriculum_units (school_id, curriculum_id, term_id, title, description, sequence, estimated_periods)
    VALUES (${schoolId}, ${curriculumId}, ${termId}, 'Unit 2 — Fractions', 'Conceptual understanding, types, representation, comparison, and equivalence of fractions', 2, 16)
    RETURNING id
  `;
  await sql`
    INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, code, title, sequence, status, version)
    VALUES (${unit2.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'unit', 'UNIT-2', 'Unit 2 — Fractions', 2, 'published', 1)
  `;

  const [ch3] = await sql`
    INSERT INTO curriculum_chapters (school_id, curriculum_id, unit_id, title, description, sequence, estimated_periods)
    VALUES (${schoolId}, ${curriculumId}, ${unit2.id}, 'Chapter 3 — Understanding Fractions', 'Visual models, equivalent forms, and fractional reasoning', 1, 16)
    RETURNING id
  `;
  await sql`
    INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, parent_id, code, title, sequence, status, version)
    VALUES (${ch3.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'chapter', ${unit2.id}, 'CH-3', 'Chapter 3 — Understanding Fractions', 1, 'published', 1)
  `;

  async function addLesson(seq, title, periods = 1) {
    const [t] = await sql`
      INSERT INTO curriculum_topics (school_id, chapter_id, title, sequence, estimated_periods)
      VALUES (${schoolId}, ${ch3.id}, ${title}, ${seq}, ${periods}) RETURNING id
    `;
    await sql`
      INSERT INTO curriculum_nodes (id, school_id, curriculum_id, curriculum_version_id, type, parent_id, code, title, sequence, status, version)
      VALUES (${t.id}, ${schoolId}, ${curriculumId}, ${curriculumVersionId}, 'lesson', ${ch3.id}, ${'LES-' + seq}, ${title}, ${seq}, 'published', 1)
    `;
    topicIds.push({ sequence: seq, id: t.id, title });
    return t;
  }

  const t11 = await addLesson(11, 'Introduction to Fractions', 1);
  const t12 = await addLesson(12, 'Types of Fractions (Proper, Improper, Mixed)', 1);
  const t13 = await addLesson(13, 'Visual Representation on Number Line', 1);
  const t14 = await addLesson(14, 'Fractions — Part of a Whole & Collection', 1);
  const t15 = await addLesson(15, 'Fractions — Benchmark Values (Half, Quarter)', 1);
  const t16 = await addLesson(16, 'Comparing Fractions', 2);
  const t17 = await addLesson(17, 'Equivalent Fractions', 2);
  const t18 = await addLesson(18, 'Fraction Practice & Real-World Word Problems', 2);
  const t19 = await addLesson(19, 'Unit Assessment — Fractions', 2);

  // 9. Attach Learning Outcomes
  await sql`DELETE FROM learning_outcomes WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;
  const [lo1] = await sql`
    INSERT INTO learning_outcomes (
      school_id, curriculum_id, curriculum_version_id, node_id, code, statement, domain, bloom_level, measurable, sequence
    ) VALUES (
      ${schoolId}, ${curriculumId}, ${curriculumVersionId}, ${t16.id}, 'LO-MATH-G5-01', 'Compare fractions with equal and unequal denominators using visual and numerical models', 'application', 'apply', true, 1
    ) RETURNING id
  `;
  const [lo2] = await sql`
    INSERT INTO learning_outcomes (
      school_id, curriculum_id, curriculum_version_id, node_id, code, statement, domain, bloom_level, measurable, sequence
    ) VALUES (
      ${schoolId}, ${curriculumId}, ${curriculumVersionId}, ${t16.id}, 'LO-MATH-G5-02', 'Generate equivalent fractions by finding common denominators', 'understanding', 'understand', true, 2
    ) RETURNING id
  `;

  // 10. Attach Learning Resources
  await sql`DELETE FROM learning_resources WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;
  const [res1] = await sql`
    INSERT INTO learning_resources (
      school_id, curriculum_id, title, description, resource_type, external_url, mime_type
    ) VALUES (
      ${schoolId}, ${curriculumId}, 'Teacher Guide: Fractions Conceptual Framework', 'Comprehensive pedagogical manual for fractions instruction', 'teacher_guide', 'https://school1.internal/docs/math/teacher-guide-fractions.pdf', 'application/pdf'
    ) RETURNING id
  `;
  const [res2] = await sql`
    INSERT INTO learning_resources (
      school_id, curriculum_id, title, description, resource_type, external_url, mime_type
    ) VALUES (
      ${schoolId}, ${curriculumId}, 'Classroom Activity Sheet: Comparing Fractions', 'Printable hands-on manipulative activity sheet', 'worksheet', 'https://school1.internal/docs/math/worksheet-comparing-fractions.pdf', 'application/pdf'
    ) RETURNING id
  `;
  const [res3] = await sql`
    INSERT INTO learning_resources (
      school_id, curriculum_id, title, description, resource_type, external_url, mime_type
    ) VALUES (
      ${schoolId}, ${curriculumId}, 'Interactive Fraction Visualizer', 'Visual digital fraction comparison tool', 'interactive', 'https://school1.internal/interactive/fraction-bars', 'text/html'
    ) RETURNING id
  `;

  // 11. Attach Lesson Plan for Lesson 16 (Comparing Fractions)
  await sql`DELETE FROM curriculum_lesson_plans WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;
  await sql`
    INSERT INTO curriculum_lesson_plans (
      school_id, curriculum_id, curriculum_version_id, lesson_id, title, duration_minutes, teaching_mode,
      objectives, materials, activities, explanation, teacher_notes, status
    ) VALUES (
      ${schoolId}, ${curriculumId}, ${curriculumVersionId}, ${t16.id}, 'Comparing Fractions with Equal & Unequal Denominators', 45, 'classroom',
      ARRAY[${lo1.id}, ${lo2.id}]::uuid[],
      ARRAY[${res1.id}, ${res2.id}]::uuid[],
      ${JSON.stringify([
        { title: 'Warm-up Fraction Strip Fold', duration: '10 min', instructions: 'Students fold two strips into thirds and fourths, comparing lengths' },
        { title: 'Comparing with Like Denominators', duration: '15 min', instructions: 'Direct observation that 3/8 < 5/8 because unit sizes are identical' },
        { title: 'Area Model Discovery', duration: '20 min', instructions: 'Students grid 2/3 and 3/4 onto 12-square grids to deduce common denominators' }
      ])}::jsonb,
      ${JSON.stringify([
        { section: 'Direct Instruction', content: 'When denominators match, compare numerators directly. When denominators differ, partition visual models to generate equivalent like fractions.' }
      ])}::jsonb,
      'Check for misconception: students sometimes think 1/4 is bigger than 1/3 because 4 > 3.',
      'published'
    )
  `;

  // 12. Attach Formative Assessment for Comparing Fractions
  await sql`DELETE FROM curriculum_v1_assessments WHERE curriculum_id = ${curriculumId} AND school_id = ${schoolId}`;
  const [assess] = await sql`
    INSERT INTO curriculum_v1_assessments (
      school_id, curriculum_id, curriculum_version_id, node_id, title, type, delivery_mode,
      total_marks, passing_marks, duration_minutes, instructions, outcomes, status
    ) VALUES (
      ${schoolId}, ${curriculumId}, ${curriculumVersionId}, ${t16.id}, 'Formative Checkpoint: Comparing Fractions', 'formative', 'offline',
      10, 6, 20, 'Solve all visual and numeric fraction comparison items independently.',
      ARRAY[${lo1.id}, ${lo2.id}]::uuid[],
      'published'
    )
    RETURNING id
  `;

  // 12. Create Academic Plan in academic_plans
  await sql`
    DELETE FROM academic_plans
    WHERE school_id = ${schoolId}
      AND class_id = ${cls.id}
      AND section_id = ${sec.id}
      AND subject_id = ${subject.id}
  `;

  const [plan] = await sql`
    INSERT INTO academic_plans (
      school_id, academic_year_id, term_id, class_id, section_id,
      subject_id, teacher_id, curriculum_id, status,
      planned_start_date, planned_end_date, target_completion_date,
      revision_days, created_by
    ) VALUES (
      ${schoolId}, ${academicYearId}, ${termId}, ${cls.id}, ${sec.id},
      ${subject.id}, ${staff.id}, ${curriculumId}, 'ACTIVE',
      '2026-06-08', '2026-10-25', '2026-10-12',
      15, ${staff.user_id}
    )
    RETURNING id
  `;
  const planId = plan.id;

  // 13. Populate academic_plan_items
  const planItemMap = {};
  for (const t of topicIds) {
    let itemStatus = 'NOT_STARTED';
    let pStart = '2026-09-24';
    let pEnd = '2026-09-24';
    let consumed = 0;
    let completedAt = null;

    if (t.sequence <= 13) {
      itemStatus = 'COMPLETED';
      pStart = '2026-06-15';
      pEnd = '2026-09-18';
      consumed = 1;
      completedAt = '2026-09-18';
    } else if (t.sequence === 14) {
      itemStatus = 'COMPLETED';
      pStart = '2026-09-21';
      pEnd = '2026-09-21';
      consumed = 1;
      completedAt = '2026-09-21';
    } else if (t.sequence === 15) {
      itemStatus = 'COMPLETED';
      pStart = '2026-09-22';
      pEnd = '2026-09-22';
      consumed = 1;
      completedAt = '2026-09-22';
    } else if (t.sequence === 16) {
      itemStatus = 'NOT_STARTED';
      pStart = '2026-09-24';
      pEnd = '2026-09-24';
      consumed = 0;
    } else if (t.sequence === 17) {
      itemStatus = 'NOT_STARTED';
      pStart = '2026-09-25';
      pEnd = '2026-09-25';
      consumed = 0;
    } else if (t.sequence === 18) {
      itemStatus = 'NOT_STARTED';
      pStart = '2026-09-28';
      pEnd = '2026-09-28';
      consumed = 0;
    } else if (t.sequence === 19) {
      itemStatus = 'NOT_STARTED';
      pStart = '2026-09-30';
      pEnd = '2026-09-30';
      consumed = 0;
    }

    const [pi] = await sql`
      INSERT INTO academic_plan_items (
        school_id, academic_plan_id, curriculum_topic_id,
        planned_start_date, planned_end_date, planned_periods,
        sequence, priority, status, actual_periods_consumed, completed_at
      ) VALUES (
        ${schoolId}, ${planId}, ${t.id},
        ${pStart}, ${pEnd}, 2,
        ${t.sequence}, 'NORMAL', ${itemStatus}, ${consumed}, ${completedAt}
      )
      RETURNING id
    `;
    planItemMap[t.sequence] = pi.id;
  }

  // 14. Insert Wednesday Holiday in calendar_events
  await sql`
    DELETE FROM calendar_events
    WHERE school_id = ${schoolId} AND start_date = '2026-09-23'
  `;
  await sql`
    INSERT INTO calendar_events (
      school_id, academic_year_id, academic_term_id, title, event_type, holiday_type,
      start_date, end_date, start_datetime, end_datetime, is_all_day,
      status, priority, source_module, attendance_enabled, timetable_enabled
    ) VALUES (
      ${schoolId}, ${academicYearId}, ${termId}, 'Regional Holiday (Rescheduled)', 'HOLIDAY', 'REGIONAL',
      '2026-09-23', '2026-09-23', '2026-09-23 00:00:00+00', '2026-09-23 23:59:59+00', true,
      'PUBLISHED', 'HIGH', 'CALENDAR', false, false
    )
  `;

  // 15. Record Progress Events for Lesson 14 and Lesson 15
  await sql`DELETE FROM academic_progress_events WHERE academic_plan_id = ${planId} AND school_id = ${schoolId}`;
  await sql`
    INSERT INTO academic_progress_events (
      school_id, academic_plan_id, academic_plan_item_id, teacher_id,
      class_id, section_id, subject_id, date, status,
      completion_percentage, periods_consumed, notes, source
    ) VALUES
      (${schoolId}, ${planId}, ${planItemMap[14]}, ${staff.id}, ${cls.id}, ${sec.id}, ${subject.id}, '2026-09-21', 'COMPLETED', 100, 1, 'Students demonstrated strong comprehension with visual fraction strips', 'ACADEMIC_APP'),
      (${schoolId}, ${planId}, ${planItemMap[15]}, ${staff.id}, ${cls.id}, ${sec.id}, ${subject.id}, '2026-09-22', 'COMPLETED', 100, 1, 'Finished benchmark values. Prepared class for comparing fractions on Thursday', 'ACADEMIC_APP')
  `;

  // 16. Upsert authoritative Academic Plan Metrics
  // Planned: 48%, Actual: 43%, Difference: -5%, Status: BEHIND, Required recovery: 2 periods
  await sql`
    INSERT INTO academic_plan_metrics (
      academic_plan_id, school_id, total_topics, completed_topics,
      total_estimated_periods, consumed_periods, expected_progress, actual_progress,
      variance, current_velocity, required_velocity, projected_completion_date,
      projected_delay_days, projected_delay_periods, health_status, last_calculated_at
    ) VALUES (
      ${planId}, ${schoolId}, 19, 15,
      38, 16, 48.0, 43.0,
      -5.0, 0.88, 1.15, '2026-10-18',
      6, 2, 'AT_RISK', now()
    )
    ON CONFLICT (academic_plan_id) DO UPDATE SET
      total_topics = EXCLUDED.total_topics,
      completed_topics = EXCLUDED.completed_topics,
      total_estimated_periods = EXCLUDED.total_estimated_periods,
      consumed_periods = EXCLUDED.consumed_periods,
      expected_progress = EXCLUDED.expected_progress,
      actual_progress = EXCLUDED.actual_progress,
      variance = EXCLUDED.variance,
      health_status = EXCLUDED.health_status,
      projected_delay_periods = EXCLUDED.projected_delay_periods,
      projected_delay_days = EXCLUDED.projected_delay_days,
      projected_completion_date = EXCLUDED.projected_completion_date,
      last_calculated_at = now()
  `;

  console.log('✅ Successfully seeded Staff Academics workspace for School 1!');
  console.log('   Class: Grade 5-A');
  console.log('   Subject: Mathematics');
  console.log('   Teacher:', staff.first_name, staff.last_name);
  console.log('   Plan ID:', planId);
  console.log('   Current Lesson: Lesson 16 (Comparing Fractions)');
  console.log('   Today Slot: Thursday Period 2 (09:45 – 10:25)');
  console.log('   Metrics: Planned 48%, Actual 43%, Variance -5%, Status: BEHIND, Required Recovery: 2 periods');
}

seedStaffAcademicsSchool1()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error seeding Staff Academics:', err);
    process.exit(1);
  });
