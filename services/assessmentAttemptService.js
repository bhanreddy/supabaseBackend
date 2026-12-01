import sql from '../db.js';
import AssessmentSnapshotService from './assessmentSnapshotService.js';
import AssessmentEvaluationEngine from './assessmentEvaluationEngine.js';
import {assertStudentAssessmentAccess} from './questionBank/runtimeService.js';

/**
 * Assessment Attempt Service (ASM-006)
 * Manages attempt creation, granular question response saving,
 * and attempt submission with strict state-machine enforcement.
 */
class AssessmentAttemptService {
  /**
   * Start or resume a student attempt.
   */
  static async startAttempt({ schoolId, assignmentId, studentId }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch assignment and verify availability
    const [assignment] = await sql`
      SELECT a.*, ca.status AS assessment_status, ca.id AS assessment_id
      FROM public.assessment_assignments a
      JOIN public.curriculum_v1_assessments ca ON ca.id = a.assessment_id
      WHERE a.id = ${assignmentId}
        AND a.school_id = ${numericSchoolId}
    `;

    if (!assignment) {
      const err = new Error('Assessment assignment not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    await assertStudentAssessmentAccess(sql,{schoolId:numericSchoolId,assessmentId:assignment.assessment_id,studentId,assignmentId});

    if (assignment.assessment_status !== 'published') {
      const err = new Error('Cannot attempt an assessment that is not yet published');
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 400;
      throw err;
    }

    const now = new Date();
    if (assignment.available_from && new Date(assignment.available_from) > now) {
      const err = new Error('Assessment assignment window has not opened yet');
      err.code = 'ASSIGNMENT_NOT_OPEN';
      err.statusCode = 400;
      throw err;
    }

    if (assignment.due_at && new Date(assignment.due_at) < now) {
      const err = new Error('Assessment assignment window has closed');
      err.code = 'ASSIGNMENT_CLOSED';
      err.statusCode = 400;
      throw err;
    }

    // 2. Check for existing active attempt
    const [existingAttempt] = await sql`
      SELECT * FROM public.assessment_attempts
      WHERE assignment_id = ${assignmentId}
        AND student_id = ${studentId}
        AND school_id = ${numericSchoolId}
      ORDER BY attempt_number DESC
      LIMIT 1
    `;

    if (existingAttempt) {
      if (existingAttempt.status === 'in_progress') {
        const questions = await AssessmentSnapshotService.getAssessmentSnapshots({
          schoolId: numericSchoolId,
          assessmentId: assignment.assessment_id,
          studentView: true,studentId
        });
        return {
          attempt_id: existingAttempt.id,
          status: existingAttempt.status,
          resumed: true,
          answers: Array.isArray(existingAttempt.answers)
            ? existingAttempt.answers.filter(item => questions.some(q => q.snapshot_id === item.snapshot_question_id))
                .map(item => ({ snapshot_question_id: item.snapshot_question_id, answer: item.answer }))
            : [],
          questions
        };
      } else {
        // Attempt already submitted/graded
        return {
          attempt_id: existingAttempt.id,
          status: existingAttempt.status,
          resumed: false,
          message: 'Attempt has already been submitted'
        };
      }
    }

    // 3. Create fresh attempt
    const [newAttempt] = await sql`
      INSERT INTO public.assessment_attempts (
        school_id, assignment_id, student_id, status, attempt_number,
        answers, started_at
      ) VALUES (
        ${numericSchoolId}, ${assignmentId}, ${studentId}, 'in_progress', 1,
        '[]'::jsonb, now()
      )
      RETURNING *
    `;

    // 4. Fetch student-safe snapshots
    const questions = await AssessmentSnapshotService.getAssessmentSnapshots({
      schoolId: numericSchoolId,
      assessmentId: assignment.assessment_id,
      studentView: true,studentId
    });

    return {
      attempt_id: newAttempt.id,
      status: newAttempt.status,
      resumed: false,
      questions
    };
  }

  /**
   * Save individual question responses (autosave during attempt).
   */
  static async saveQuestionResponses({ schoolId, attemptId, studentId, responses = [], tx:existingTx=null }) {
    const numericSchoolId = Number(schoolId);

    if (!Array.isArray(responses) || responses.length === 0) {
      return { saved_count: 0 };
    }

    if(responses.length>200)throw Object.assign(new Error('Save at most 200 question responses'),{statusCode:422,code:'RESPONSE_LIMIT'});
    const save=async (tx) => {
      // 1. Verify attempt is valid and in_progress
      const [attempt] = await tx`
        SELECT id, status, student_id,assignment_id FROM public.assessment_attempts
        WHERE id = ${attemptId}
          AND school_id = ${numericSchoolId}
        FOR UPDATE
      `;

      if (!attempt) {
        const err = new Error('Attempt not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      if (studentId && attempt.student_id !== studentId) {
        const err = new Error('Unauthorized attempt access');
        err.code = 'UNAUTHORIZED_ACCESS';
        err.statusCode = 403;
        throw err;
      }

      if (attempt.status !== 'in_progress') {
        const err = new Error(`Cannot save responses for attempt with status: ${attempt.status}`);
        err.code = 'INVALID_STATE_TRANSITION';
        err.statusCode = 400;
        throw err;
      }

      let savedCount = 0;
      for (const item of responses) {
        const { snapshot_question_id, answer, response_time_ms = 0 } = item;
        if (!snapshot_question_id || answer === undefined) continue;

        // Fetch question snapshot details
        const [snap] = await tx`
          SELECT question_id, question_version, marks
          FROM public.assessment_question_snapshots
          WHERE id = ${snapshot_question_id} AND assessment_id IN(SELECT assessment_id FROM public.assessment_assignments WHERE id=${attempt.assignment_id} AND school_id=${numericSchoolId})
        `;

        if (!snap) throw Object.assign(new Error('Question is not in this assigned assessment'),{statusCode:403,code:'SNAPSHOT_SCOPE_VIOLATION'});
        if(JSON.stringify(answer).length>40000||!Number.isFinite(Number(response_time_ms))||Number(response_time_ms)<0||Number(response_time_ms)>86400000)throw Object.assign(new Error('Invalid response size or response time'),{statusCode:422,code:'RESPONSE_INVALID'});

        await tx`
          INSERT INTO public.student_question_responses (
            school_id, attempt_id, snapshot_question_id, question_id,
            question_version, student_answer, response_time_ms, max_marks,
            evaluation_status, submitted_at, updated_at
          ) VALUES (
            ${numericSchoolId}, ${attemptId}, ${snapshot_question_id}, ${snap.question_id},
            ${snap.question_version}, ${tx.json(answer)}, ${Number(response_time_ms)},
            ${Number(snap.marks)}, 'PENDING', now(), now()
          )
          ON CONFLICT (attempt_id, snapshot_question_id) DO UPDATE SET
            student_answer = EXCLUDED.student_answer,
            response_time_ms = EXCLUDED.response_time_ms,
            submitted_at = now(),
            updated_at = now()
        `;

        savedCount++;
      }

      return {
        attempt_id: attemptId,
        saved_count: savedCount,
        status: 'in_progress'
      };
    };
    return existingTx?save(existingTx):sql.begin(save);
  }

  /**
   * Submit attempt and trigger evaluation.
   */
  static async submitAttempt({ schoolId, attemptId, studentId = null, idempotencyKey = null }) {
    const numericSchoolId = Number(schoolId);

    const [attempt] = await sql`
      SELECT * FROM public.assessment_attempts
      WHERE id = ${attemptId}
        AND school_id = ${numericSchoolId}
    `;

    if (!attempt) {
      const err = new Error('Attempt not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (studentId && attempt.student_id !== studentId) {
      const err = new Error('Unauthorized attempt submission');
      err.code = 'UNAUTHORIZED_ACCESS';
      err.statusCode = 403;
      throw err;
    }

    // Idempotent return if already submitted/evaluated
    if (['submitted', 'evaluating', 'evaluated', 'graded'].includes(attempt.status)) {
      return attempt;
    }

    if (attempt.status !== 'in_progress') {
      const err = new Error(`Cannot submit attempt with status: ${attempt.status}`);
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 400;
      throw err;
    }

    // Atomically mark submitted
    const [submitted] = await sql`
      UPDATE public.assessment_attempts
      SET status = 'submitted',
          submitted_at = now(),
          idempotency_key = ${idempotencyKey || null},
          updated_at = now()
      WHERE id = ${attemptId}
        AND school_id = ${numericSchoolId}
        AND status = 'in_progress'
      RETURNING *
    `;

    // Trigger evaluation engine
    if (submitted) {
      try {
        await AssessmentEvaluationEngine.evaluateAttempt({
          schoolId: numericSchoolId,
          attemptId
        });
      } catch (evalErr) {
        console.error(`[EVALUATION ASYNC NOTICE] Evaluation error for attempt ${attemptId}:`, evalErr.message);
      }
    }

    const [finalAttempt] = await sql`
      SELECT * FROM public.assessment_attempts WHERE id = ${attemptId} AND school_id = ${numericSchoolId}
    `;

    if (submitted || ['submitted', 'evaluating', 'evaluated', 'graded'].includes(finalAttempt?.status)) {
      return finalAttempt || submitted;
    }
    const error = new Error('Attempt changed before submission. Refresh and try again.');
    error.code = 'INVALID_STATE_TRANSITION';
    error.statusCode = 409;
    throw error;
  }
}

export default AssessmentAttemptService;
