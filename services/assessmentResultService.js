import sql from '../db.js';
import MasteryEvidenceService from './masteryEvidenceService.js';
import CurriculumAnalyticsEventService from './analytics/curriculumAnalyticsEventService.js';

/**
 * Assessment Result Service (ASM-008)
 * Computes canonical assessment results from evaluated question responses.
 * Downstream reports, dashboards, and mastery pipelines read from this single source of truth.
 */
class AssessmentResultService {
  /**
   * Authoritative calculation and persistence of canonical assessment result.
   */
  static async generateResult({ schoolId, attemptId, publishedBy = null, tx = sql }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch attempt
    const [attempt] = await tx`
      SELECT a.*, asgn.assessment_id
      FROM public.assessment_attempts a
      JOIN public.assessment_assignments asgn ON asgn.id = a.assignment_id
      WHERE a.id = ${attemptId}
        AND a.school_id = ${numericSchoolId}
    `;

    if (!attempt) {
      throw new Error(`Attempt ${attemptId} not found for result generation`);
    }

    // 2. Fetch all evaluated responses with snapshots
    const responses = await tx`
      SELECT r.*,
             s.marks AS snapshot_marks,
             s.competency_weights,
             s.outcome_weights,
             s.question_snapshot->>'difficulty' AS difficulty
      FROM public.student_question_responses r
      JOIN public.assessment_question_snapshots s ON s.id = r.snapshot_question_id
      WHERE r.attempt_id = ${attemptId}
        AND r.school_id = ${numericSchoolId}
    `;

    if (responses.length === 0) {
      throw new Error(`Cannot generate result: Attempt ${attemptId} has zero responses`);
    }

    let totalScore = 0;
    let maximumScore = 0;
    let correctCount = 0;
    let incorrectCount = 0;
    let partialCount = 0;
    let skippedCount = 0;

    const competencyMap = {}; // comp_id -> { total_marks, max_marks, count }
    const difficultyMap = { easy: { score: 0, max: 0 }, medium: { score: 0, max: 0 }, hard: { score: 0, max: 0 } };

    for (const r of responses) {
      const maxMarks = Number(r.snapshot_marks || r.max_marks || 1.0);
      const marksAwarded = r.marks_awarded !== null ? Number(r.marks_awarded) : 0;

      maximumScore += maxMarks;
      totalScore += marksAwarded;

      if (r.student_answer === null || r.student_answer === undefined || r.student_answer === '') {
        skippedCount++;
      } else if (r.is_correct === true) {
        correctCount++;
      } else if (marksAwarded > 0 && marksAwarded < maxMarks) {
        partialCount++;
      } else {
        incorrectCount++;
      }

      // Difficulty breakdown
      const diff = (r.difficulty || 'medium').toLowerCase();
      if (difficultyMap[diff]) {
        difficultyMap[diff].score += marksAwarded;
        difficultyMap[diff].max += maxMarks;
      }

      // Competency breakdown
      const compWeights = r.competency_weights || [];
      for (const cw of compWeights) {
        const cId = cw.competency_id;
        const w = Number(cw.weight || 1.0);
        if (!competencyMap[cId]) {
          competencyMap[cId] = { total_marks: 0, max_marks: 0, count: 0 };
        }
        competencyMap[cId].total_marks += marksAwarded * w;
        competencyMap[cId].max_marks += maxMarks * w;
        competencyMap[cId].count++;
      }
    }

    const percentage = maximumScore > 0
      ? Number(((totalScore / maximumScore) * 100).toFixed(2))
      : 0.00;

    // Convert competency map to percentages
    const competencyBreakdown = {};
    for (const [cId, data] of Object.entries(competencyMap)) {
      competencyBreakdown[cId] = {
        total_marks: Number(data.total_marks.toFixed(2)),
        max_marks: Number(data.max_marks.toFixed(2)),
        percentage: data.max_marks > 0 ? Number(((data.total_marks / data.max_marks) * 100).toFixed(1)) : 0,
        question_count: data.count
      };
    }

    // 3. Upsert canonical assessment_results
    const [result] = await tx`
      INSERT INTO public.assessment_results (
        school_id, attempt_id, student_id, assessment_id,
        total_score, maximum_score, percentage, correct_count,
        incorrect_count, partial_count, skipped_count,
        competency_breakdown, difficulty_breakdown, status,
        published_at, published_by, calculated_at
      ) VALUES (
        ${numericSchoolId}, ${attemptId}, ${attempt.student_id}, ${attempt.assessment_id},
        ${totalScore}, ${maximumScore}, ${percentage}, ${correctCount},
        ${incorrectCount}, ${partialCount}, ${skippedCount},
        ${tx.json(competencyBreakdown)}, ${tx.json(difficultyMap)}, 'PUBLISHED',
        now(), ${publishedBy || null}, now()
      )
      ON CONFLICT (attempt_id) DO UPDATE SET
        total_score = EXCLUDED.total_score,
        maximum_score = EXCLUDED.maximum_score,
        percentage = EXCLUDED.percentage,
        correct_count = EXCLUDED.correct_count,
        incorrect_count = EXCLUDED.incorrect_count,
        partial_count = EXCLUDED.partial_count,
        skipped_count = EXCLUDED.skipped_count,
        competency_breakdown = EXCLUDED.competency_breakdown,
        difficulty_breakdown = EXCLUDED.difficulty_breakdown,
        status = 'PUBLISHED',
        calculated_at = now(),
        updated_at = now()
      RETURNING *
    `;

    // 4. Update assessment_attempts status to evaluated
    await tx`
      UPDATE public.assessment_attempts
      SET status = 'evaluated',
          score = ${totalScore},
          max_score = ${maximumScore},
          percentage = ${percentage},
          evaluated_at = now(),
          evaluated_by = ${publishedBy || null},
          updated_at = now()
      WHERE id = ${attemptId}
    `;

    // 5. Generate immutable mastery evidence rows
    await MasteryEvidenceService.generateEvidenceForResult({
      schoolId: numericSchoolId,
      attemptId,
      result,
      tx
    });

    // 6. Instrument server-authoritative event: curriculum.assessment_attempted
    try {
      await CurriculumAnalyticsEventService.trackAssessmentAttempted({
        schoolId: numericSchoolId,
        assessmentId: attempt.assessment_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        attemptNumber: attempt.attempt_number || 1,
        assessmentType: attempt.assessment_type || 'formative',
        score: totalScore,
        maxScore: maximumScore,
        percentage,
        status: 'evaluated',
        submittedAt: (attempt.submitted_at ? new Date(attempt.submitted_at) : new Date()).toISOString(),
        actorId: publishedBy || attempt.student_id,
        actorRole: publishedBy ? 'teacher' : 'student',
        correlationId: attempt.id,
        tx,
        useOutbox: false
      });
    } catch (eventErr) {
      console.error('[ANALYTICS NOTICE] Failed to record assessment_attempted event:', eventErr.message);
    }

    return result;
  }

  /**
   * Fetch canonical result by attempt ID.
   */
  static async getResultByAttemptId({ schoolId, attemptId,studentId=null }) {
    const numericSchoolId = Number(schoolId);

    const [result] = await sql`
      SELECT r.*,
             a.title AS assessment_title,
             a.type AS assessment_type
      FROM public.assessment_results r
      JOIN public.curriculum_v1_assessments a ON a.id = r.assessment_id
      WHERE r.attempt_id = ${attemptId}
        AND r.school_id = ${numericSchoolId}
        AND (${studentId}::uuid IS NULL OR r.student_id=${studentId})
    `;

    return result || null;
  }
}

export default AssessmentResultService;
