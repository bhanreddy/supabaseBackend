import sql from '../../db.js';
import RemediationDecisionEngine from './remediationDecisionEngine.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Remediation Recommendation Service (REM-009, REM-010)
 * Manages persistence, deduplication, explainability snapshots, and audit logging.
 */
class RemediationRecommendationService {
  /**
   * Evaluate and persist an explainable recommendation with strict idempotency.
   */
  static async generateOrUpdateRecommendation({
    schoolId,
    studentId,
    targetCompetencyId,
    masteryInput = null,
    studentMasteryMap = null,
    actorId = null, db = sql
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Run deterministic decision engine
    const decisionResult = await RemediationDecisionEngine.evaluateCompetency({
      schoolId: numericSchoolId,
      studentId,
      targetCompetencyId,
      masteryInput,
      studentMasteryMap, db
    });

    const rootGapId = decisionResult.root_gap ? decisionResult.root_gap.competency_id : null;

    // 2. Concurrency and Idempotency Guard (Phase 10)
    // Find any existing active recommendation for this student + target competency
    const [existing] = await db`
      SELECT * FROM public.remediation_recommendations
      WHERE school_id = ${numericSchoolId}
        AND student_id = ${studentId}
        AND target_competency_id = ${targetCompetencyId}
        AND status IN ('IDENTIFIED', 'ASSIGNED', 'IN_PROGRESS', 'REASSESSMENT_REQUIRED')
      LIMIT 1
    `;

    // A recalculation must never change the work a teacher has already approved.
    if (existing && existing.status !== 'IDENTIFIED') {
      return { recommendation: existing, decision: decisionResult, action: 'KEPT_APPROVED' };
    }

    // If decision is CONTINUE_PROGRESSION (target is now mastered), auto-resolve open recommendation
    if (decisionResult.decision === REMEDIATION_RULES.decisions.CONTINUE_PROGRESSION && existing) {
      const [resolved] = await db`
        UPDATE public.remediation_recommendations
        SET status = 'RESOLVED',
            resolved_at = now(),
            decision_snapshot = ${db.json(decisionResult)},
            updated_at = now()
        WHERE id = ${existing.id} AND school_id = ${numericSchoolId} AND status = 'IDENTIFIED'
        RETURNING *
      `;

      if (!resolved) throw Object.assign(new Error('Recommendation changed. Refresh and retry.'), { statusCode: 409, code: 'STALE_RECOMMENDATION' });
      await this.logAudit({ tx: db,
        schoolId: numericSchoolId,
        recommendationId: existing.id,
        studentId,
        action: 'RECOMMENDATION_RESOLVED',
        actorId,
        actorRole: 'SYSTEM',
        oldState: existing.status,
        newState: 'RESOLVED',
        reason: 'Target competency reached mastered threshold; progression resumed.',
        metadata: { final_score: decisionResult.target_mastery_score }
      });

      return {
        recommendation: resolved,
        decision: decisionResult,
        action: 'RESOLVED_EXISTING'
      };
    }

    if (existing) {
      // Update existing active recommendation rather than creating duplicate (Section 19)
      const [updated] = await db`
        UPDATE public.remediation_recommendations
        SET root_gap_competency_id = ${rootGapId},
            mastery_score_at_creation = ${decisionResult.target_mastery_score},
            confidence_at_creation = ${decisionResult.confidence_score},
            evidence_count_at_creation = ${decisionResult.evidence_count},
            recommendation_type = ${decisionResult.decision},
            severity = ${decisionResult.severity},
            reason_codes = ${db.json(decisionResult.reason_codes)},
            decision_snapshot = ${db.json(decisionResult)},
            algorithm_version = ${decisionResult.algorithm_version},
            updated_at = now()
        WHERE id = ${existing.id} AND school_id = ${numericSchoolId} AND status = 'IDENTIFIED'
        RETURNING *
      `;

      if (!updated) throw Object.assign(new Error('Recommendation changed. Refresh and retry.'), { statusCode: 409, code: 'STALE_RECOMMENDATION' });
      await this.logAudit({ tx: db,
        schoolId: numericSchoolId,
        recommendationId: existing.id,
        studentId,
        action: 'RECOMMENDATION_UPDATED',
        actorId,
        actorRole: 'SYSTEM',
        oldState: existing.recommendation_type,
        newState: decisionResult.decision,
        reason: 'Recalculated recommendation with updated mastery inputs.',
        metadata: { decisionResult }
      });

      return {
        recommendation: updated,
        decision: decisionResult,
        action: 'UPDATED_EXISTING'
      };
    }

    if (decisionResult.decision === REMEDIATION_RULES.decisions.CONTINUE_PROGRESSION) {
      return { recommendation: null, decision: decisionResult, action: 'NO_INTERVENTION' };
    }

    // 3. Insert new recommendation
    const [inserted] = await db`
      INSERT INTO public.remediation_recommendations (
        school_id, student_id, target_competency_id, root_gap_competency_id,
        mastery_score_at_creation, confidence_at_creation, evidence_count_at_creation,
        recommendation_type, severity, reason_codes, decision_snapshot,
        algorithm_version, status, created_at, updated_at
      ) VALUES (
        ${numericSchoolId}, ${studentId}, ${targetCompetencyId}, ${rootGapId},
        ${decisionResult.target_mastery_score}, ${decisionResult.confidence_score}, ${decisionResult.evidence_count},
        ${decisionResult.decision}, ${decisionResult.severity}, ${db.json(decisionResult.reason_codes)},
        ${db.json(decisionResult)}, ${decisionResult.algorithm_version}, 'IDENTIFIED',
        now(), now()
      )
      RETURNING *
    `;

    await this.logAudit({ tx: db,
      schoolId: numericSchoolId,
      recommendationId: inserted.id,
      studentId,
      action: 'RECOMMENDATION_CREATED',
      actorId,
      actorRole: 'SYSTEM',
      oldState: null,
      newState: 'IDENTIFIED',
      reason: decisionResult.explainability,
      metadata: { decisionResult }
    });

    return {
      recommendation: inserted,
      decision: decisionResult,
      action: 'CREATED_NEW'
    };
  }

  /**
   * Get all recommendations for a student.
   */
  static async getStudentRecommendations({ schoolId, studentId, status = null }) {
    const numericSchoolId = Number(schoolId);

    return sql`
      SELECT rr.*,
             tc.name AS target_competency_name,
             tc.code AS target_competency_code,
             rc.name AS root_gap_competency_name,
             rc.code AS root_gap_competency_code
      FROM public.remediation_recommendations rr
      JOIN public.competencies tc ON tc.id = rr.target_competency_id
      LEFT JOIN public.competencies rc ON rc.id = rr.root_gap_competency_id
      WHERE rr.school_id = ${numericSchoolId}
        AND rr.student_id = ${studentId}
        ${status ? sql`AND rr.status = ${status}` : sql``}
      ORDER BY rr.created_at DESC
    `;
  }

  /**
   * Retrieve a recommendation by ID.
   */
  static async getRecommendationById({ schoolId, recommendationId }) {
    const numericSchoolId = Number(schoolId);

    const [rec] = await sql`
      SELECT rr.*,
             tc.name AS target_competency_name,
             tc.code AS target_competency_code,
             rc.name AS root_gap_competency_name,
             rc.code AS root_gap_competency_code
      FROM public.remediation_recommendations rr
      JOIN public.competencies tc ON tc.id = rr.target_competency_id
      LEFT JOIN public.competencies rc ON rc.id = rr.root_gap_competency_id
      WHERE rr.id = ${recommendationId}
        AND rr.school_id = ${numericSchoolId}
    `;

    return rec || null;
  }

  /**
   * Audit logging helper (REM-014).
   */
  static async logAudit({
    schoolId,
    recommendationId = null,
    assignmentId = null,
    studentId,
    action,
    actorId = null,
    actorRole = 'SYSTEM',
    oldState = null,
    newState = null,
    reason = null,
    metadata = {},
    tx = null
  }) {
    const db = tx || sql;
    try {
      await db`
        INSERT INTO public.remediation_audit_logs (
          school_id, recommendation_id, assignment_id, student_id,
          action, actor_id, actor_role, old_state, new_state,
          reason, metadata, created_at
        ) VALUES (
          ${Number(schoolId)}, ${recommendationId}, ${assignmentId}, ${studentId},
          ${action}, ${actorId}, ${actorRole}, ${oldState}, ${newState},
          ${reason}, ${db.json(metadata)}, now()
        )
      `;
    } catch (err) {
      console.error('[AUDIT LOG ERROR] Failed to log remediation audit event:', err.message);
    }
  }
}

export default RemediationRecommendationService;
