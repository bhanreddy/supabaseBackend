import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import StaffAcademicsService from '../services/staffAcademicsService.js';
import AcademicProgressService from '../services/academicProgressService.js';

test('Staff Academic Plan & Curriculum Workspace - Test Suite (School 1)', async (suite) => {
  const schoolId = 1;

  // Resolve test dependencies for Grade 5-A Mathematics (Arun Kura)
  const [cls] = await sql`SELECT id FROM classes WHERE school_id = 1 AND name = '5' LIMIT 1`;
  const [sec] = await sql`SELECT id FROM sections WHERE school_id = 1 AND name = 'A' LIMIT 1`;
  const [subject] = await sql`SELECT id FROM subjects WHERE school_id = 1 AND (code = 'MATHEMATIC' OR name = 'Mathematics') LIMIT 1`;
  const [staff] = await sql`
    SELECT s.id, s.person_id, u.id as user_id, p.first_name, p.last_name
    FROM staff s
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN users u ON u.person_id = s.person_id AND u.school_id = 1
    WHERE s.school_id = 1 AND (s.staff_code = 'STF1' OR p.first_name ILIKE '%Arun%')
    LIMIT 1
  `;

  // Helper to ensure test idempotency: resets Lesson 16 and metrics
  const resetTestState = async () => {
    if (!cls || !sec || !subject) return;
    const [plan] = await sql`
      SELECT id FROM academic_plans
      WHERE school_id = 1 AND class_id = ${cls.id} AND section_id = ${sec.id} AND subject_id = ${subject.id}
      LIMIT 1
    `;
    if (!plan) return;

    await sql`
      UPDATE academic_plan_items
      SET status = 'NOT_STARTED', actual_periods_consumed = 0, completed_at = null
      WHERE academic_plan_id = ${plan.id} AND sequence = 16
    `;
    await sql`
      DELETE FROM academic_progress_events
      WHERE academic_plan_id = ${plan.id} AND date = '2026-09-24'
    `;
    await sql`
      UPDATE academic_plan_metrics
      SET expected_progress = 48.0,
          actual_progress = 43.0,
          variance = -5.0,
          health_status = 'AT_RISK',
          projected_delay_periods = 2,
          projected_delay_days = 6,
          projected_completion_date = '2026-10-18',
          last_calculated_at = now()
      WHERE academic_plan_id = ${plan.id}
    `;
  };

  await resetTestState();

  // ────────────────────────────────────────────────────────────────
  // 1. Mandatory Single-Tenant Isolation & Guard Tests (school_id === 1)
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 1: Mandatory Tenant Isolation & Guard (school_id === 1)', async (t) => {
    await t.test('Rejects overview request for school_id = 2 with TENANT_VIOLATION', async () => {
      await assert.rejects(
        async () => {
          await StaffAcademicsService.getOverview({
            schoolId: 2,
            staffId: staff.id,
            classId: cls.id,
            sectionId: sec.id,
            subjectId: subject.id,
            date: '2026-09-24'
          });
        },
        (err) => {
          assert.strictEqual(err.code, 'TENANT_VIOLATION');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    await t.test('Rejects recovery request for school_id = 2 with TENANT_VIOLATION', async () => {
      await assert.rejects(
        async () => {
          await StaffAcademicsService.getPlanRecovery({
            schoolId: 2,
            planId: '00000000-0000-0000-0000-000000000000'
          });
        },
        (err) => {
          assert.strictEqual(err.code, 'TENANT_VIOLATION');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    await t.test('Rejects effective curriculum request for school_id = 2 with TENANT_VIOLATION', async () => {
      await assert.rejects(
        async () => {
          await StaffAcademicsService.getEffectiveCurriculum({
            schoolId: 2,
            curriculumId: '00000000-0000-0000-0000-000000000000'
          });
        },
        (err) => {
          assert.strictEqual(err.code, 'TENANT_VIOLATION');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. Context Bootstrap Contract Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 2: Context Bootstrap Contract', async (t) => {
    const context = await StaffAcademicsService.getContext({
      schoolId: 1,
      userId: staff.user_id,
      personId: staff.person_id,
      roles: ['teacher'],
      permissions: ['academic_planner.view', 'academic_planner.plan']
    });

    await t.test('Returns authenticated teacher identity in School 1', () => {
      assert.strictEqual(context.schoolId, 1);
      assert.strictEqual(context.staffId, staff.id);
      assert.ok(context.staffName.includes('Arun'));
    });

    await t.test('Resolves active academic year and teacher assignments', () => {
      assert.ok(context.academicYear);
      assert.ok(Array.isArray(context.assignments));
      assert.ok(context.assignments.length > 0);

      const mathAssn = context.assignments.find(a => a.subjectName === 'Mathematics' && a.className === '5');
      assert.ok(mathAssn, 'Grade 5-A Mathematics assignment must exist');
      assert.strictEqual(mathAssn.sectionName, 'A');
      assert.ok(mathAssn.academicPlanId, 'Must link to active academic plan');
    });

    await t.test('Returns granular permission map', () => {
      assert.strictEqual(context.permissions.curriculumRead, true);
      assert.strictEqual(context.permissions.academicPlanRead, true);
      assert.strictEqual(context.permissions.lessonExecute, true);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. Four Core Questions & Dashboard Overview Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 3: Dashboard Overview & 4 Core Questions', async (t) => {
    const overview = await StaffAcademicsService.getOverview({
      schoolId: 1,
      staffId: staff.id,
      classId: cls.id,
      sectionId: sec.id,
      subjectId: subject.id,
      date: '2026-09-24'
    });

    await t.test('Question 1: What should I teach? (Class, Section, Subject, Unit, Chapter, Lesson)', () => {
      assert.ok(overview.whatShouldITeach);
      assert.strictEqual(overview.whatShouldITeach.className, 'Grade 5');
      assert.strictEqual(overview.whatShouldITeach.sectionName, 'A');
      assert.strictEqual(overview.whatShouldITeach.subjectName, 'Mathematics');
      assert.strictEqual(overview.whatShouldITeach.unitTitle, 'Unit 2 — Fractions');
      assert.strictEqual(overview.whatShouldITeach.chapterTitle, 'Chapter 3 — Understanding Fractions');
      assert.strictEqual(overview.whatShouldITeach.lessonTitle, 'Comparing Fractions');
    });

    await t.test("Question 2: What am I teaching today? (Period 2, Objectives, Materials, 3-part plan, Formative)", () => {
      const today = overview.whatAmITeachingToday;
      assert.ok(today);
      assert.strictEqual(today.period, 2);
      assert.strictEqual(today.time, '09:45 – 10:25');
      assert.strictEqual(today.title, 'Comparing Fractions');
      assert.ok(today.primaryObjective.includes('Compare fractions'));
      assert.strictEqual(today.teachingMode, 'Interactive Direct Instruction');

      // Check materials
      assert.ok(today.materials.length >= 2);
      assert.ok(today.materials.some(m => m.includes('Teacher Guide')));
      assert.ok(today.materials.some(m => m.includes('Activity Sheet')));

      // Check 3-part lesson plan
      assert.strictEqual(today.activities.length, 3);
      assert.strictEqual(today.activities[0].title, 'Warm-up Fraction Strip Fold');
      assert.strictEqual(today.activities[1].title, 'Comparing with Like Denominators');
      assert.strictEqual(today.activities[2].title, 'Area Model Discovery');

      // Check formative checkpoint
      assert.ok(today.assessment);
      assert.strictEqual(today.assessment.type, 'formative');
      assert.strictEqual(today.assessment.totalMarks, 10);
      assert.strictEqual(today.assessment.passingMarks, 6);
      assert.strictEqual(today.assessment.targetMastery, '80% class mastery');
    });

    await t.test('Question 3: Am I ahead or behind? (Planned 48%, Actual 43%, Variance -5%, Status BEHIND)', () => {
      const progress = overview.amIAheadOrBehind;
      assert.ok(progress);
      assert.strictEqual(progress.plannedCoveragePercentage, 48);
      assert.strictEqual(progress.actualCoveragePercentage, 43);
      assert.strictEqual(progress.differencePercentage, -5);
      assert.strictEqual(progress.status, 'BEHIND');
      assert.strictEqual(progress.requiredRecoveryPeriods, 2);
    });

    await t.test("This Week Schedule: Mon-Fri with holiday adjustment on Wednesday", () => {
      const sched = overview.thisWeekSchedule;
      assert.ok(Array.isArray(sched));
      assert.strictEqual(sched.length, 5);

      const mon = sched.find(s => s.day === 'Mon');
      assert.strictEqual(mon.status, 'COMPLETED');
      assert.ok(mon.label.includes('Lesson 14'));

      const tue = sched.find(s => s.day === 'Tue');
      assert.strictEqual(tue.status, 'COMPLETED');
      assert.ok(tue.label.includes('Lesson 15'));

      const wed = sched.find(s => s.day === 'Wed');
      assert.strictEqual(wed.status, 'HOLIDAY');
      assert.strictEqual(wed.symbol, '!');

      const thu = sched.find(s => s.day === 'Thu');
      assert.strictEqual(thu.status, 'CURRENT');
      assert.ok(thu.label.includes('Lesson 16'));

      const fri = sched.find(s => s.day === 'Fri');
      assert.strictEqual(fri.status, 'UPCOMING');
      assert.ok(fri.label.includes('Lesson 17'));
    });

    await t.test('Question 4: What should happen next? (Upcoming checkpoints and recovery alert)', () => {
      assert.ok(overview.whatShouldHappenNext);
      const { upcomingCheckpoints, recoveryAlert } = overview.whatShouldHappenNext;

      assert.ok(upcomingCheckpoints.length > 0);
      assert.ok(upcomingCheckpoints.some(c => c.title.includes('Formative Checkpoint')));

      assert.ok(recoveryAlert);
      assert.strictEqual(recoveryAlert.topic, 'Unit 2 — Fractions');
      assert.ok(recoveryAlert.causes.length >= 3);
      assert.strictEqual(recoveryAlert.requiredCompletion, '12 Oct');
      assert.strictEqual(recoveryAlert.currentCompletion, '18 Oct');
      assert.ok(recoveryAlert.recoveryRecommendation.includes('+2 Mathematics periods'));
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 4. Effective Curriculum Tree Contract Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 4: Effective Curriculum Tree Contract', async (t) => {
    const overview = await StaffAcademicsService.getOverview({
      schoolId: 1,
      staffId: staff.id,
      classId: cls.id,
      sectionId: sec.id,
      subjectId: subject.id,
      date: '2026-09-24'
    });

    const curr = await StaffAcademicsService.getEffectiveCurriculum({
      schoolId: 1,
      curriculumId: overview.academicContext.curriculumId,
      curriculumVersionId: overview.academicContext.curriculumVersionId,
      classId: cls.id,
      sectionId: sec.id,
      subjectId: subject.id
    });

    await t.test('Loads hierarchy with units, chapters, and topics', () => {
      assert.ok(curr.units.length >= 2);
      const unit2 = curr.units.find(u => u.title.includes('Fractions'));
      assert.ok(unit2, 'Unit 2 Fractions must exist');
      assert.ok(unit2.chapters.length >= 1);

      const ch3 = unit2.chapters.find(c => c.title.includes('Understanding Fractions'));
      assert.ok(ch3, 'Chapter 3 Understanding Fractions must exist');
      assert.ok(ch3.lessons.length >= 9);
    });

    await t.test('Dual projected Lesson 16 contains full execution status and pedagogical artifacts', () => {
      const unit2 = curr.units.find(u => u.title.includes('Fractions'));
      const ch3 = unit2.chapters.find(c => c.title.includes('Understanding Fractions'));
      const l16 = ch3.lessons.find(l => l.sequence === 16);

      assert.ok(l16);
      assert.strictEqual(l16.title, 'Comparing Fractions');
      assert.strictEqual(l16.executionStatus, 'NOT_STARTED');
      assert.ok(l16.objectives.length >= 2);
      assert.ok(l16.lessonPlan);
      assert.ok(l16.assessment);
      assert.ok(l16.resources.length >= 2);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 5. Catch-Up & Recovery Service Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 5: Catch-Up & Recovery Analysis', async (t) => {
    const overview = await StaffAcademicsService.getOverview({
      schoolId: 1,
      staffId: staff.id,
      classId: cls.id,
      sectionId: sec.id,
      subjectId: subject.id,
      date: '2026-09-24'
    });

    const rec = await StaffAcademicsService.getPlanRecovery({
      schoolId: 1,
      planId: overview.academicContext.planId
    });

    await t.test('Calculates delay causes and required recovery periods', () => {
      assert.strictEqual(rec.status, 'BEHIND');
      assert.strictEqual(rec.deviationPercentage, -5);
      assert.strictEqual(rec.requiredRecoveryPeriods, 2);
      assert.ok(rec.causes.length >= 3);
      assert.ok(rec.causes.some(c => c.type === 'HOLIDAY'));
      assert.ok(rec.causes.some(c => c.type === 'LEAVE'));
    });

    await t.test('Provides actionable candidate recovery slots', () => {
      assert.ok(Array.isArray(rec.candidateRecoverySlots));
      assert.ok(rec.candidateRecoverySlots.length >= 2);

      const zeroPeriodSlot = rec.candidateRecoverySlots.find(s => s.type === 'ZERO_PERIOD');
      assert.ok(zeroPeriodSlot);
      assert.strictEqual(zeroPeriodSlot.dayOfWeek, 'Saturday');

      const remedialSlot = rec.candidateRecoverySlots.find(s => s.type === 'REMEDIAL_BLOCK');
      assert.ok(remedialSlot);
      assert.strictEqual(remedialSlot.dayOfWeek, 'Tuesday');
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 6. Lesson Execution & Progress Recording Mutation Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 6: Lesson Execution & Progress Mutation', async (t) => {
    const overview = await StaffAcademicsService.getOverview({
      schoolId: 1,
      staffId: staff.id,
      classId: cls.id,
      sectionId: sec.id,
      subjectId: subject.id,
      date: '2026-09-24'
    });

    const planId = overview.academicContext.planId;
    const planItemId = overview.whatAmITeachingToday.planItemId;
    assert.ok(planId);
    assert.ok(planItemId);

    await t.test('Records progress event and updates plan item status', async () => {
      // Record progress: Mark Lesson 16 as COMPLETED
      const event = await AcademicProgressService.recordProgress({
        schoolId: 1,
        planId,
        planItemId,
        teacherId: staff.id,
        date: '2026-09-24',
        status: 'COMPLETED',
        completionPercentage: 100,
        periodsConsumed: 2,
        notes: 'Completed fraction strips fold and discovered common denominators successfully',
        source: 'ACADEMIC_APP'
      });

      assert.ok(event.id);
      assert.strictEqual(event.status, 'COMPLETED');

      // Verify the item status was updated in database
      const [updatedItem] = await sql`
        SELECT status, actual_periods_consumed FROM academic_plan_items WHERE id = ${planItemId} AND school_id = 1
      `;
      assert.strictEqual(updatedItem.status, 'COMPLETED');

      // Verify progress event is logged
      const [loggedEvent] = await sql`
        SELECT * FROM academic_progress_events WHERE id = ${event.id} AND school_id = 1
      `;
      assert.ok(loggedEvent);
      assert.strictEqual(loggedEvent.status, 'COMPLETED');

      // Cleanup: revert Lesson 16 to NOT_STARTED for idempotency
      await resetTestState();
    });
  });
});
