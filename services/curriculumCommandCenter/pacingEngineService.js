import sql from '../../db.js';
import { formatYMD } from '../workingDayResolver.js';

/**
 * Pacing Engine Service
 *
 * Evaluates curriculum delivery velocity vs required velocity,
 * incorporates teaching capacity (working days, calendar holidays, timetable frequency),
 * and projects completion dates and delays.
 */
export class PacingEngineService {
  /**
   * Deterministic status thresholds
   */
  static THRESHOLDS = {
    ON_TRACK_MIN_VARIANCE: 0,
    WATCH_MIN_VARIANCE: -7,
    DELAYED_MIN_VARIANCE: -15
  };

  /**
   * Resolve pacing status deterministically
   */
  static resolveStatus(variance, actualProgress, expectedProgress) {
    if (actualProgress >= expectedProgress || variance >= PacingEngineService.THRESHOLDS.ON_TRACK_MIN_VARIANCE) {
      return 'ON_TRACK';
    }
    if (variance >= PacingEngineService.THRESHOLDS.WATCH_MIN_VARIANCE) {
      return 'WATCH';
    }
    if (variance >= PacingEngineService.THRESHOLDS.DELAYED_MIN_VARIANCE) {
      return 'DELAYED';
    }
    return 'CRITICAL';
  }

  /**
   * Calculate school/scope-wide pacing metrics
   */
  static async calculatePacing({
    schoolId,
    academicYearId,
    termId,
    classId,
    sectionId,
    subjectId,
    teacherId
  }) {
    const numericSchoolId = Number(schoolId);
    const todayStr = formatYMD(new Date());

    // 1. Fetch holidays from calendar_events to measure remaining instructional days
    const holidays = await sql`
      SELECT start_date, end_date FROM public.calendar_events
      WHERE school_id = ${numericSchoolId}
        AND event_type IN ('HOLIDAY', 'NON_INSTRUCTIONAL', 'VACATION', 'EXAM')
        AND end_date >= CURRENT_DATE
    `;

    // 2. Fetch academic plans and metrics
    const plans = await sql`
      SELECT 
        p.id AS plan_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        p.planned_start_date,
        p.planned_end_date,
        p.target_completion_date,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        COALESCE(m.total_topics, 0) AS total_topics,
        COALESCE(m.completed_topics, 0) AS completed_topics,
        COALESCE(m.total_estimated_periods, 0) AS total_estimated_periods,
        COALESCE(m.consumed_periods, 0) AS consumed_periods,
        COALESCE(m.actual_progress, 0.0) AS actual_progress,
        COALESCE(m.expected_progress, 0.0) AS expected_progress,
        COALESCE(m.variance, 0.0) AS variance,
        COALESCE(m.current_velocity, 0.0) AS current_velocity,
        COALESCE(m.required_velocity, 0.0) AS required_velocity,
        m.projected_completion_date,
        COALESCE(m.projected_delay_days, 0) AS projected_delay_days,
        COALESCE(m.projected_delay_periods, 0) AS projected_delay_periods
      FROM public.academic_plans p
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.staff st ON p.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.academic_plan_metrics m ON p.id = m.academic_plan_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
        ${classId ? sql`AND p.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND p.section_id = ${sectionId}` : sql``}
        ${subjectId ? sql`AND p.subject_id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND p.teacher_id = ${teacherId}` : sql``}
    `;

    if (plans.length === 0) {
      return {
        has_data: false,
        health_score: 100,
        average_variance: 0.0,
        classes_behind: 0,
        distribution: { on_track: 0, watch: 0, delayed: 0, critical: 0 },
        plans: []
      };
    }

    let sumVariance = 0;
    let sumActual = 0;
    let sumExpected = 0;
    let onTrackCount = 0;
    let watchCount = 0;
    let delayedCount = 0;
    let criticalCount = 0;

    const evaluatedPlans = plans.map(p => {
      const variance = Number(p.variance || 0);
      const actual = Number(p.actual_progress || 0);
      const expected = Number(p.expected_progress || 0);

      sumVariance += variance;
      sumActual += actual;
      sumExpected += expected;

      const status = PacingEngineService.resolveStatus(variance, actual, expected);

      if (status === 'ON_TRACK') onTrackCount++;
      else if (status === 'WATCH') watchCount++;
      else if (status === 'DELAYED') delayedCount++;
      else criticalCount++;

      // Compute teaching capacity remaining
      const targetDate = p.target_completion_date ? new Date(p.target_completion_date) : new Date(Date.now() + 60 * 86400000);
      const today = new Date(todayStr);
      const rawRemainingDays = Math.max(0, Math.round((targetDate - today) / (1000 * 60 * 60 * 24)));
      
      // Subtract holiday days in window
      let holidayDays = 0;
      for (const h of holidays) {
        const hStart = new Date(h.start_date);
        const hEnd = new Date(h.end_date);
        if (hStart <= targetDate && hEnd >= today) {
          const overlapStart = Math.max(today.getTime(), hStart.getTime());
          const overlapEnd = Math.min(targetDate.getTime(), hEnd.getTime());
          holidayDays += Math.max(0, Math.round((overlapEnd - overlapStart) / (1000 * 60 * 60 * 24)));
        }
      }

      const instructionalDaysRemaining = Math.max(0, rawRemainingDays - holidayDays);

      return {
        plan_id: p.plan_id,
        class_id: p.class_id,
        class_name: p.class_name,
        section_id: p.section_id,
        section_name: p.section_name,
        subject_id: p.subject_id,
        subject_name: p.subject_name,
        teacher_id: p.teacher_id,
        teacher_name: p.teacher_name || 'Unassigned',
        actual_progress: actual,
        expected_progress: expected,
        pacing_variance: variance,
        status: status,
        total_topics: Number(p.total_topics),
        completed_topics: Number(p.completed_topics),
        remaining_topics: Math.max(0, Number(p.total_topics) - Number(p.completed_topics)),
        consumed_periods: Number(p.consumed_periods),
        total_periods: Number(p.total_estimated_periods),
        remaining_periods: Math.max(0, Number(p.total_estimated_periods) - Number(p.consumed_periods)),
        current_velocity: Number(p.current_velocity),
        required_velocity: Number(p.required_velocity),
        required_completion_date: p.target_completion_date || p.planned_end_date,
        projected_completion_date: p.projected_completion_date || p.target_completion_date,
        estimated_days_behind: Number(p.projected_delay_days || 0),
        estimated_periods_behind: Number(p.projected_delay_periods || 0),
        instructional_days_remaining: instructionalDaysRemaining
      };
    });

    const avgVariance = Math.round((sumVariance / plans.length) * 10) / 10;
    const avgActual = Math.round((sumActual / plans.length) * 10) / 10;
    const avgExpected = Math.round((sumExpected / plans.length) * 10) / 10;

    // Overall Pacing Health Score (0–100)
    // Decrements proportionally for delayed and critical classes
    const totalCount = plans.length;
    const penalty = (delayedCount * 15 + criticalCount * 30 + watchCount * 5) / totalCount;
    const healthScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));

    return {
      has_data: true,
      health_score: healthScore,
      average_variance: avgVariance,
      average_actual: avgActual,
      average_expected: avgExpected,
      classes_behind: delayedCount + criticalCount,
      distribution: {
        on_track: onTrackCount,
        watch: watchCount,
        delayed: delayedCount,
        critical: criticalCount,
        total: totalCount
      },
      plans: evaluatedPlans
    };
  }
}

export default PacingEngineService;
