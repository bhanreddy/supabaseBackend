import sql from '../../db.js';

/**
 * NEXMAXX Academic Pilot Service
 *
 * Implements intelligent, explainable academic operations and intervention candidates.
 *
 * Safety Invariant:
 * The Academic Pilot Engine NEVER automatically modifies timetables, teacher assignments,
 * academic plans, or substitutions without explicit Management Review & Approval.
 *
 * Lifecycle:
 * DETECT -> EVALUATE -> RECOMMEND (PROPOSED) -> MANAGEMENT REVIEWS & APPROVES -> EXECUTE -> AUDIT
 */
export class AcademicPilotService {
  /**
   * Scan active exceptions and generate structured intervention candidates
   */
  static async generateRecommendations({ schoolId, academicYearId }) {
    const numericSchoolId = Number(schoolId);

    // Fetch active exceptions requiring intervention
    const exceptions = await sql`
      SELECT 
        e.*,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name
      FROM public.management_curriculum_exceptions e
      LEFT JOIN public.classes cl ON e.class_id = cl.id
      LEFT JOIN public.sections sec ON e.section_id = sec.id
      LEFT JOIN public.subjects sub ON e.subject_id = sub.id
      LEFT JOIN public.staff st ON e.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      WHERE e.school_id = ${numericSchoolId}
        AND e.status IN ('ACTIVE', 'ACKNOWLEDGED')
      ORDER BY 
        CASE e.severity
          WHEN 'CRITICAL' THEN 1
          WHEN 'HIGH' THEN 2
          ELSE 3
        END ASC
      LIMIT 20
    `;

    const candidates = [];

    for (const exc of exceptions) {
      let recType = 'PACE_RECOVERY';
      let title = '';
      let summary = '';
      let proposedActions = [];

      if (exc.exception_type === 'CRITICAL_PACING_DELAY' || exc.exception_type === 'PROJECTED_TERM_DELAY') {
        recType = 'PACE_RECOVERY';
        const delayPeriods = Math.max(2, Math.round(Math.abs(Number(exc.variance || 10)) / 4));
        title = `Pacing Recovery for ${exc.class_name || 'Class'}${exc.section_name || ''} ${exc.subject_name || ''}`;
        summary = `Class is lagging by approximately ${delayPeriods} instructional periods. Allocate one compensatory zero-period on Friday and condense 2 non-core activities.`;
        proposedActions = [
          {
            type: 'ADD_RECOVERY_PERIOD',
            description: `Assign 1 additional ${exc.subject_name || 'Subject'} recovery period on the timetable.`,
            requires_approval: true
          },
          {
            type: 'ADJUST_BUFFER_TOPICS',
            description: 'Mark optional enrichment topics as self-paced to protect core syllabus deadline.',
            requires_approval: true
          }
        ];
      } else if (exc.exception_type === 'COVERAGE_MASTERY_MISMATCH' || exc.exception_type === 'LOW_MASTERY') {
        recType = 'REVISION_PAUSE';
        title = `Pedagogical Pause & Targeted Revision in ${exc.class_name || 'Class'}${exc.section_name || ''} ${exc.subject_name || ''}`;
        summary = `Curriculum coverage has outpaced student understanding (Mastery: ${exc.actual_value}%). Pause introducing new chapters for 2 instructional days to execute structured remediation.`;
        proposedActions = [
          {
            type: 'PAUSE_SYLLABUS_PROGRESSION',
            description: 'Freeze new chapter progression for 2 days on teacher planner.',
            requires_approval: true
          },
          {
            type: 'TRIGGER_REMEDIATION_TRACK',
            description: 'Deploy 5-step NEXMAXX mastery mini-modules to low-mastery students.',
            requires_approval: true
          },
          {
            type: 'FORMATIVE_REASSESSMENT',
            description: 'Schedule a 15-minute concept checkpoint after revision.',
            requires_approval: true
          }
        ];
      } else if (exc.exception_type === 'REMEDIATION_MISSING') {
        recType = 'REMEDIATION_INTERVENTION';
        title = `Deploy Student Remediation Plans for ${exc.class_name || 'Class'}${exc.section_name || ''} ${exc.subject_name || ''}`;
        summary = `Several students exhibit critical concept gaps without an active remediation plan. Auto-generate tailored practice sessions for affected students.`;
        proposedActions = [
          {
            type: 'GENERATE_REMEDIATION_PLANS',
            description: 'Create student remediation records with guided practice questions.',
            requires_approval: true
          }
        ];
      } else if (exc.exception_type === 'OVERDUE_LESSON' || exc.exception_type === 'LOW_TEACHER_COMPLETION') {
        recType = 'TIMETABLE_SUPPORT';
        title = `Curriculum Execution Assistance: ${exc.teacher_name || 'Teacher'}`;
        summary = `Teacher has multiple overdue lessons. Schedule an academic coordinator check-in and assign a co-teacher or lab assistant for next week.`;
        proposedActions = [
          {
            type: 'COORDINATOR_CHECK_IN',
            description: 'Schedule a 15-minute briefing between Head of Academics and teacher.',
            requires_approval: false
          }
        ];
      } else if (exc.exception_type === 'ASSESSMENT_EVALUATION_DELAY') {
        recType = 'ASSESSMENT_CATCHUP';
        title = `Accelerate Assessment Evaluation`;
        summary = `Multiple student submissions are awaiting grading. Enable automated OMR evaluation assistance or delegate grading support.`;
        proposedActions = [
          {
            type: 'ENABLE_AI_ASSIST_EVALUATION',
            description: 'Provide automated evaluation suggestions for objective questions.',
            requires_approval: true
          }
        ];
      }

      if (title) {
        // Upsert candidate into recommendations table
        const [rec] = await sql`
          INSERT INTO public.nexmaxx_academic_pilot_recommendations (
            school_id, academic_year_id, exception_id, class_id, section_id, subject_id, teacher_id,
            recommendation_type, severity, title, summary, reason, proposed_actions,
            affected_entities, requires_approval, status, created_at, updated_at
          ) VALUES (
            ${numericSchoolId}, ${exc.academic_year_id}, ${exc.id}, ${exc.class_id}, ${exc.section_id}, ${exc.subject_id}, ${exc.teacher_id},
            ${recType}, ${exc.severity === 'CRITICAL' ? 'HIGH' : 'MEDIUM'}, ${title}, ${summary},
            ${sql.json({
              metric_name: exc.metric_name,
              actual_value: exc.actual_value,
              expected_value: exc.expected_value,
              variance: exc.variance,
              exception_title: exc.title
            })},
            ${sql.json(proposedActions)},
            ${sql.json([{
              class_name: exc.class_name,
              section_name: exc.section_name,
              subject_name: exc.subject_name,
              teacher_name: exc.teacher_name
            }])},
            true, 'PROPOSED', now(), now()
          )
          RETURNING *
        `;
        candidates.push(rec);
      }
    }

    return candidates;
  }

  /**
   * List recommendations for management review
   */
  static async listRecommendations({ schoolId, status = 'PROPOSED', limit = 20 }) {
    const numericSchoolId = Number(schoolId);

    // Refresh candidate recommendations
    await AcademicPilotService.generateRecommendations({ schoolId: numericSchoolId }).catch(err => {
      console.warn('Recommendation generation warning:', err.message);
    });

    const rows = await sql`
      SELECT 
        r.*,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        rev_per.display_name AS reviewed_by_name
      FROM public.nexmaxx_academic_pilot_recommendations r
      LEFT JOIN public.classes cl ON r.class_id = cl.id
      LEFT JOIN public.sections sec ON r.section_id = sec.id
      LEFT JOIN public.subjects sub ON r.subject_id = sub.id
      LEFT JOIN public.staff st ON r.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.users rev_u ON r.reviewed_by = rev_u.id
      LEFT JOIN public.persons rev_per ON rev_u.person_id = rev_per.id
      WHERE r.school_id = ${numericSchoolId}
        ${status ? sql`AND r.status = ${status}` : sql``}
      ORDER BY 
        CASE r.severity
          WHEN 'CRITICAL' THEN 1
          WHEN 'HIGH' THEN 2
          WHEN 'MEDIUM' THEN 3
          ELSE 4
        END ASC,
        r.created_at DESC
      LIMIT ${Number(limit)}
    `;

    return rows;
  }

  /**
   * Review recommendation action (APPROVE, REJECT, MODIFY)
   */
  static async reviewRecommendation({
    schoolId,
    recommendationId,
    action, // 'APPROVE' | 'REJECT' | 'MODIFY' | 'SNOOZE'
    userId,
    reviewNotes,
    modifiedActions
  }) {
    const numericSchoolId = Number(schoolId);

    const [existing] = await sql`
      SELECT * FROM public.nexmaxx_academic_pilot_recommendations
      WHERE id = ${recommendationId} AND school_id = ${numericSchoolId}
    `;

    if (!existing) {
      throw new Error('Recommendation not found');
    }

    let nextStatus = 'PROPOSED';
    if (action === 'APPROVE') nextStatus = 'APPROVED';
    else if (action === 'REJECT') nextStatus = 'REJECTED';
    else if (action === 'SNOOZE') nextStatus = 'SNOOZED';
    else if (action === 'EXECUTE') nextStatus = 'EXECUTED';

    const auditEntry = {
      action,
      reviewed_by: userId || null,
      reviewed_at: new Date().toISOString(),
      notes: reviewNotes || null,
      previous_status: existing.status,
      new_status: nextStatus
    };

    const currentAuditTrail = Array.isArray(existing.audit_trail) ? existing.audit_trail : [];
    currentAuditTrail.push(auditEntry);

    const [updated] = await sql`
      UPDATE public.nexmaxx_academic_pilot_recommendations
      SET status = ${nextStatus},
          reviewed_by = ${userId || null},
          reviewed_at = now(),
          review_notes = ${reviewNotes || existing.review_notes},
          proposed_actions = ${modifiedActions ? sql.json(modifiedActions) : existing.proposed_actions},
          audit_trail = ${sql.json(currentAuditTrail)},
          updated_at = now()
      WHERE id = ${recommendationId} AND school_id = ${numericSchoolId}
      RETURNING *
    `;

    return updated;
  }
}

export default AcademicPilotService;
