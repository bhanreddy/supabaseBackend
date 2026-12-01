import sql from '../../db.js';

/**
 * Curriculum Analytics Query Service (Read Models & Dashboards)
 * 
 * High-speed, tenant-isolated read APIs querying normalized projection
 * tables and event indices without full table scans on raw JSON.
 */
export class CurriculumAnalyticsQueryService {
  /**
   * Executive Overview KPI Card
   */
  static async getOverview({ schoolId, academicYearId = null, startDate = null, endDate = null }) {
    const numericSchoolId = Number(schoolId);

    const [engagementStats] = await sql`
      SELECT 
        COALESCE(SUM(total_opens), 0)::int AS total_lesson_opens,
        COALESCE(SUM(unique_students), 0)::int AS total_student_sessions,
        COALESCE(SUM(unique_teachers), 0)::int AS total_teacher_sessions
      FROM public.curriculum_lesson_engagement_daily
      WHERE school_id = ${numericSchoolId}
        ${startDate ? sql`AND date >= ${startDate}` : sql``}
        ${endDate ? sql`AND date <= ${endDate}` : sql``}
    `;

    const [resourceStats] = await sql`
      SELECT 
        COALESCE(SUM(total_views), 0)::int AS total_resource_views,
        COALESCE(SUM(total_completions), 0)::int AS total_resource_completions,
        COALESCE(SUM(total_duration_seconds), 0)::bigint AS total_consumption_seconds
      FROM public.curriculum_resource_usage_daily
      WHERE school_id = ${numericSchoolId}
        ${startDate ? sql`AND date >= ${startDate}` : sql``}
        ${endDate ? sql`AND date <= ${endDate}` : sql``}
    `;

    const [assessmentStats] = await sql`
      SELECT 
        COUNT(*)::int AS total_assessed_students,
        COALESCE(SUM(attempt_count), 0)::int AS total_attempts_recorded,
        COALESCE(AVG(percentage), 0)::numeric(5,2) AS average_score_percentage
      FROM public.curriculum_student_assessment_summary
      WHERE school_id = ${numericSchoolId}
    `;

    const [pacingStats] = await sql`
      SELECT 
        COUNT(*)::int AS total_evaluated_plans,
        COUNT(*) FILTER (WHERE is_delayed = true)::int AS delayed_plans_count,
        COALESCE(AVG(variance), 0)::numeric(5,2) AS average_variance
      FROM public.curriculum_plan_pacing_status
      WHERE school_id = ${numericSchoolId}
    `;

    const [masteryEventStats] = await sql`
      SELECT COUNT(*)::int AS mastery_transitions_count
      FROM public.curriculum_events
      WHERE school_id = ${numericSchoolId}
        AND event_name = 'curriculum.mastery_changed'
        ${startDate ? sql`AND occurred_at >= ${startDate}` : sql``}
        ${endDate ? sql`AND occurred_at <= ${endDate}` : sql``}
    `;

    return {
      school_id: numericSchoolId,
      timeframe: { start_date: startDate, end_date: endDate },
      lesson_engagement: engagementStats,
      resource_consumption: {
        ...resourceStats,
        total_consumption_minutes: Math.round(Number(resourceStats.total_consumption_seconds || 0) / 60)
      },
      assessment_performance: assessmentStats,
      plan_pacing: pacingStats,
      mastery_intelligence: masteryEventStats
    };
  }

  /**
   * Pacing & Delays List
   */
  static async getDelays({ schoolId, academicYearId = null, limit = 50 }) {
    const numericSchoolId = Number(schoolId);

    const delayedPlans = await sql`
      SELECT 
        p.*,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name
      FROM public.curriculum_plan_pacing_status p
      JOIN public.classes cl ON cl.id = p.class_id
      JOIN public.sections sec ON sec.id = p.section_id
      JOIN public.subjects sub ON sub.id = p.subject_id
      LEFT JOIN public.staff st ON st.id = p.teacher_id
      LEFT JOIN public.persons per ON per.id = st.person_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.is_delayed = true
      ORDER BY p.projected_delay_days DESC, p.variance ASC
      LIMIT ${limit}
    `;

    return {
      school_id: numericSchoolId,
      total_delayed: delayedPlans.length,
      delayed_plans: delayedPlans
    };
  }

  /**
   * Resource Usage Aggregates
   */
  static async getResources({ schoolId, startDate = null, endDate = null, resourceType = null, limit = 50 }) {
    const numericSchoolId = Number(schoolId);

    const resources = await sql`
      SELECT 
        resource_id,
        resource_type,
        SUM(total_views)::int AS views,
        SUM(total_completions)::int AS completions,
        SUM(total_duration_seconds)::bigint AS duration_seconds,
        COUNT(DISTINCT date)::int AS active_days
      FROM public.curriculum_resource_usage_daily
      WHERE school_id = ${numericSchoolId}
        ${resourceType ? sql`AND resource_type = ${resourceType.toLowerCase()}` : sql``}
        ${startDate ? sql`AND date >= ${startDate}` : sql``}
        ${endDate ? sql`AND date <= ${endDate}` : sql``}
      GROUP BY resource_id, resource_type
      ORDER BY views DESC, duration_seconds DESC
      LIMIT ${limit}
    `;

    return {
      school_id: numericSchoolId,
      resources
    };
  }

  /**
   * Reconstructed Student Learning Journey
   */
  static async getStudentJourney({ schoolId, studentId, limit = 50 }) {
    const numericSchoolId = Number(schoolId);

    const events = await sql`
      SELECT 
        event_id,
        event_name,
        event_version,
        entity_type,
        entity_id,
        payload,
        occurred_at
      FROM public.curriculum_events
      WHERE school_id = ${numericSchoolId}
        AND (
          actor_id::text = ${String(studentId)}
          OR (payload->>'student_id') = ${String(studentId)}
        )
      ORDER BY occurred_at ASC, id ASC
      LIMIT ${limit}
    `;

    const [summary] = await sql`
      SELECT 
        COUNT(*) FILTER (WHERE event_name = 'curriculum.lesson_opened')::int AS lessons_opened,
        COUNT(*) FILTER (WHERE event_name = 'curriculum.resource_used')::int AS resources_consumed,
        COUNT(*) FILTER (WHERE event_name = 'curriculum.assessment_attempted')::int AS assessments_attempted,
        COUNT(*) FILTER (WHERE event_name = 'curriculum.mastery_changed')::int AS mastery_progressions
      FROM public.curriculum_events
      WHERE school_id = ${numericSchoolId}
        AND (actor_id::text = ${String(studentId)} OR (payload->>'student_id') = ${String(studentId)})
    `;

    return {
      school_id: numericSchoolId,
      student_id: studentId,
      summary: summary || {
        lessons_opened: 0,
        resources_consumed: 0,
        assessments_attempted: 0,
        mastery_progressions: 0
      },
      journey_timeline: events
    };
  }

  /**
   * Data Quality Reconciliation Monitor
   */
  static async getReconciliationReport({ schoolId }) {
    const numericSchoolId = Number(schoolId);

    // 1. Assessment Submissions vs Events Reconciliation
    const [asmStats] = await sql`
      SELECT 
        (SELECT COUNT(*)::int FROM public.assessment_attempts WHERE school_id = ${numericSchoolId} AND status IN ('submitted', 'evaluating', 'evaluated', 'graded')) AS authoritative_submissions,
        (SELECT COUNT(*)::int FROM public.curriculum_events WHERE school_id = ${numericSchoolId} AND event_name = 'curriculum.assessment_attempted') AS tracked_assessment_events
    `;

    // 2. Delayed Plans vs Events Reconciliation
    const [pacingStats] = await sql`
      SELECT 
        (SELECT COUNT(*)::int FROM public.academic_risk_events WHERE school_id = ${numericSchoolId} AND risk_type = 'SYLLABUS_DELAY' AND status = 'ACTIVE') AS active_delay_risks,
        (SELECT COUNT(*)::int FROM public.curriculum_plan_pacing_status WHERE school_id = ${numericSchoolId} AND is_delayed = true) AS projection_delayed_plans,
        (SELECT COUNT(*)::int FROM public.curriculum_events WHERE school_id = ${numericSchoolId} AND event_name = 'curriculum.plan_delayed') AS tracked_delay_events
    `;

    // 3. Outbox Backlog Status
    const [outboxStats] = await sql`
      SELECT 
        COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_outbox_count,
        COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_outbox_count,
        COUNT(*) FILTER (WHERE status = 'PROCESSED')::int AS processed_outbox_count
      FROM public.curriculum_event_outbox
      WHERE school_id = ${numericSchoolId}
    `;

    const asmDiscrepancy = Math.abs(asmStats.authoritative_submissions - asmStats.tracked_assessment_events);

    return {
      school_id: numericSchoolId,
      healthy: asmDiscrepancy === 0 && outboxStats.failed_outbox_count === 0,
      assessments: {
        authoritative_submissions: asmStats.authoritative_submissions,
        tracked_events: asmStats.tracked_assessment_events,
        discrepancy: asmDiscrepancy
      },
      plan_delays: {
        active_delay_risks: pacingStats.active_delay_risks,
        projection_delayed_plans: pacingStats.projection_delayed_plans,
        tracked_events: pacingStats.tracked_delay_events
      },
      outbox_backlog: outboxStats,
      audited_at: new Date().toISOString()
    };
  }
}

export default CurriculumAnalyticsQueryService;
