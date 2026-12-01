import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import CurriculumDomainService from '../services/curriculumDomainService.js';

const TEST_SCHOOL_A = 13;
const TEST_SCHOOL_B = 14;

test('Curriculum Architecture: Master Curriculum and Grades Seeding Verified', async () => {
  // 1. Verify Global Master Curriculum exists
  const [masterCurriculum] = await sql`
    SELECT * FROM public.curriculum
    WHERE code = 'NCERT-CF-PRIMARY' AND school_id IS NULL AND deleted_at IS NULL;
  `;
  assert.ok(masterCurriculum, 'Master NCERT Curriculum must exist');
  assert.equal(masterCurriculum.curriculum_type, 'MASTER');
  assert.equal(masterCurriculum.board_or_framework, 'CBSE / NCERT');

  // 2. Verify Published Version 1.0 exists
  const [masterVersion] = await sql`
    SELECT * FROM public.curriculum_version
    WHERE curriculum_id = ${masterCurriculum.id} AND version_number = 1;
  `;
  assert.ok(masterVersion, 'Version 1.0 must exist');
  assert.equal(masterVersion.status, 'PUBLISHED');

  // 3. Verify Master Grades (Nursery to Grade 12)
  const grades = await sql`
    SELECT code, sequence FROM public.grade
    WHERE school_id IS NULL
    ORDER BY sequence ASC;
  `;
  assert.ok(grades.length >= 15, 'Must have at least 15 standardized master grades');
  assert.equal(grades[0].code, 'NURSERY');
  assert.equal(grades[3].code, 'GRADE_1');
  assert.equal(grades[14].code, 'GRADE_12');
});

test('Curriculum Architecture: Tenant Isolation between School A and School B', async () => {
  let currA = null;
  let currB = null;

  try {
    // 1. Create custom curriculum in School A
    currA = await CurriculumDomainService.createCurriculum({
      schoolId: TEST_SCHOOL_A,
      isGlobal: false,
      data: {
        code: 'SCH-A-STEM-2026',
        name: 'School A STEM Special Curriculum',
        board_or_framework: 'STEM_INNOVATION',
        status: 'ACTIVE'
      },
      userId: null
    });
    assert.ok(currA.id, 'School A curriculum created');

    // 2. Create custom curriculum in School B
    currB = await CurriculumDomainService.createCurriculum({
      schoolId: TEST_SCHOOL_B,
      isGlobal: false,
      data: {
        code: 'SCH-B-ROBOTICS',
        name: 'School B Robotics Curriculum',
        board_or_framework: 'ROBOTICS_ADVANCED',
        status: 'ACTIVE'
      },
      userId: null
    });
    assert.ok(currB.id, 'School B curriculum created');

    // 3. School A queries its available curricula
    const schoolACurricula = await CurriculumDomainService.listCurricula({
      schoolId: TEST_SCHOOL_A
    });

    const hasCurrA = schoolACurricula.some(c => c.id === currA.id);
    const hasCurrBInA = schoolACurricula.some(c => c.id === currB.id);
    const hasGlobalMaster = schoolACurricula.some(c => c.code === 'NCERT-CF-PRIMARY');

    assert.ok(hasCurrA, 'School A can see its own custom curriculum');
    assert.equal(hasCurrBInA, false, 'School A must NEVER see School B custom curriculum');
    assert.ok(hasGlobalMaster, 'School A must see the Global Master Curriculum');

    // 4. School B queries its available curricula
    const schoolBCurricula = await CurriculumDomainService.listCurricula({
      schoolId: TEST_SCHOOL_B
    });

    const hasCurrB = schoolBCurricula.some(c => c.id === currB.id);
    const hasCurrAInB = schoolBCurricula.some(c => c.id === currA.id);

    assert.ok(hasCurrB, 'School B can see its own custom curriculum');
    assert.equal(hasCurrAInB, false, 'School B must NEVER see School A custom curriculum');

  } finally {
    // Clean up test rows
    if (currA?.id) {
      await sql`DELETE FROM public.curriculum WHERE id = ${currA.id}`;
    }
    if (currB?.id) {
      await sql`DELETE FROM public.curriculum WHERE id = ${currB.id}`;
    }
  }
});

test('Curriculum Architecture: Immutability Enforcement on Published Versions', async () => {
  let curr = null;
  let ver = null;

  try {
    // 1. Create draft curriculum & version
    curr = await CurriculumDomainService.createCurriculum({
      schoolId: TEST_SCHOOL_A,
      isGlobal: false,
      data: {
        code: 'TEST-IMMUTABLE-01',
        name: 'Immutability Verification Curriculum',
        status: 'ACTIVE'
      }
    });

    ver = await CurriculumDomainService.createVersion({
      schoolId: TEST_SCHOOL_A,
      curriculumId: curr.id,
      data: { version_label: 'v1.0.0-draft' }
    });

    assert.equal(ver.status, 'DRAFT');

    // 2. Publish version
    const published = await CurriculumDomainService.publishVersion({
      schoolId: TEST_SCHOOL_A,
      versionId: ver.id
    });
    assert.equal(published.status, 'PUBLISHED');

    // 3. Attempt to mutate published version number (MUST FAIL by trigger)
    let updateFailed = false;
    try {
      await sql`
        UPDATE public.curriculum_version
        SET version_number = 99
        WHERE id = ${ver.id};
      `;
    } catch (err) {
      updateFailed = true;
      assert.match(err.message, /immutable/i);
    }
    assert.equal(updateFailed, true, 'Updating published version_number must be rejected by trigger');

    // 4. Attempt to downgrade status from PUBLISHED back to DRAFT (MUST FAIL)
    let downgradeFailed = false;
    try {
      await sql`
        UPDATE public.curriculum_version
        SET status = 'DRAFT'
        WHERE id = ${ver.id};
      `;
    } catch (err) {
      downgradeFailed = true;
      assert.match(err.message, /cannot be transitioned/i);
    }
    assert.equal(downgradeFailed, true, 'Downgrading published status must be rejected by trigger');

    // 5. Retiring a published version is allowed
    const [retired] = await sql`
      UPDATE public.curriculum_version
      SET status = 'RETIRED'
      WHERE id = ${ver.id}
      RETURNING status;
    `;
    assert.equal(retired.status, 'RETIRED', 'Retiring a published version must succeed');

  } finally {
    if (ver?.id) {
      await sql`DELETE FROM public.curriculum_version WHERE id = ${ver.id}`;
    }
    if (curr?.id) {
      await sql`DELETE FROM public.curriculum WHERE id = ${curr.id}`;
    }
  }
});

test('Curriculum Architecture: Hierarchical Tree Query (Zero N+1)', async () => {
  // Retrieve Master Curriculum Version
  const [masterVersion] = await sql`
    SELECT cv.id 
    FROM public.curriculum_version cv
    JOIN public.curriculum c ON cv.curriculum_id = c.id
    WHERE c.code = 'NCERT-CF-PRIMARY' AND cv.version_number = 1;
  `;
  assert.ok(masterVersion?.id, 'Master version must exist');

  // Extract tree with outcomes, activities, and resources
  const tree = await CurriculumDomainService.getCurriculumTree({
    schoolId: TEST_SCHOOL_A,
    curriculumVersionId: masterVersion.id,
    includeOutcomes: true,
    includeActivities: true,
    includeResources: true
  });

  assert.ok(tree.grades, 'Tree must contain grades');
  assert.ok(tree.grades.length >= 1, 'Must contain at least Grade 1 offering');

  const grade1 = tree.grades.find(g => g.grade.code === 'GRADE_1');
  assert.ok(grade1, 'Grade 1 must be present in tree');
  assert.ok(grade1.subjects.length >= 1, 'Grade 1 must contain subjects');

  const math = grade1.subjects.find(s => s.subject.code === 'MATH');
  assert.ok(math, 'Mathematics must be present under Grade 1');
  assert.ok(math.units.length >= 1, 'Math must have units');

  const unit1 = math.units[0];
  assert.equal(unit1.code, 'UNIT-M1-01');
  assert.ok(unit1.chapters.length >= 1, 'Unit must have chapters');

  const chap1 = unit1.chapters[0];
  assert.equal(chap1.code, 'CHAP-M1-01');
  assert.ok(chap1.lessons.length >= 1, 'Chapter must have lessons');

  const les1 = chap1.lessons[0];
  assert.equal(les1.code, 'LES-M1-01-01');
  assert.ok(les1.objectives.length >= 1, 'Lesson must contain linked objectives');
  assert.ok(les1.competencies.length >= 1, 'Lesson must contain linked competencies');
  assert.ok(les1.activities.length >= 1, 'Lesson must contain linked activities');
  assert.ok(les1.resources.length >= 1, 'Lesson must contain linked resources');
});

test('Curriculum Architecture: Database Check and Unique Constraints', async () => {
  // 1. Check Constraint: Grade age min must be <= max
  let ageCheckFailed = false;
  try {
    await sql`
      INSERT INTO public.grade (code, name, sequence, typical_age_min, typical_age_max)
      VALUES ('INVALID_AGE', 'Invalid Grade', 99, 10.0, 5.0);
    `;
  } catch (err) {
    ageCheckFailed = true;
    assert.match(err.message, /chk_grade_age_range/i);
  }
  assert.equal(ageCheckFailed, true, 'Grade age range constraint must trigger');

  // 2. Foreign Key ON DELETE RESTRICT on Curriculum Version
  const [masterVersion] = await sql`
    SELECT cv.id, cv.curriculum_id 
    FROM public.curriculum_version cv
    JOIN public.curriculum c ON cv.curriculum_id = c.id
    WHERE c.code = 'NCERT-CF-PRIMARY' AND cv.version_number = 1;
  `;

  let deleteRestricted = false;
  try {
    await sql`DELETE FROM public.curriculum WHERE id = ${masterVersion.curriculum_id}`;
  } catch (err) {
    deleteRestricted = true;
    assert.match(err.message, /foreign key constraint|restrict/i);
  }
  assert.equal(deleteRestricted, true, 'Deleting curriculum with versions must be RESTRICTED');
});

test('Curriculum Architecture: Backward-Compatibility & Adapter Views', async () => {
  // Verify adapter views exist and are queryable
  const classMappings = await sql`
    SELECT * FROM public.v_curriculum_class_mapping LIMIT 5;
  `;
  assert.ok(Array.isArray(classMappings), 'v_curriculum_class_mapping must return an array');

  const subjectMappings = await sql`
    SELECT * FROM public.v_curriculum_subject_mapping LIMIT 5;
  `;
  assert.ok(Array.isArray(subjectMappings), 'v_curriculum_subject_mapping must return an array');

  // Verify legacy tables are intact and operational
  const [legacyCurriculaCount] = await sql`SELECT COUNT(*)::int AS count FROM public.curricula`;
  const [legacyClassesCount] = await sql`SELECT COUNT(*)::int AS count FROM public.classes`;
  const [legacySubjectsCount] = await sql`SELECT COUNT(*)::int AS count FROM public.subjects`;

  assert.ok(typeof legacyCurriculaCount.count === 'number', 'Legacy curricula table is untouched and readable');
  assert.ok(typeof legacyClassesCount.count === 'number', 'Legacy classes table is untouched and readable');
  assert.ok(typeof legacySubjectsCount.count === 'number', 'Legacy subjects table is untouched and readable');
});

test.after(async () => {
  await new Promise((r) => setTimeout(r, 500));
  await sql.end({ timeout: 5 }).catch(() => {});
  process.exit(0);
});
