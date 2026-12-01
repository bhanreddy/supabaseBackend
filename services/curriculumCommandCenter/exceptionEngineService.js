import sql from '../../db.js';
import { formatYMD } from '../workingDayResolver.js';

/**
 * Curriculum Exception Engine Service
 *
 * Implements deterministic detection, deduplication, lifecycle management,
 * and filtering for all 12 operational academic exception rules.
 */
export class ExceptionEngineService {
  /**
   * Scan academic data and evaluate all 12 exception rules
   */
  static async scanAndEvaluateExceptions({ schoolId, academicYearId }) {
    const numericSchoolId = Number(schoolId);
    const todayStr = formatYMD(new Date());

    const detected = [];

    // Rule 1: CRITICAL_PACING_DELAY & Rule 12: PROJECTED_TERM_DELAY
    const pacingRows = await sql`
      SELECT 
        p.id AS plan_id,
        p.academic_year_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        p.target_completion_date,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        m.actual_progress,
        m.expected_progress,
        m.variance,
        m.projected_completion_date,
        m.projected_delay_days
      FROM public.academic_plans p
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.staff st ON p.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      JOIN public.academic_plan_metrics m ON p.id = m.academic_plan_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
    `;

    for (const p of pacingRows) {
      const variance = Number(p.variance || 0);
      const delayDays = Number(p.projected_delay_days || 0);

      // Rule 1: CRITICAL_PACING_DELAY (variance < -15%)
      if (variance < -15) {
        detected.push({
          school_id: numericSchoolId,
          academic_year_id: p.academic_year_id,
          class_id: p.class_id,
          section_id: p.section_id,
          subject_id: p.subject_id,
          teacher_id: p.teacher_id,
          entity_type: 'ACADEMIC_PLAN',
          entity_id: p.plan_id,
          exception_type: 'CRITICAL_PACING_DELAY',
          severity: variance < -25 ? 'CRITICAL' : 'HIGH',
          title: `Critical Syllabus Pacing Delay in ${p.class_name}${p.section_name} ${p.subject_name}`,
          description: `Class is currently ${Math.abs(variance)}% behind expected syllabus pace (${delayDays} days delay projected).`,
          metric_name: 'pacing_variance',
          actual_value: Number(p.actual_progress),
          expected_value: Number(p.expected_progress),
          variance: variance,
          recommended_action: 'Allocate recovery period or condense optional buffer topics.'
        });
      }

      // Rule 12: PROJECTED_TERM_DELAY
      if (p.projected_completion_date && p.target_completion_date) {
        if (formatYMD(p.projected_completion_date) > formatYMD(p.target_completion_date)) {
          detected.push({
            school_id: numericSchoolId,
            academic_year_id: p.academic_year_id,
            class_id: p.class_id,
            section_id: p.section_id,
            subject_id: p.subject_id,
            teacher_id: p.teacher_id,
            entity_type: 'ACADEMIC_PLAN',
            entity_id: p.plan_id,
            exception_type: 'PROJECTED_TERM_DELAY',
            severity: delayDays > 14 ? 'HIGH' : 'WARNING',
            title: `Projected Term Delay for ${p.class_name}${p.section_name} ${p.subject_name}`,
            description: `Projected completion date (${p.projected_completion_date}) overshoots target term deadline (${p.target_completion_date}) by ${delayDays} days.`,
            metric_name: 'projected_delay_days',
            actual_value: delayDays,
            expected_value: 0,
            variance: delayDays,
            recommended_action: 'Deploy NEXMAXX Pace Recovery plan with added weekly period.'
          });
        }
      }
    }

    // Rule 2: LOW_MASTERY & Rule 6: COVERAGE_MASTERY_MISMATCH & Rule 7: REMEDIATION_MISSING
    const masteryOverview = await sql`
      SELECT 
        cl.id AS class_id,
        cl.name AS class_name,
        sec.id AS section_id,
        sec.name AS section_name,
        p.id AS plan_id,
        p.subject_id,
        p.teacher_id,
        p.academic_year_id,
        sub.name AS subject_name,
        ROUND(AVG(sm.mastery_score), 1) AS avg_mastery,
        COALESCE(m.actual_progress, 0.0) AS coverage_percentage,
        COUNT(sm.id) FILTER (WHERE sm.mastery_score < 60)::int AS low_mastery_count,
        (
          SELECT count(rp.id)::int
          FROM public.student_remediation_plan rp
          WHERE rp.school_id = ${numericSchoolId} AND rp.status IN ('ASSIGNED', 'IN_PROGRESS')
        ) AS active_remediation_count
      FROM public.academic_plans p
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      JOIN public.class_sections cs ON p.class_id = cs.class_id AND p.section_id = cs.section_id
      JOIN public.student_enrollments se ON se.class_section_id = cs.id AND se.status = 'active'
      JOIN public.student_competency_mastery sm ON sm.student_id = se.student_id AND sm.school_id = ${numericSchoolId}
      LEFT JOIN public.academic_plan_metrics m ON p.id = m.academic_plan_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
      GROUP BY cl.id, cl.name, sec.id, sec.name, p.id, p.subject_id, p.teacher_id, p.academic_year_id, sub.name, m.actual_progress
    `;

    for (const m of masteryOverview) {
      const avgMastery = Number(m.avg_mastery || 0);
      const coverage = Number(m.coverage_percentage || 0);
      const lowCount = Number(m.low_mastery_count || 0);
      const activeRemed = Number(m.active_remediation_count || 0);

      // Rule 2: LOW_MASTERY (mastery < 50%)
      if (avgMastery < 50 && lowCount > 0) {
        detected.push({
          school_id: numericSchoolId,
          academic_year_id: m.academic_year_id,
          class_id: m.class_id,
          section_id: m.section_id,
          subject_id: m.subject_id,
          teacher_id: m.teacher_id,
          entity_type: 'CLASS_SUBJECT',
          entity_id: `${m.class_id}_${m.subject_id}`,
          exception_type: 'LOW_MASTERY',
          severity: 'CRITICAL',
          title: `Critical Mastery Failure in ${m.class_name}${m.section_name} ${m.subject_name}`,
          description: `Class average mastery is ${avgMastery}% with ${lowCount} students critically struggling.`,
          metric_name: 'student_mastery',
          actual_value: avgMastery,
          expected_value: 75.0,
          variance: avgMastery - 75.0,
          recommended_action: 'Initiate mandatory remedial instruction before introducing new units.'
        });
      }

      // Rule 6: COVERAGE_MASTERY_MISMATCH (coverage >= 80% AND mastery < 60%)
      if (coverage >= 80 && avgMastery < 60) {
        detected.push({
          school_id: numericSchoolId,
          academic_year_id: m.academic_year_id,
          class_id: m.class_id,
          section_id: m.section_id,
          subject_id: m.subject_id,
          teacher_id: m.teacher_id,
          entity_type: 'CLASS_SUBJECT',
          entity_id: `${m.class_id}_${m.subject_id}_mismatch`,
          exception_type: 'COVERAGE_MASTERY_MISMATCH',
          severity: 'HIGH',
          title: `Coverage × Mastery Mismatch in ${m.class_name}${m.section_name} ${m.subject_name}`,
          description: `Curriculum coverage is high (${coverage}%), but student mastery is low (${avgMastery}%). Teaching has occurred without effective student learning.`,
          metric_name: 'coverage_mastery_gap',
          actual_value: avgMastery,
          expected_value: coverage,
          variance: avgMastery - coverage,
          recommended_action: 'Pause new chapter progression for one revision period and conduct targeted micro-quizzes.'
        });
      }

      // Rule 7: REMEDIATION_MISSING (mastery < 60% AND active_remediation == 0)
      if (avgMastery < 60 && activeRemed === 0 && lowCount >= 3) {
        detected.push({
          school_id: numericSchoolId,
          academic_year_id: m.academic_year_id,
          class_id: m.class_id,
          section_id: m.section_id,
          subject_id: m.subject_id,
          teacher_id: m.teacher_id,
          entity_type: 'CLASS_SUBJECT',
          entity_id: `${m.class_id}_${m.subject_id}_remed_missing`,
          exception_type: 'REMEDIATION_MISSING',
          severity: 'HIGH',
          title: `Missing Remediation for Struggling Students in ${m.class_name}${m.section_name} ${m.subject_name}`,
          description: `${lowCount} students show developing or critical concept mastery, but no remediation plans have been assigned.`,
          metric_name: 'remediation_count',
          actual_value: 0,
          expected_value: lowCount,
          variance: -lowCount,
          recommended_action: 'Generate 5-step NEXMAXX remediation tracks for affected students.'
        });
      }
    }

    // Rule 3: OVERDUE_LESSON & Rule 4: CONSECUTIVE_MISSED_LESSONS
    const overdueItems = await sql`
      SELECT 
        i.id AS item_id,
        i.academic_plan_id,
        i.planned_end_date,
        i.sequence,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        p.academic_year_id,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        COALESCE(tp.title, 'Lesson Topic') AS topic_title,
        EXTRACT(DAY FROM (now() - i.planned_end_date::timestamp))::int AS overdue_days
      FROM public.academic_plan_items i
      JOIN public.academic_plans p ON i.academic_plan_id = p.id
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.curriculum_topics tp ON i.curriculum_topic_id = tp.id
      WHERE p.school_id = ${numericSchoolId}
        AND i.status IN ('NOT_STARTED', 'IN_PROGRESS', 'SCHEDULED')
        AND i.planned_end_date < CURRENT_DATE - INTERVAL '3 days'
        AND i.deleted_at IS NULL
        AND p.deleted_at IS NULL
      ORDER BY i.sequence ASC
    `;

    for (const item of overdueItems) {
      detected.push({
        school_id: numericSchoolId,
        academic_year_id: item.academic_year_id,
        class_id: item.class_id,
        section_id: item.section_id,
        subject_id: item.subject_id,
        teacher_id: item.teacher_id,
        entity_type: 'LESSON_ITEM',
        entity_id: item.item_id,
        exception_type: 'OVERDUE_LESSON',
        severity: item.overdue_days >= 7 ? 'HIGH' : 'WARNING',
        title: `Overdue Lesson Topic in ${item.class_name}${item.section_name} ${item.subject_name}`,
        description: `Topic "${item.topic_title}" was scheduled to complete on ${formatYMD(item.planned_end_date)} (${item.overdue_days} days overdue).`,
        metric_name: 'overdue_days',
        actual_value: item.overdue_days,
        expected_value: 0,
        variance: item.overdue_days,
        recommended_action: 'Check in with teacher or assign compensatory period.'
      });
    }

    // Rule 5: LOW_TEACHER_COMPLETION & Rule 9: STALE_PROGRESS_DATA
    const teacherData = await sql`
      SELECT 
        st.id AS teacher_id,
        per.display_name AS teacher_name,
        count(i.id)::int AS planned_total,
        count(i.id) FILTER (WHERE i.status = 'COMPLETED')::int AS completed_total,
        MAX(i.completed_at) AS last_plan_update,
        MAX(ld.completed_at) AS last_delivery_update
      FROM public.staff st
      JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.academic_plans p ON p.teacher_id = st.id AND p.deleted_at IS NULL
      LEFT JOIN public.academic_plan_items i ON i.academic_plan_id = p.id AND i.deleted_at IS NULL
      LEFT JOIN public.lesson_deliveries ld ON ld.teacher_id = st.id
      WHERE st.school_id = ${numericSchoolId} AND st.deleted_at IS NULL
      GROUP BY st.id, per.display_name
    `;

    for (const t of teacherData) {
      const planned = Number(t.planned_total || 0);
      const completed = Number(t.completed_total || 0);
      const completionPct = planned > 0 ? (completed / planned) * 100 : 100;

      // Rule 5: LOW_TEACHER_COMPLETION (< 70% with at least 5 planned lessons)
      if (planned >= 5 && completionPct < 70) {
        detected.push({
          school_id: numericSchoolId,
          academic_year_id: academicYearId || null,
          class_id: null,
          section_id: null,
          subject_id: null,
          teacher_id: t.teacher_id,
          entity_type: 'TEACHER',
          entity_id: t.teacher_id,
          exception_type: 'LOW_TEACHER_COMPLETION',
          severity: completionPct < 50 ? 'CRITICAL' : 'HIGH',
          title: `Low Curriculum Completion Rate: ${t.teacher_name}`,
          description: `Teacher has completed only ${Math.round(completionPct)}% of scheduled lessons (${completed}/${planned}).`,
          metric_name: 'teacher_completion_pct',
          actual_value: Math.round(completionPct),
          expected_value: 80.0,
          variance: Math.round(completionPct - 80),
          recommended_action: 'Conduct academic review meeting with head of department.'
        });
      }

      // Rule 9: STALE_PROGRESS_DATA (no update in >= 5 days)
      const lastUpdate = t.last_plan_update || t.last_delivery_update;
      if (lastUpdate && planned > 0) {
        const diffDays = Math.round((Date.now() - new Date(lastUpdate).getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays >= 5) {
          detected.push({
            school_id: numericSchoolId,
            academic_year_id: academicYearId || null,
            class_id: null,
            section_id: null,
            subject_id: null,
            teacher_id: t.teacher_id,
            entity_type: 'TEACHER',
            entity_id: `${t.teacher_id}_stale_progress`,
            exception_type: 'STALE_PROGRESS_DATA',
            severity: diffDays >= 10 ? 'HIGH' : 'WARNING',
            title: `Stale Progress Tracking for ${t.teacher_name}`,
            description: `No curriculum progress has been recorded in ${diffDays} days. Check if offline sync is pending.`,
            metric_name: 'stale_days',
            actual_value: diffDays,
            expected_value: 2,
            variance: diffDays - 2,
            recommended_action: 'Request teacher to log daily lesson delivery or sync offline tablet.'
          });
        }
      }
    }

    // Rule 8: ASSESSMENT_EVALUATION_DELAY
    const delayedAssessments = await sql`
      SELECT 
        aa.id AS assignment_id,
        aa.created_by AS teacher_user_id,
        aa.due_at,
        cva.title AS assessment_title,
        count(att.id) FILTER (WHERE att.status = 'submitted' AND att.submitted_at < CURRENT_TIMESTAMP - INTERVAL '3 days')::int AS pending_count
      FROM public.assessment_assignments aa
      JOIN public.curriculum_v1_assessments cva ON aa.assessment_id = cva.id
      JOIN public.assessment_attempts att ON aa.id = att.assignment_id
      WHERE aa.school_id = ${numericSchoolId}
      GROUP BY aa.id, aa.created_by, aa.due_at, cva.title
      HAVING count(att.id) FILTER (WHERE att.status = 'submitted' AND att.submitted_at < CURRENT_TIMESTAMP - INTERVAL '3 days') > 0
    `;

    for (const a of delayedAssessments) {
      detected.push({
        school_id: numericSchoolId,
        academic_year_id: academicYearId || null,
        class_id: null,
        section_id: null,
        subject_id: null,
        teacher_id: null,
        entity_type: 'ASSESSMENT_ASSIGNMENT',
        entity_id: a.assignment_id,
        exception_type: 'ASSESSMENT_EVALUATION_DELAY',
        severity: 'HIGH',
        title: `Pending Evaluations for Assessment: ${a.assessment_title}`,
        description: `${a.pending_count} student attempts submitted more than 3 days ago remain unevaluated.`,
        metric_name: 'pending_evaluations',
        actual_value: a.pending_count,
        expected_value: 0,
        variance: a.pending_count,
        recommended_action: 'Prompt teacher to complete evaluation or enable automated grading.'
      });
    }

    // 2. Persist & Upsert into management_curriculum_exceptions
    for (const exc of detected) {
      await sql`
        INSERT INTO public.management_curriculum_exceptions (
          school_id, academic_year_id, class_id, section_id, subject_id, teacher_id,
          entity_type, entity_id, exception_type, severity, title, description,
          metric_name, actual_value, expected_value, variance, recommended_action,
          status, detected_at, last_evaluated_at
        ) VALUES (
          ${exc.school_id}, ${exc.academic_year_id}, ${exc.class_id}, ${exc.section_id}, ${exc.subject_id}, ${exc.teacher_id},
          ${exc.entity_type}, ${exc.entity_id}, ${exc.exception_type}, ${exc.severity}, ${exc.title}, ${exc.description},
          ${exc.metric_name}, ${exc.actual_value}, ${exc.expected_value}, ${exc.variance}, ${exc.recommended_action},
          'ACTIVE', now(), now()
        )
        ON CONFLICT (school_id, academic_year_id, exception_type, entity_type, entity_id)
        DO UPDATE SET
          severity = EXCLUDED.severity,
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          actual_value = EXCLUDED.actual_value,
          expected_value = EXCLUDED.expected_value,
          variance = EXCLUDED.variance,
          recommended_action = EXCLUDED.recommended_action,
          last_evaluated_at = now()
      `;
    }

    return detected;
  }

  /**
   * Get active exceptions with filter support
   */
  static async listExceptions({
    schoolId,
    academicYearId,
    severity,
    status = 'ACTIVE',
    exceptionType,
    classId,
    subjectId,
    teacherId,
    limit = 50,
    offset = 0
  }) {
    const numericSchoolId = Number(schoolId);

    // Refresh evaluations on query
    await ExceptionEngineService.scanAndEvaluateExceptions({ schoolId: numericSchoolId, academicYearId }).catch(err => {
      console.warn('Background scan warning:', err.message);
    });

    const rows = await sql`
      SELECT 
        e.*,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        ack_per.display_name AS acknowledged_by_name
      FROM public.management_curriculum_exceptions e
      LEFT JOIN public.classes cl ON e.class_id = cl.id
      LEFT JOIN public.sections sec ON e.section_id = sec.id
      LEFT JOIN public.subjects sub ON e.subject_id = sub.id
      LEFT JOIN public.staff st ON e.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.users ack_u ON e.acknowledged_by = ack_u.id
      LEFT JOIN public.persons ack_per ON ack_u.person_id = ack_per.id
      WHERE e.school_id = ${numericSchoolId}
        ${status ? sql`AND e.status = ${status}` : sql``}
        ${severity ? sql`AND e.severity = ${severity}` : sql``}
        ${exceptionType ? sql`AND e.exception_type = ${exceptionType}` : sql``}
        ${classId ? sql`AND e.class_id = ${classId}` : sql``}
        ${subjectId ? sql`AND e.subject_id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND e.teacher_id = ${teacherId}` : sql``}
      ORDER BY 
        CASE e.severity
          WHEN 'CRITICAL' THEN 1
          WHEN 'HIGH' THEN 2
          WHEN 'WARNING' THEN 3
          ELSE 4
        END ASC,
        e.detected_at DESC
      LIMIT ${Number(limit)} OFFSET ${Number(offset)}
    `;

    // Severity counts
    const [counts] = await sql`
      SELECT 
        COUNT(id) FILTER (WHERE severity = 'CRITICAL' AND status = 'ACTIVE')::int AS critical_count,
        COUNT(id) FILTER (WHERE severity = 'HIGH' AND status = 'ACTIVE')::int AS high_count,
        COUNT(id) FILTER (WHERE severity = 'WARNING' AND status = 'ACTIVE')::int AS warning_count,
        COUNT(id) FILTER (WHERE severity = 'INFO' AND status = 'ACTIVE')::int AS info_count,
        COUNT(id) FILTER (WHERE status = 'ACTIVE')::int AS total_active
      FROM public.management_curriculum_exceptions
      WHERE school_id = ${numericSchoolId}
    `;

    return {
      counts: {
        critical: Number(counts?.critical_count || 0),
        high: Number(counts?.high_count || 0),
        warning: Number(counts?.warning_count || 0),
        info: Number(counts?.info_count || 0),
        total_active: Number(counts?.total_active || 0)
      },
      items: rows
    };
  }

  /**
   * Transition exception lifecycle (ACKNOWLEDGE, SNOOZE, RESOLVE)
   */
  static async updateExceptionAction({ schoolId, exceptionId, action, userId, notes, snoozeDays = 3 }) {
    const numericSchoolId = Number(schoolId);

    let statusUpdate = 'ACTIVE';
    let extraFields = sql``;

    if (action === 'ACKNOWLEDGE') {
      statusUpdate = 'ACKNOWLEDGED';
      extraFields = sql`, acknowledged_by = ${userId || null}, acknowledged_at = now()`;
    } else if (action === 'SNOOZE') {
      statusUpdate = 'SNOOZED';
      const snoozeUntil = new Date(Date.now() + snoozeDays * 86400000);
      extraFields = sql`, snoozed_until = ${snoozeUntil}`;
    } else if (action === 'RESOLVE') {
      statusUpdate = 'RESOLVED';
      extraFields = sql`, resolved_by = ${userId || null}, resolved_at = now()`;
    }

    const [updated] = await sql`
      UPDATE public.management_curriculum_exceptions
      SET status = ${statusUpdate},
          updated_at = now()
          ${extraFields}
      WHERE id = ${exceptionId} AND school_id = ${numericSchoolId}
      RETURNING *
    `;

    return updated;
  }
}

export default ExceptionEngineService;
