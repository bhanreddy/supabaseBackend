import sql from '../db.js';
import { resolveSchoolDay, formatYMD } from './workingDayResolver.js';
import { academicScope, schoolDate, matchesOffering, denied } from './academicScope.js';

const numeric = value => value == null ? null : Number(value);
export function academicMetrics(plan) {
  const planned = numeric(plan?.expected_progress);
  const actual = numeric(plan?.actual_progress);
  const total = numeric(plan?.total_estimated_periods);
  const used = numeric(plan?.consumed_periods);
  const difference = planned == null || actual == null ? null : Number((actual - planned).toFixed(2));
  return {
    plannedCoveragePercentage: planned, actualCoveragePercentage: actual, differencePercentage: difference,
    status: difference == null ? 'UNKNOWN' : difference < 0 ? 'BEHIND' : plan?.health_status ?? 'UNKNOWN',
    requiredRecoveryPeriods: numeric(plan?.projected_delay_periods), plannedPeriods: total,
    completedPeriods: used, remainingPeriods: total == null || used == null ? null : Math.max(0, total - used),
    projectedCompletionDate: plan?.projected_completion_date ?? null
  };
}

/**
 * Service for Staff Academic Plan + Curriculum Workspace
 * Connects Published Curriculum → Academic Plan → Timetable → Daily Lesson Execution → Assessment → Progress → Recovery.
 * Strictly operates under school_id === 1.
 */
class StaffAcademicsService {
  /**
   * 1. Bootstrap Contract: GET /api/v1/academics/context
   * Resolves the authenticated staff member's academic context in School 1.
   */
  static async getContext({ schoolId, userId, personId, roles = [], permissions = [], db = sql }) {
    const numericSchoolId = Number(schoolId);
    if (numericSchoolId !== 1) {
      const err = new Error('Tenant violation: Staff Academics workspace is exclusively restricted to school_id = 1');
      err.statusCode = 403;
      err.code = 'TENANT_VIOLATION';
      throw err;
    }

    const { staff, year: academicYear, rows: assignmentRows, today } = await academicScope(db, numericSchoolId, {
      schoolId, internal_id: userId, person_id: personId, roles, permissions
    });
    const offerings = await db`
      SELECT a.id, a.curriculum_version_id, o.standard_grade_level, o.canonical_subject_code
      FROM school_curriculum_assignments a
      JOIN curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
      JOIN curriculum_offerings o ON o.curriculum_version_id=v.id
      WHERE a.school_id=${numericSchoolId} AND a.academic_year_id=${academicYear.id} AND a.status='ACTIVE'
        AND a.effective_from<=${today}::date AND (a.effective_until IS NULL OR a.effective_until>=${today}::date)
    `;
    // Expose a version only if the assignment is unambiguous for this grade and subject.
    const enrichedAssignments = await Promise.all(
      assignmentRows.map(async (row) => {
        const candidates = offerings.filter(o => matchesOffering(row, o));
        const assigned = candidates.length === 1 ? candidates[0] : null;
        const [plan] = await db`
          SELECT id, curriculum_id, status
          FROM academic_plans
          WHERE school_id = ${numericSchoolId}
            AND academic_year_id = ${academicYear.id}
            AND class_id = ${row.class_id}
            AND section_id = ${row.section_id}
            AND subject_id = ${row.subject_id}
            AND status IN ('ACTIVE', 'APPROVED') AND deleted_at IS NULL
          LIMIT 1
        `;

        // If no curriculum product assignment, find directly linked curriculum row
        const [directCurric] = await db`
          SELECT id, version, status
          FROM curricula
          WHERE school_id = ${numericSchoolId}
            AND academic_year_id = ${academicYear.id}
            AND class_id = ${row.class_id}
            AND subject_id = ${row.subject_id}
            AND status='ACTIVE' AND deleted_at IS NULL ORDER BY version DESC
          LIMIT 1
        `;

        return {
          classId: row.class_id,
          className: row.class_name,
          sectionId: row.section_id,
          sectionName: row.section_name,
          subjectId: row.subject_id,
          subjectName: row.subject_name,
          classSectionId: row.class_section_id,
          teacherRole: roles.includes('teacher') ? 'TEACHER' : null,
          curriculumAssignmentId: assigned?.id ?? null,
          curriculumVersionId: assigned?.curriculum_version_id ?? null,
          curriculumId: plan?.curriculum_id || directCurric?.id || null,
          academicPlanId: plan?.id || null
        };
      })
    );

    // 5. Evaluate permissions
    const isAdmin = roles.includes('admin') || roles.includes('principal');
    const canRecord = roles.includes('admin') || permissions.includes('academic_planner.progress') || permissions.includes('academics.manage');

    return {
      schoolId: 1,
      staffId: staff.id,
      staffName: staff.display_name || `${staff.first_name || ''} ${staff.last_name || ''}`.trim() || 'Staff Member',
      staffCode: staff.staff_code,
      academicYear: {
        id: academicYear.id,
        code: academicYear.code,
        name: academicYear.name || academicYear.code,
        startDate: academicYear.start_date,
        endDate: academicYear.end_date
      },
      assignments: enrichedAssignments,
      permissions: {
        curriculumRead: true,
        academicPlanRead: true,
        academicPlanEdit: isAdmin || permissions.includes('academic_planner.plan') || permissions.includes('academics.manage'),
        lessonExecute: canRecord,
        assessmentManage: isAdmin || permissions.includes('academic_planner.curriculum') || permissions.includes('academics.manage'),
        progressRecord: canRecord
      }
    };
  }

  /**
   * 2. Primary Staff Dashboard Overview: GET /api/v1/academics/staff/overview
   */
  static async getOverview({ schoolId, staffId, classId, sectionId, subjectId, date, academicYearId = null, classSectionId, curriculumVersionId = null, db = sql }) {
    const numericSchoolId = Number(schoolId);
    if (numericSchoolId !== 1) {
      const err = new Error('Tenant violation: Staff Academics workspace is exclusively restricted to school_id = 1');
      err.statusCode = 403;
      err.code = 'TENANT_VIOLATION';
      throw err;
    }

    if (!staffId || !classId || !sectionId || !subjectId) throw denied();
    const targetDate = date ? formatYMD(date) : await schoolDate(db, numericSchoolId);
    const day = await resolveSchoolDay(numericSchoolId, targetDate, db, {classSectionId, classId});
    const resolvedClassId = classId, resolvedSectionId = sectionId, resolvedSubjectId = subjectId;

    const [classRow] = await db`SELECT id, name FROM classes WHERE id = ${resolvedClassId} AND school_id = ${numericSchoolId}`;
    const [sectionRow] = await db`SELECT id, name FROM sections WHERE id = ${resolvedSectionId} AND school_id = ${numericSchoolId}`;
    const [subjectRow] = await db`SELECT id, name FROM subjects WHERE id = ${resolvedSubjectId} AND school_id = ${numericSchoolId}`;

    const academicContext = {
      className: classRow?.name ?? null,
      sectionName: sectionRow?.name ?? null,
      subjectName: subjectRow?.name ?? null,
      termName: null,
      dateFormatted: new Date(targetDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    };

    // 2. Find Academic Plan & Metrics
    const [plan] = await db`
      SELECT p.*, m.*
      FROM academic_plans p
      LEFT JOIN academic_plan_metrics m ON m.academic_plan_id = p.id AND m.school_id = p.school_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.class_id = ${resolvedClassId}
        AND p.section_id = ${resolvedSectionId}
        AND p.subject_id = ${resolvedSubjectId}
        AND (${academicYearId}::uuid IS NULL OR p.academic_year_id=${academicYearId})
        AND p.status IN ('ACTIVE','APPROVED')
        AND p.deleted_at IS NULL
      LIMIT 1
    `;

    // 3. Resolve Today's scheduled class & lesson
    const [todaySlot] = await db`
      SELECT ts.id, ts.period_number, ts.start_time, ts.end_time, ts.room_no
      FROM timetable_slots ts
      JOIN class_sections cs ON ts.class_section_id = cs.id
      WHERE ts.school_id = ${numericSchoolId}
        AND cs.class_id = ${resolvedClassId}
        AND cs.section_id = ${resolvedSectionId}
        AND ts.subject_id = ${resolvedSubjectId}
        AND cs.school_id=ts.school_id AND cs.academic_year_id=ts.academic_year_id AND cs.deleted_at IS NULL
        AND ${day.timetableEnabled} AND ts.day_of_week = ${day.timetableDay}
        AND ts.teacher_id = ${staffId}
        AND (${academicYearId}::uuid IS NULL OR cs.academic_year_id=${academicYearId})
        AND ts.deleted_at IS NULL
      ORDER BY ts.period_number ASC
      LIMIT 1
    `;

    // Current / upcoming lesson item for today
    let todayLesson = null;
    if (plan && todaySlot) {
      const [item] = await db`
        SELECT 
          i.id AS plan_item_id,
          i.sequence,
          i.planned_periods,
          i.actual_periods_consumed,
          i.status,
          tp.id AS topic_id,
          tp.title AS topic_title,
          ch.id AS chapter_id,
          ch.title AS chapter_title,
          u.id AS unit_id,
          u.title AS unit_title
        FROM academic_plan_items i
        JOIN curriculum_topics tp ON i.curriculum_topic_id = tp.id AND tp.school_id=i.school_id AND tp.deleted_at IS NULL
        JOIN curriculum_chapters ch ON tp.chapter_id = ch.id AND ch.school_id=i.school_id AND ch.deleted_at IS NULL
        LEFT JOIN curriculum_units u ON ch.unit_id = u.id
        WHERE i.academic_plan_id = ${plan.id}
          AND i.school_id = ${numericSchoolId}
          AND i.deleted_at IS NULL
          AND i.status IN ('IN_PROGRESS', 'PARTIALLY_COMPLETED', 'NOT_STARTED')
          AND i.planned_start_date <= ${targetDate}::date
          AND COALESCE(i.planned_end_date,i.planned_start_date) >= ${targetDate}::date
        ORDER BY 
          CASE i.status
            WHEN 'IN_PROGRESS' THEN 1
            WHEN 'PARTIALLY_COMPLETED' THEN 2
            WHEN 'NOT_STARTED' THEN 3
            ELSE 4
          END,
          i.sequence ASC
        LIMIT 1
      `;
      todayLesson = item || null;
    }

    // Enrich today's lesson with detailed lesson plan, outcomes, resources, and assessment
    let lessonPlan = null;
    let outcomes = [];
    let resources = [];
    let assessment = null;

    if (todayLesson?.topic_id) {
      const [lp] = await db`
        SELECT * FROM curriculum_lesson_plans
        WHERE lesson_id = ${todayLesson.topic_id} AND school_id = ${numericSchoolId} AND deleted_at IS NULL AND status IN ('approved','published')
        ORDER BY version DESC LIMIT 1
      `;
      lessonPlan = lp || null;

      outcomes = await db`
        SELECT id, code, statement, domain, bloom_level
        FROM learning_outcomes
        WHERE node_id = ${todayLesson.topic_id} AND school_id = ${numericSchoolId} AND deleted_at IS NULL AND status IN ('approved','published')
        ORDER BY sequence ASC
      `;

      if (lp?.materials && lp.materials.length > 0) {
        resources = await db`
          SELECT id, title, resource_type, external_url
          FROM learning_resources
          WHERE id = ANY(${lp.materials}) AND school_id = ${numericSchoolId} AND deleted_at IS NULL AND upload_status='ready'
        `;
      }

      const [ass] = await db`
        SELECT id, title, type, delivery_mode, total_marks, passing_marks, duration_minutes, instructions
        FROM curriculum_v1_assessments
        WHERE node_id = ${todayLesson.topic_id} AND school_id = ${numericSchoolId} AND deleted_at IS NULL AND status IN ('approved','published')
        LIMIT 1
      `;
      assessment = ass || null;
    }

    const todayPeriod = {
      period: todaySlot?.period_number ?? null,
      periodNumber: todaySlot?.period_number ?? null,
      time: todaySlot ? `${String(todaySlot.start_time).slice(0, 5)} – ${String(todaySlot.end_time).slice(0, 5)}` : null,
      room: todaySlot?.room_no ?? null,
      title: todayLesson?.topic_title ?? null,
      topicId: todayLesson?.topic_id ?? null,
      lessonTitle: todayLesson?.topic_title ?? null,
      unitTitle: todayLesson?.unit_title ?? null,
      chapterTitle: todayLesson?.chapter_title ?? null,
      lessonPath: todayLesson ? [todayLesson.unit_title, todayLesson.chapter_title, todayLesson.topic_title].filter(Boolean).join(' → ') : null,
      primaryObjective: outcomes[0]?.statement ?? null,
      learningObjectives: outcomes.map(o => o.statement),
      teachingMode: lessonPlan?.teaching_mode ?? null,
      materials: resources.map(r => r.title), resources,
      activities: Array.isArray(lessonPlan?.activities) ? lessonPlan.activities : [],
      explanation: lessonPlan?.explanation ?? null,
      teacherNotes: lessonPlan?.teacher_notes ?? null,
      assessment: assessment ? {
        title: assessment.title, type: assessment.type, totalMarks: numeric(assessment.total_marks),
        passingMarks: numeric(assessment.passing_marks), instructions: assessment.instructions
      } : null,
      status: todayLesson?.status ?? null,
      planId: plan?.id || null,
      planItemId: todayLesson?.plan_item_id || null,
      canStart: Boolean(todayLesson),
      canComplete: Boolean(todayLesson)
    };

    academicContext.curriculumId = plan?.curriculum_id || null;
    todayPeriod.periodTime = todayPeriod.time;
    academicContext.curriculumVersionId = curriculumVersionId;
    academicContext.planId = plan?.id || null;

    // 4. Authoritative Academic Progress Metrics
    const academicProgress = academicMetrics(plan);

    // 5. This Week Schedule Resolution (Mon - Fri)
    const thisWeek = await this.resolveWeekSchedule({ db, classSectionId, classId,
      schoolId: numericSchoolId,
      planId: plan?.id,
      targetDate
    });

    // 6. Upcoming Checkpoints & Assessments
    const upcoming = await this.resolveUpcomingCheckpoints({ db,
      schoolId: numericSchoolId,
      planId: plan?.id,
      targetDate
    });

    // 7. Recovery Alert (if behind or at risk)
    let recoveryAlert = null;
    if (academicProgress.status === 'BEHIND') {
      recoveryAlert = {
        title: 'Behind schedule', topic: todayPeriod.unitTitle,
        deviationText: `${Math.abs(academicProgress.differencePercentage)} percentage points behind schedule`,
        causes: [], currentCompletion: academicProgress.projectedCompletionDate,
        requiredCompletion: plan.target_completion_date, planId: plan.id
      };
    }

    return {
      academicContext,
      today: todayPeriod,
      academicProgress,
      thisWeek,
      upcoming,
      recoveryAlert,
      // Direct question-mapped aliases for maximum developer ergonomics & prompt conformity:
      whatShouldITeach: {
        className: academicContext.className,
        sectionName: academicContext.sectionName,
        subjectName: academicContext.subjectName,
        termName: academicContext.termName,
        unitTitle: todayPeriod.unitTitle,
        chapterTitle: todayPeriod.chapterTitle,
        lessonTitle: todayPeriod.lessonTitle,
        path: todayPeriod.lessonPath
      },
      whatAmITeachingToday: todayPeriod,
      amIAheadOrBehind: academicProgress,
      thisWeekSchedule: thisWeek,
      whatShouldHappenNext: {
        upcomingCheckpoints: upcoming,
        recoveryAlert: recoveryAlert
      }
    };
  }

  /**
   * Helper: Resolves Monday - Friday status for the active week.
   */
  static async resolveWeekSchedule({ schoolId, planId, targetDate, classSectionId, classId, db = sql }) {
    const numericSchoolId = Number(schoolId);
    const curr = new Date(targetDate);
    const dayIndex = curr.getUTCDay(); // 0 is Sunday, 1 is Monday
    const distanceToMonday = (dayIndex === 0 ? -6 : 1) - dayIndex;
    const monday = new Date(curr);
    monday.setUTCDate(curr.getUTCDate() + distanceToMonday);

    const weekDays = [
      { name: 'Mon', offset: 0 },
      { name: 'Tue', offset: 1 },
      { name: 'Wed', offset: 2 },
      { name: 'Thu', offset: 3 },
      { name: 'Fri', offset: 4 }
    ];

    const result = [];
    for (const wd of weekDays) {
      const d = new Date(monday);
      d.setUTCDate(monday.getUTCDate() + wd.offset);
      const dateStr = formatYMD(d);

      // Check holiday via workingDayResolver
      const dayResolution = await resolveSchoolDay(numericSchoolId, dateStr, db, {classSectionId, classId});
      if (dayResolution.isHoliday) {
        result.push({
          day: wd.name,
          date: dateStr,
          status: 'HOLIDAY',
          symbol: '!',
          label: 'Holiday adjustment',
          description: dayResolution.reason || 'School holiday'
        });
        continue;
      }

      // Check lesson execution for this date
      let event = null;
      let item = null;
      if (planId) {
        const [ev] = await db`
          SELECT e.status, tp.title, i.sequence
          FROM academic_progress_events e
          JOIN academic_plan_items i ON e.academic_plan_item_id = i.id
          JOIN curriculum_topics tp ON i.curriculum_topic_id = tp.id
          WHERE e.academic_plan_id = ${planId}
            AND e.school_id = ${numericSchoolId}
            AND e.date = ${dateStr}
          ORDER BY e.created_at DESC
          LIMIT 1
        `;
        event = ev;

        if (!event) {
          const [it] = await db`
            SELECT i.sequence, i.status, tp.title
            FROM academic_plan_items i
            JOIN curriculum_topics tp ON i.curriculum_topic_id = tp.id
            WHERE i.academic_plan_id = ${planId}
              AND i.school_id = ${numericSchoolId}
              AND i.deleted_at IS NULL
              AND ${dateStr}::date BETWEEN i.planned_start_date AND COALESCE(i.planned_end_date,i.planned_start_date)
            ORDER BY i.sequence
            LIMIT 1
          `;
          item = it;
        }
      }

      const status = event?.status ?? (!item || dateStr < targetDate ? 'UNKNOWN' : dateStr === targetDate ? 'CURRENT' : 'UPCOMING');
      result.push({
        day: wd.name, date: dateStr, status,
        symbol: status === 'COMPLETED' ? '✓' : status === 'UNKNOWN' ? '—' : '→',
        label: event?.title ?? item?.title ?? 'No data'
      });
    }

    return result;
  }

  /**
   * Helper: Resolves upcoming assessments, checkpoints, and reviews.
   */
  static async resolveUpcomingCheckpoints({ schoolId, planId, db = sql }) {
    const numericSchoolId = Number(schoolId);
    const checkpoints = [];

    // 1. Check curriculum formative/summative assessments linked to plan
    if (planId) {
      const assessments = await db`
        SELECT a.id, a.title, a.type, a.total_marks
        FROM curriculum_v1_assessments a
        JOIN academic_plans p ON p.curriculum_id = a.curriculum_id
        WHERE p.id = ${planId}
          AND a.school_id = ${numericSchoolId}
          AND a.deleted_at IS NULL AND a.status IN ('approved','published')
        ORDER BY a.id LIMIT 2
      `;
      for (const a of assessments) {
        checkpoints.push({
          id: a.id,
          title: a.title,
          type: 'ASSESSMENT',
          dateText: null
        });
      }
    }

    return checkpoints;
  }

  /**
   * 3. Effective Curriculum Browser: GET /api/v1/academics/curriculum/effective
   */
  static async getEffectiveCurriculum({ schoolId, curriculumId, curriculumVersionId, classId, subjectId, sectionId }) {
    const numericSchoolId = Number(schoolId);
    if (numericSchoolId !== 1) {
      const err = new Error('Tenant violation: school_id must equal 1');
      err.statusCode = 403;
      err.code = 'TENANT_VIOLATION';
      throw err;
    }

    // 1. Resolve target curriculum
    const targetCurriculumId = curriculumId;
    if (!targetCurriculumId) {
      const err = new Error('No curriculum found for given context');
      err.statusCode = 404;
      err.code = 'CURRICULUM_NOT_FOUND';
      throw err;
    }

    // 2. Fetch Curriculum metadata & version
    const [curric] = await sql`
      SELECT 
        c.id, c.name, c.version, c.status, c.class_id, c.subject_id, c.academic_year_id,
        cl.name AS class_name,
        s.name AS subject_name,
        ay.code AS academic_year_code
      FROM curricula c
      JOIN classes cl ON c.class_id = cl.id
      JOIN subjects s ON c.subject_id = s.id
      JOIN academic_years ay ON c.academic_year_id = ay.id
      WHERE c.id = ${targetCurriculumId}
        AND c.school_id = ${numericSchoolId}
        AND c.deleted_at IS NULL AND c.status='ACTIVE'
    `;

    // 3. Fetch Units
    if (!curric) throw Object.assign(new Error('Curriculum unavailable'), { statusCode: 404, code: 'CURRICULUM_NOT_FOUND' });
    const units = await sql`
      SELECT id, title, sequence, estimated_periods, description
      FROM curriculum_units
      WHERE curriculum_id = ${targetCurriculumId}
        AND school_id = ${numericSchoolId}
      ORDER BY sequence ASC
    `;

    // 4. Fetch Chapters
    const chapters = await sql`
      SELECT id, unit_id, title, sequence, estimated_periods, description
      FROM curriculum_chapters
      WHERE unit_id IN (SELECT id FROM curriculum_units WHERE curriculum_id = ${targetCurriculumId} AND school_id = ${numericSchoolId})
        AND school_id = ${numericSchoolId}
      ORDER BY sequence ASC
    `;

    // 5. Fetch Topics/Lessons
    const topics = await sql`
      SELECT id, chapter_id, title, sequence, estimated_periods, description, is_optional
      FROM curriculum_topics
      WHERE chapter_id IN (
        SELECT id FROM curriculum_chapters WHERE unit_id IN (
          SELECT id FROM curriculum_units WHERE curriculum_id = ${targetCurriculumId} AND school_id = ${numericSchoolId}
        ) AND school_id = ${numericSchoolId}
      )
        AND school_id = ${numericSchoolId}
      ORDER BY sequence ASC
    `;

    // 6. Fetch Lesson Plans & Activities
    const lessonPlans = await sql`
      SELECT 
        id, lesson_id, title, duration_minutes, teaching_mode,
        objectives, materials, activities, explanation, guided_practice,
        teacher_notes
      FROM curriculum_lesson_plans
      WHERE status IN ('approved','published') AND curriculum_id = ${targetCurriculumId}
        AND school_id = ${numericSchoolId}
        AND deleted_at IS NULL
    `;
    const lessonPlanMap = new Map();
    lessonPlans.forEach(lp => lessonPlanMap.set(lp.lesson_id, lp));

    // 7. Fetch Assessments & Questions
    const assessments = await sql`
      SELECT 
        a.id, a.node_id, a.title, a.type, a.total_marks, a.passing_marks,
        a.duration_minutes, a.instructions, a.outcomes
      FROM curriculum_v1_assessments a
      WHERE a.status IN ('approved','published') AND a.curriculum_id = ${targetCurriculumId}
        AND a.school_id = ${numericSchoolId}
        AND a.deleted_at IS NULL
    `;
    const assessmentMap = new Map();
    assessments.forEach(a => {
      const list = assessmentMap.get(a.node_id) || [];
      list.push(a);
      assessmentMap.set(a.node_id, list);
    });

    // 8. Fetch Learning Resources
    const resources = await sql`
      SELECT id, title, description, resource_type, external_url, mime_type, metadata
      FROM learning_resources
      WHERE upload_status='ready' AND curriculum_id = ${targetCurriculumId}
        AND school_id = ${numericSchoolId}
        AND deleted_at IS NULL
    `;

    // 9. Fetch Learning Outcomes & Competencies
    const outcomes = await sql`
      SELECT id, node_id, code, statement, domain, bloom_level, competency_id
      FROM learning_outcomes
      WHERE status IN ('approved','published') AND curriculum_id = ${targetCurriculumId}
        AND school_id = ${numericSchoolId}
        AND deleted_at IS NULL
    `;
    const outcomeMap = new Map();
    outcomes.forEach(o => {
      const list = outcomeMap.get(o.node_id) || [];
      list.push(o);
      outcomeMap.set(o.node_id, list);
    });

    const competencies = await sql`
      SELECT id, code, name, description, category
      FROM competencies
      WHERE school_id = ${numericSchoolId}
        AND deleted_at IS NULL
    `;
    const compMap = new Map(competencies.map(c => [c.id, c]));

    // 10. Fetch current execution status for class/section if academic plan exists
    const statusMap = new Map();
    if (classId && sectionId) {
      const items = await sql`
        SELECT i.curriculum_topic_id, i.status, i.actual_periods_consumed, i.completed_at
        FROM academic_plan_items i
        JOIN academic_plans p ON i.academic_plan_id = p.id
        WHERE p.curriculum_id = ${targetCurriculumId}
          AND p.class_id = ${classId}
          AND p.section_id = ${sectionId}
          AND p.status IN ('ACTIVE','APPROVED') AND p.deleted_at IS NULL
          AND p.school_id = ${numericSchoolId}
          AND i.deleted_at IS NULL
      `;
      items.forEach(it => statusMap.set(it.curriculum_topic_id, it.status));
    }

    // Assemble hierarchical tree
    const topicList = topics.map(tp => {
      const lp = lessonPlanMap.get(tp.id);
      const tpAssessments = assessmentMap.get(tp.id) || [];
      const tpOutcomes = outcomeMap.get(tp.id) || [];
      const execStatus = statusMap.get(tp.id) ?? 'UNKNOWN';

      return {
        id: tp.id,
        title: tp.title,
        sequence: tp.sequence,
        estimatedPeriods: tp.estimated_periods ?? null,
        isOptional: tp.is_optional || false,
        executionStatus: execStatus,
        lessonPlan: lp || null,
        assessment: tpAssessments[0] || null,
        objectives: tpOutcomes.length > 0 ? tpOutcomes.map(o => o.statement) : (lp?.objectives ? (Array.isArray(lp.objectives) ? lp.objectives : [lp.objectives]) : []),
        competencies: tpOutcomes.map(o => compMap.get(o.competency_id)?.name).filter(Boolean),
        activities: Array.isArray(lp?.activities) ? lp.activities : [],
        resources: resources.filter(r => lp?.materials?.includes(r.id)).map(r => ({
          id: r.id,
          title: r.title,
          type: r.resource_type,
          url: r.external_url ?? null
        })),
        assessments: tpAssessments.map(a => ({
          id: a.id,
          title: a.title,
          type: a.type,
          totalMarks: a.total_marks
        }))
      };
    });

    const chapterList = chapters.map(ch => ({
      id: ch.id,
      unitId: ch.unit_id,
      title: ch.title,
      sequence: ch.sequence,
      estimatedPeriods: ch.estimated_periods,
      lessons: topicList.filter(t => t.id && topics.find(raw => raw.id === t.id && raw.chapter_id === ch.id))
    }));

    const unitList = units.map(u => ({
      id: u.id,
      title: u.title,
      sequence: u.sequence,
      estimatedPeriods: u.estimated_periods,
      chapters: chapterList.filter(ch => ch.unitId === u.id)
    }));

    return {
      curriculumId: curric.id,
      name: curric.name,
      version: {
        number: `v${curric.version}`, status: curric.status
      },
      className: curric.class_name,
      subjectName: curric.subject_name,
      academicYear: curric.academic_year_code,
      hierarchy: unitList,
      units: unitList
    };
  }

  /**
   * 4. Recovery & Catch-Up Service: GET /api/v1/academics/plans/:planId/recovery
   */
  static async getPlanRecovery({ schoolId, planId }) {
    const numericSchoolId = Number(schoolId);
    if (numericSchoolId !== 1) {
      const err = new Error('Tenant violation: school_id must equal 1');
      err.statusCode = 403;
      err.code = 'TENANT_VIOLATION';
      throw err;
    }

    const [plan] = await sql`
      SELECT p.*, m.*
      FROM academic_plans p
      LEFT JOIN academic_plan_metrics m ON m.academic_plan_id = p.id AND m.school_id = p.school_id
      WHERE p.id = ${planId} AND p.school_id = ${numericSchoolId} AND p.deleted_at IS NULL
    `;

    if (!plan) {
      const err = new Error('Academic Plan not found');
      err.statusCode = 404;
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }

    const metrics = academicMetrics(plan);
    return {
      ...metrics, planId: plan.id, deviationPercentage: metrics.differencePercentage,
      causes: [], candidateRecoverySlots: [], recoveryProposal: null,
      forecast: {
        currentProjectedCompletion: plan.projected_completion_date ?? null,
        targetRequiredCompletion: plan.target_completion_date ?? null,
        delayDays: numeric(plan.projected_delay_days)
      }
    };
  }
}

export default StaffAcademicsService;
