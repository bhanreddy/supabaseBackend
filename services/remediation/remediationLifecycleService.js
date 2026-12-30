import { isDeepStrictEqual } from 'node:util';
import sql from '../../db.js';
import RemediationDecisionEngine from './remediationDecisionEngine.js';
import RemediationRecommendationService from './remediationRecommendationService.js';
import RemediationContentService from './remediationContentService.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Remediation Lifecycle Service (REM-011, REM-012)
 * Manages the state machine transitions:
 * IDENTIFIED -> ASSIGNED -> IN_PROGRESS -> COMPLETED -> REASSESSMENT_REQUIRED -> RESOLVED
 * Strictly enforces: NO MASTERY IMPROVEMENT SIMPLY BECAUSE REMEDIATION WAS COMPLETED.
 */
class RemediationLifecycleService {
  /**
   * Teacher approves an identified recommendation and creates an assignment.
   */
  static async approveRecommendation({
    schoolId,
    recommendationId,
    teacherId,
    notes = null, db = sql
  }) {
    const numericSchoolId = Number(schoolId);
    return db.begin(async (tx) => {
      const [rec] = await tx`
        SELECT * FROM public.remediation_recommendations
        WHERE id = ${recommendationId} AND school_id = ${numericSchoolId} FOR UPDATE
      `;

      if (!rec) {
        const err = new Error('Recommendation not found');
        err.code = 'RECOMMENDATION_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      if (rec.status !== 'IDENTIFIED') {
        const err = new Error(`Cannot approve recommendation with status: ${rec.status}`);
        err.code = 'INVALID_STATE_TRANSITION';
        err.statusCode = 400;
        throw err;
      }

      const fresh = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: numericSchoolId, studentId: rec.student_id, targetCompetencyId: rec.target_competency_id, db: tx
      });
      const snapshot = rec.decision_snapshot || {};
      if (rec.algorithm_version !== fresh.algorithm_version || rec.recommendation_type !== fresh.decision ||
          (rec.mastery_score_at_creation == null ? null : Number(rec.mastery_score_at_creation)) !== fresh.target_mastery_score ||
          Number(rec.confidence_at_creation) !== fresh.confidence_score ||
          Number(rec.evidence_count_at_creation) !== fresh.evidence_count ||
          rec.root_gap_competency_id !== (fresh.root_gap?.competency_id ?? null) ||
          !isDeepStrictEqual(snapshot, fresh) ||
          fresh.decision === 'CONTINUE_PROGRESSION') {
        throw Object.assign(new Error('Evidence changed or is unsupported. Re-evaluate before approval.'),
          { statusCode: 409, code: 'STALE_RECOMMENDATION' });
      }
      const targetCompId = fresh.root_gap?.competency_id || fresh.diagnostic_competency_id || rec.target_competency_id;
      const activitySequence = await RemediationContentService.buildActivitySequence({
        schoolId: numericSchoolId, competencyId: targetCompId, recommendationType: fresh.decision, db: tx
      });

      // 1. Update recommendation to ASSIGNED
      const [updatedRec] = await tx`
        UPDATE public.remediation_recommendations
        SET status = 'ASSIGNED',
            approved_by = ${teacherId || null},
            approved_at = now(),
            teacher_notes = ${notes || null},
            updated_at = now()
        WHERE id = ${rec.id}
        RETURNING *
      `;

      // 2. Create assignment
      const [assignment] = await tx`
        INSERT INTO public.remediation_assignments (
          school_id, recommendation_id, student_id, competency_id,
          assigned_by, assignment_source, assigned_at, status,
          activity_sequence, created_at, updated_at
        ) VALUES (
          ${numericSchoolId}, ${rec.id}, ${rec.student_id}, ${targetCompId},
          ${teacherId || null}, 'TEACHER', now(), 'ASSIGNED',
          ${tx.json(activitySequence)}, now(), now()
        )
        RETURNING *
      `;

      // 3. Log audit event
      await RemediationRecommendationService.logAudit({
        schoolId: numericSchoolId,
        recommendationId: rec.id,
        assignmentId: assignment.id,
        studentId: rec.student_id,
        action: 'RECOMMENDATION_APPROVED',
        actorId: teacherId,
        actorRole: 'TEACHER',
        oldState: 'IDENTIFIED',
        newState: 'ASSIGNED',
        reason: notes || 'Teacher approved intervention plan',
        metadata: { assignment_id: assignment.id },
        tx
      });

      return {
        recommendation: updatedRec,
        assignment
      };
    });
  }

  /**
   * Student starts the assigned remediation.
   */
  static async startRemediation({ schoolId, assignmentId, studentId = null }) {
    const numericSchoolId = Number(schoolId);

    const [assignment] = await sql`
      SELECT * FROM public.remediation_assignments
      WHERE id = ${assignmentId} AND school_id = ${numericSchoolId}
    `;

    if (!assignment) {
      const err = new Error('Remediation assignment not found');
      err.code = 'ASSIGNMENT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (studentId && assignment.student_id !== studentId) {
      const err = new Error('Unauthorized student access to assignment');
      err.code = 'UNAUTHORIZED_ACCESS';
      err.statusCode = 403;
      throw err;
    }

    if (assignment.status !== 'ASSIGNED') {
      return assignment; // Idempotent return if already started
    }

    return sql.begin(async (tx) => {
      const [startedAssignment] = await tx`
        UPDATE public.remediation_assignments
        SET status = 'IN_PROGRESS',
            started_at = COALESCE(started_at, now()),
            updated_at = now()
        WHERE id = ${assignmentId}
        RETURNING *
      `;

      await tx`
        UPDATE public.remediation_recommendations
        SET status = 'IN_PROGRESS',
            updated_at = now()
        WHERE id = ${assignment.recommendation_id}
      `;

      await RemediationRecommendationService.logAudit({
        schoolId: numericSchoolId,
        recommendationId: assignment.recommendation_id,
        assignmentId,
        studentId: assignment.student_id,
        action: 'REMEDIATION_STARTED',
        actorId: studentId,
        actorRole: 'STUDENT',
        oldState: 'ASSIGNED',
        newState: 'IN_PROGRESS',
        reason: 'Student started learning activities.',
        tx
      });

      return startedAssignment;
    });
  }

  /**
   * Student completes all learning activities in remediation.
   * NON-NEGOTIABLE RULE: Completion does NOT increase mastery score!
   * Transitions to REASSESSMENT_REQUIRED.
   */
  static async completeRemediation({ schoolId, assignmentId, studentId = null }) {
    const numericSchoolId = Number(schoolId);

    const [assignment] = await sql`
      SELECT * FROM public.remediation_assignments
      WHERE id = ${assignmentId} AND school_id = ${numericSchoolId}
    `;

    if (!assignment) {
      const err = new Error('Remediation assignment not found');
      err.code = 'ASSIGNMENT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (studentId && assignment.student_id !== studentId) {
      const err = new Error('Unauthorized student access to assignment');
      err.code = 'UNAUTHORIZED_ACCESS';
      err.statusCode = 403;
      throw err;
    }

    if (assignment.status === 'COMPLETED' || assignment.status === 'REASSESSMENT_REQUIRED') {
      return assignment;
    }

    return sql.begin(async (tx) => {
      // Mark assignment as REASSESSMENT_REQUIRED (completion requires mastery check)
      const [completedAssignment] = await tx`
        UPDATE public.remediation_assignments
        SET status = 'REASSESSMENT_REQUIRED',
            completed_at = now(),
            updated_at = now()
        WHERE id = ${assignmentId}
        RETURNING *
      `;

      // Mark parent recommendation as REASSESSMENT_REQUIRED
      await tx`
        UPDATE public.remediation_recommendations
        SET status = 'REASSESSMENT_REQUIRED',
            updated_at = now()
        WHERE id = ${assignment.recommendation_id}
      `;

      // Log audit
      await RemediationRecommendationService.logAudit({
        schoolId: numericSchoolId,
        recommendationId: assignment.recommendation_id,
        assignmentId,
        studentId: assignment.student_id,
        action: 'REMEDIATION_ACTIVITIES_COMPLETED',
        actorId: studentId,
        actorRole: 'STUDENT',
        oldState: 'IN_PROGRESS',
        newState: 'REASSESSMENT_REQUIRED',
        reason: 'Activities finished. Reassessment mastery check is now required to verify gap resolution.',
        tx
      });

      return completedAssignment;
    });
  }

  /**
   * Resolve remediation only when verified reassessment evidence proves mastery.
   * 
   * @param {Object} params
   * @param {number} params.schoolId
   * @param {string} params.assignmentId
   * @param {string} params.attemptId
   * @param {number} params.newMasteryScore
   */
  static async resolveFromReassessment({
    schoolId,
    assignmentId,
    attemptId = null,
    newMasteryScore
  }) {
    const numericSchoolId = Number(schoolId);
    const score = Number(newMasteryScore);

    const [assignment] = await sql`
      SELECT * FROM public.remediation_assignments
      WHERE id = ${assignmentId} AND school_id = ${numericSchoolId}
    `;

    if (!assignment) {
      const err = new Error('Assignment not found');
      err.code = 'ASSIGNMENT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const passingThreshold = REMEDIATION_RULES.reassessment.passingScore; // 60.00
    const passed = score >= passingThreshold;

    return sql.begin(async (tx) => {
      if (passed) {
        // Gap successfully resolved!
        const [resolvedAssignment] = await tx`
          UPDATE public.remediation_assignments
          SET status = 'RESOLVED',
              reassessment_attempt_id = ${attemptId || null},
              updated_at = now()
          WHERE id = ${assignmentId}
          RETURNING *
        `;

        await tx`
          UPDATE public.remediation_recommendations
          SET status = 'RESOLVED',
              resolved_at = now(),
              updated_at = now()
        WHERE id = ${assignment.recommendation_id}
        `;

        await RemediationRecommendationService.logAudit({
          schoolId: numericSchoolId,
          recommendationId: assignment.recommendation_id,
          assignmentId,
          studentId: assignment.student_id,
          action: 'REMEDIATION_RESOLVED',
          actorRole: 'ASSESSMENT_ENGINE',
          oldState: 'REASSESSMENT_REQUIRED',
          newState: 'RESOLVED',
          reason: `Reassessment evidence verified: new mastery score is ${score}% (>= ${passingThreshold}% required). Gap successfully resolved.`,
          metadata: { newMasteryScore: score, attemptId },
          tx
        });

        return {
          status: 'RESOLVED',
          passed: true,
          new_mastery_score: score,
          assignment: resolvedAssignment
        };

      } else {
        // Did not meet passing threshold; remediation continues
        const [activeAssignment] = await tx`
          UPDATE public.remediation_assignments
          SET status = 'IN_PROGRESS',
              reassessment_attempt_id = ${attemptId || null},
              updated_at = now()
          WHERE id = ${assignmentId}
          RETURNING *
        `;

        await tx`
          UPDATE public.remediation_recommendations
          SET status = 'IN_PROGRESS',
              updated_at = now()
          WHERE id = ${assignment.recommendation_id}
        `;

        await RemediationRecommendationService.logAudit({
          schoolId: numericSchoolId,
          recommendationId: assignment.recommendation_id,
          assignmentId,
          studentId: assignment.student_id,
          action: 'REASSESSMENT_UNSUCCESSFUL',
          actorRole: 'ASSESSMENT_ENGINE',
          oldState: 'REASSESSMENT_REQUIRED',
          newState: 'IN_PROGRESS',
          reason: `Reassessment score ${score}% remains below proficiency (${passingThreshold}% required). Further remediation required.`,
          metadata: { newMasteryScore: score, attemptId },
          tx
        });

        return {
          status: 'IN_PROGRESS',
          passed: false,
          new_mastery_score: score,
          assignment: activeAssignment
        };
      }
    });
  }

  /**
   * Cancel an open recommendation.
   */
  static async cancelRecommendation({ schoolId, recommendationId, actorId = null, reason = 'Cancelled by administrator' }) {
    const numericSchoolId = Number(schoolId);

    const [rec] = await sql`
      SELECT * FROM public.remediation_recommendations
      WHERE id = ${recommendationId} AND school_id = ${numericSchoolId}
    `;

    if (!rec) {
      const err = new Error('Recommendation not found');
      err.code = 'RECOMMENDATION_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const [cancelled] = await sql`
      UPDATE public.remediation_recommendations
      SET status = 'CANCELLED',
          updated_at = now()
      WHERE id = ${recommendationId}
      RETURNING *
    `;

    await RemediationRecommendationService.logAudit({
      schoolId: numericSchoolId,
      recommendationId,
      studentId: rec.student_id,
      action: 'RECOMMENDATION_CANCELLED',
      actorId,
      actorRole: 'TEACHER',
      oldState: rec.status,
      newState: 'CANCELLED',
      reason
    });

    return cancelled;
  }
}

export default RemediationLifecycleService;
