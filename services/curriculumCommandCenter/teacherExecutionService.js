import sql from '../../db.js';
import { formatYMD } from '../workingDayResolver.js';

/**
 * Teacher Execution Service
 *
 * Measures operational curriculum completion signals only (not employee ranking).
 * Evaluates lesson delivery pace, on-time completion, objective coverage, assessment execution,
 * evaluation completion, progress log freshness, and remediation activity.
 */
export class TeacherExecutionService {
  /**
   * Configurable weights for Teacher Completion Score
   */
  static SCORE_WEIGHTS = {
    LESSON_COMPLETION: 0.30,
    ON_TIME_COMPLETION: 0.20,
    OBJECTIVE_COMPLETION: 0.15,
    ASSESSMENT_EXECUTION: 0.10,
    EVALUATION_COMPLETION: 0.10,
    PROGRESS_UPDATES: 0.05,
    REMEDIATION_COMPLETION: 0.10
  };

  /**
   * Calculate teacher execution metrics across a school or scope
   */
  static async calculateExecution({
    schoolId,
    academicYearId,
    classId,
    sectionId,
    subjectId,
    teacherId
  }) {
    const numericSchoolId = Number(schoolId);
    const todayStr = formatYMD(new Date());

    // 1. Fetch teachers with staff and person profile
    const teachers = await sql`
      SELECT 
        st.id AS teacher_id,
        st.staff_code AS employee_id,
        per.display_name AS teacher_name,
        au.email AS teacher_email,
        u.id AS user_id
      FROM public.staff st
      JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.users u ON u.person_id = per.id
      LEFT JOIN auth.users au ON au.id = u.id
      WHERE st.school_id = ${numericSchoolId}
        AND st.deleted_at IS NULL
        ${teacherId ? sql`AND st.id = ${teacherId}` : sql``}
      ORDER BY per.display_name ASC
    `;

    // 2. Fetch academic plans and items assigned to teachers
    const planItems = await sql`
      SELECT 
        p.teacher_id,
        p.id AS plan_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        i.id AS item_id,
        i.status AS item_status,
        i.planned_start_date,
        i.planned_end_date,
        i.completed_at,
        COALESCE(tp.weight, 1.0) AS topic_weight
      FROM public.academic_plans p
      JOIN public.academic_plan_items i ON p.id = i.academic_plan_id AND i.deleted_at IS NULL
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.curriculum_topics tp ON i.curriculum_topic_id = tp.id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
        ${classId ? sql`AND p.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND p.section_id = ${sectionId}` : sql``}
        ${subjectId ? sql`AND p.subject_id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND p.teacher_id = ${teacherId}` : sql``}
    `;

    // 3. Fetch lesson deliveries logged by teachers
    const deliveries = await sql`
      SELECT 
        ld.id AS delivery_id,
        ld.teacher_id,
        ld.status,
        ld.coverage_percentage,
        ld.outcomes_covered,
        ld.planned_date,
        ld.completed_at,
        ld.created_at
      FROM public.lesson_deliveries ld
      WHERE ld.school_id = ${numericSchoolId}
        ${teacherId ? sql`AND ld.teacher_id = ${teacherId}` : sql``}
    `;

    // 4. Fetch assessment and evaluation records
    const assessments = await sql`
      SELECT 
        aa.id AS assignment_id,
        aa.created_by AS teacher_user_id,
        aa.due_at,
        count(att.id)::int AS total_attempts,
        count(att.id) FILTER (WHERE att.status = 'graded')::int AS graded_attempts,
        count(att.id) FILTER (WHERE att.status = 'submitted' AND att.submitted_at < CURRENT_TIMESTAMP - INTERVAL '3 days')::int AS pending_evaluations
      FROM public.assessment_assignments aa
      LEFT JOIN public.assessment_attempts att ON aa.id = att.assignment_id
      WHERE aa.school_id = ${numericSchoolId}
      GROUP BY aa.id, aa.created_by, aa.due_at
    `;

    // 5. Fetch student remediation plans assigned
    const remediationPlans = await sql`
      SELECT 
        rp.id,
        p.teacher_id,
        rp.status
      FROM public.student_remediation_plan rp
      LEFT JOIN public.student_enrollments se ON se.student_id = rp.student_id AND se.school_id = ${numericSchoolId} AND se.deleted_at IS NULL
      LEFT JOIN public.class_sections cs ON se.class_section_id = cs.id
      LEFT JOIN public.academic_plans p ON p.class_id = cs.class_id AND p.section_id = cs.section_id AND p.deleted_at IS NULL
      WHERE rp.school_id = ${numericSchoolId}
    `;

    // 6. Fetch student competency mastery by teacher's classes
    const classMastery = await sql`
      SELECT 
        p.teacher_id,
        ROUND(AVG(m.mastery_score), 1) AS avg_mastery,
        COUNT(m.id) FILTER (WHERE m.mastery_score < 50)::int AS critical_gaps
      FROM public.academic_plans p
      JOIN public.class_sections cs ON p.class_id = cs.class_id AND p.section_id = cs.section_id
      JOIN public.student_enrollments se ON se.class_section_id = cs.id AND se.status = 'active'
      JOIN public.student_competency_mastery m ON se.student_id = m.student_id AND m.school_id = ${numericSchoolId}
      WHERE p.school_id = ${numericSchoolId}
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
      GROUP BY p.teacher_id
    `;

    const masteryByTeacher = new Map();
    classMastery.forEach(r => {
      masteryByTeacher.set(r.teacher_id, {
        avg_mastery: r.avg_mastery !== null ? Number(r.avg_mastery) : null,
        critical_gaps: Number(r.critical_gaps || 0)
      });
    });

    // 7. Aggregate operational performance per teacher
    const teacherMetrics = [];
    let schoolTotalOverdue = 0;
    let schoolTotalPendingEval = 0;
    let schoolCompletionScores = [];

    for (const t of teachers) {
      const items = planItems.filter(i => i.teacher_id === t.teacher_id);
      const delivs = deliveries.filter(d => d.teacher_id === t.teacher_id || d.teacher_id === t.user_id);
      const assess = assessments.filter(a => a.teacher_user_id === t.user_id);
      const remeds = remediationPlans.filter(r => r.teacher_id === t.teacher_id);
      const masteryInfo = masteryByTeacher.get(t.teacher_id) || { avg_mastery: null, critical_gaps: 0 };

      // Lesson completion counts
      const plannedLessons = items.length;
      let completedLessons = 0;
      let onTimeLessons = 0;
      let overdueLessons = 0;

      for (const item of items) {
        if (item.item_status === 'COMPLETED') {
          completedLessons++;
          if (item.completed_at && item.planned_end_date) {
            if (formatYMD(item.completed_at) <= formatYMD(item.planned_end_date)) {
              onTimeLessons++;
            }
          } else {
            onTimeLessons++;
          }
        } else if (item.planned_end_date && formatYMD(item.planned_end_date) < todayStr) {
          overdueLessons++;
        }
      }

      schoolTotalOverdue += overdueLessons;

      // Completion & On-Time Rates
      const completionRate = plannedLessons > 0 ? (completedLessons / plannedLessons) * 100 : (delivs.length > 0 ? 100 : 80);
      const onTimeRate = completedLessons > 0 ? (onTimeLessons / completedLessons) * 100 : (overdueLessons === 0 ? 100 : 50);

      // Objective coverage rate
      let objectivesCoveredCount = 0;
      for (const d of delivs) {
        if (Array.isArray(d.outcomes_covered)) {
          objectivesCoveredCount += d.outcomes_covered.length;
        }
      }
      const objectiveRate = Math.min(100, (completionRate * 0.9) + (objectivesCoveredCount > 0 ? 10 : 0));

      // Assessment Execution Rate
      const totalAssessments = assess.length;
      const conductedAssessments = assess.filter(a => a.total_attempts > 0).length;
      const assessmentRate = totalAssessments > 0 ? (conductedAssessments / totalAssessments) * 100 : 85;

      // Evaluation completion & pending evaluations
      let pendingEvals = 0;
      let totalGradable = 0;
      let totalGraded = 0;
      for (const a of assess) {
        pendingEvals += Number(a.pending_evaluations || 0);
        totalGradable += Number(a.total_attempts || 0);
        totalGraded += Number(a.graded_attempts || 0);
      }
      schoolTotalPendingEval += pendingEvals;
      const evaluationRate = totalGradable > 0 ? (totalGraded / totalGradable) * 100 : 90;

      // Progress Updates Freshness (Days since last completed delivery or plan item)
      let daysSinceLastUpdate = 0;
      const allDates = [
        ...items.filter(i => i.completed_at).map(i => new Date(i.completed_at).getTime()),
        ...delivs.map(d => new Date(d.created_at || d.completed_at || d.planned_date).getTime())
      ];
      if (allDates.length > 0) {
        const latestTime = Math.max(...allDates);
        daysSinceLastUpdate = Math.max(0, Math.round((Date.now() - latestTime) / (1000 * 60 * 60 * 24)));
      }
      const progressFreshnessRate = daysSinceLastUpdate <= 2 ? 100 : (daysSinceLastUpdate <= 5 ? 75 : 40);

      // Remediation Completion
      const totalRemed = remeds.length;
      const completedRemed = remeds.filter(r => r.status === 'COMPLETED').length;
      const remediationRate = totalRemed > 0 ? (completedRemed / totalRemed) * 100 : 85;

      // Weighted Explainable Score (0–100)
      const W = TeacherExecutionService.SCORE_WEIGHTS;
      const rawScore = (
        completionRate * W.LESSON_COMPLETION +
        onTimeRate * W.ON_TIME_COMPLETION +
        objectiveRate * W.OBJECTIVE_COMPLETION +
        assessmentRate * W.ASSESSMENT_EXECUTION +
        evaluationRate * W.EVALUATION_COMPLETION +
        progressFreshnessRate * W.PROGRESS_UPDATES +
        remediationRate * W.REMEDIATION_COMPLETION
      );

      const executionScore = Math.round(rawScore * 10) / 10;
      schoolCompletionScores.push(executionScore);

      teacherMetrics.push({
        teacher_id: t.teacher_id,
        teacher_name: t.teacher_name,
        employee_id: t.employee_id,
        email: t.teacher_email,
        planned_lessons: plannedLessons,
        completed_lessons: completedLessons,
        completion_percentage: Math.round(completionRate * 10) / 10,
        on_time_percentage: Math.round(onTimeRate * 10) / 10,
        overdue_lessons: overdueLessons,
        pending_evaluations: pendingEvals,
        objectives_covered: objectivesCoveredCount,
        student_mastery: masteryInfo.avg_mastery,
        critical_mastery_gaps: masteryInfo.critical_gaps,
        days_since_last_update: daysSinceLastUpdate,
        execution_score: executionScore,
        score_breakdown: {
          lesson_completion: Math.round(completionRate * W.LESSON_COMPLETION * 10) / 10,
          on_time: Math.round(onTimeRate * W.ON_TIME_COMPLETION * 10) / 10,
          objective_coverage: Math.round(objectiveRate * W.OBJECTIVE_COMPLETION * 10) / 10,
          assessment: Math.round(assessmentRate * W.ASSESSMENT_EXECUTION * 10) / 10,
          evaluation: Math.round(evaluationRate * W.EVALUATION_COMPLETION * 10) / 10,
          freshness: Math.round(progressFreshnessRate * W.PROGRESS_UPDATES * 10) / 10,
          remediation: Math.round(remediationRate * W.REMEDIATION_COMPLETION * 10) / 10
        },
        status: executionScore >= 80 ? 'HEALTHY' : (executionScore >= 70 ? 'WATCH' : 'ATTENTION_REQUIRED')
      });
    }

    const avgCompletion = schoolCompletionScores.length > 0
      ? Math.round((schoolCompletionScores.reduce((a, b) => a + b, 0) / schoolCompletionScores.length) * 10) / 10
      : 85.0;

    return {
      has_data: teachers.length > 0,
      overall_completion_score: avgCompletion,
      total_teachers: teachers.length,
      overdue_lessons_count: schoolTotalOverdue,
      pending_evaluations_count: schoolTotalPendingEval,
      teachers: teacherMetrics,
      formula_explanation: 'Teacher Completion Score = 30% lesson completion + 20% on-time execution + 15% learning objective coverage + 10% assessment execution + 10% evaluation completion + 5% progress update freshness + 10% remediation completion.'
    };
  }
}

export default TeacherExecutionService;
