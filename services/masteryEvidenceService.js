import sql from '../db.js';
import MasteryAggregationEngine from './masteryAggregationEngine.js';

/**
 * Mastery Evidence Service (ASM-009)
 * Generates immutable, append-only mastery evidence rows from evaluated question responses.
 * Manages explicit superseding, reversals, and triggers authoritative mastery recalculation.
 */
class MasteryEvidenceService {
  /**
   * Generates mastery evidence rows from evaluated responses in an attempt.
   */
  static async generateEvidenceForResult({ schoolId, attemptId, result, tx = sql }) {
    const numericSchoolId = Number(schoolId);
    const studentId = result.student_id;
    const assessmentId = result.assessment_id;
    const algorithmVersion = 'v1.0';

    // 1. Fetch evaluated responses with their current evaluation and snapshot mappings
    const evaluatedResponses = await tx`
      SELECT r.id AS response_id,
             r.question_id,
             r.marks_awarded,
             r.max_marks,
             r.is_correct,
             re.id AS evaluation_id,
             re.evaluation_version,
             s.competency_weights,
             s.outcome_weights,
             s.question_snapshot->>'difficulty' AS difficulty,
             a.type AS assessment_type
      FROM public.student_question_responses r
      JOIN public.response_evaluations re ON re.response_id = r.id AND re.is_current = true
      JOIN public.assessment_question_snapshots s ON s.id = r.snapshot_question_id
      JOIN public.curriculum_v1_assessments a ON a.id = ${assessmentId}
      WHERE r.attempt_id = ${attemptId}
        AND r.school_id = ${numericSchoolId}
    `;

    const affectedCompetencyIds = new Set();

    for (const item of evaluatedResponses) {
      const maxMarks = Number(item.max_marks || 1.0);
      const marksAwarded = Number(item.marks_awarded || 0.0);
      const scoreRatio = maxMarks > 0
        ? Math.min(1.0, Math.max(0.0, Number((marksAwarded / maxMarks).toFixed(4))))
        : 0.0000;

      const difficulty = (item.difficulty || 'medium').toLowerCase();
      const assessmentType = item.assessment_type || 'formative';

      // Supersede any older evidence for this response
      await tx`
        UPDATE public.mastery_evidence
        SET status = 'SUPERSEDED'
        WHERE response_id = ${item.response_id}
          AND evaluation_id != ${item.evaluation_id}
          AND status = 'ACTIVE'
      `;

      // Insert an evidence record for each mapped competency
      const compWeights = item.competency_weights || [];
      for (const cw of compWeights) {
        const competencyId = cw.competency_id;
        const weight = Number(cw.weight || 1.000);
        if (!competencyId) continue;

        affectedCompetencyIds.add(competencyId);

        await tx`
          INSERT INTO public.mastery_evidence (
            school_id, student_id, assessment_id, attempt_id, response_id,
            evaluation_id, question_id, competency_id, score_ratio,
            marks_awarded, max_marks, difficulty, assessment_type,
            evidence_weight, evidence_source, status, algorithm_version,
            recorded_at
          ) VALUES (
            ${numericSchoolId}, ${studentId}, ${assessmentId}, ${attemptId}, ${item.response_id},
            ${item.evaluation_id}, ${item.question_id}, ${competencyId}, ${scoreRatio},
            ${marksAwarded}, ${maxMarks}, ${difficulty}, ${assessmentType},
            ${weight}, 'FORMAL_ASSESSMENT', 'ACTIVE', ${algorithmVersion},
            now()
          )
          ON CONFLICT (response_id, evaluation_id, competency_id, algorithm_version)
          DO NOTHING
        `;
      }
    }

    // 2. Authoritative recalculation of student competency mastery profiles
    if (affectedCompetencyIds.size > 0) {
      await MasteryAggregationEngine.recalculateStudentMastery({
        schoolId: numericSchoolId,
        studentId,
        competencyIds: Array.from(affectedCompetencyIds),
        algorithmVersion,
        tx
      });
    }

    return {
      affected_competencies: Array.from(affectedCompetencyIds),
      evidence_generated: true
    };
  }

  /**
   * Explicit reversal of evidence (e.g., student attempt invalidated by admin).
   */
  static async reverseAttemptEvidence({ schoolId, attemptId, reason = 'Attempt invalidated', tx = sql }) {
    const numericSchoolId = Number(schoolId);

    const [attempt] = await tx`
      SELECT student_id FROM public.assessment_attempts
      WHERE id = ${attemptId} AND school_id = ${numericSchoolId}
    `;

    if (!attempt) return;

    // Fetch affected competencies before reversal
    const affected = await tx`
      SELECT DISTINCT competency_id FROM public.mastery_evidence
      WHERE attempt_id = ${attemptId} AND school_id = ${numericSchoolId} AND status = 'ACTIVE'
    `;

    await tx`
      UPDATE public.mastery_evidence
      SET status = 'REVERSED',
          reversal_reason = ${reason}
      WHERE attempt_id = ${attemptId}
        AND school_id = ${numericSchoolId}
    `;

    if (affected.length > 0) {
      const compIds = affected.map(a => a.competency_id);
      await MasteryAggregationEngine.recalculateStudentMastery({
        schoolId: numericSchoolId,
        studentId: attempt.student_id,
        competencyIds: compIds,
        tx
      });
    }
  }
}

export default MasteryEvidenceService;
