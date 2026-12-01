import sql from '../db.js';
import AssessmentResultService from './assessmentResultService.js';

/**
 * Assessment Evaluation Engine (ASM-007)
 * Evaluates student question responses deterministically or through teacher moderation.
 * Persists auditable decisions in response_evaluations and triggers result generation.
 */
class AssessmentEvaluationEngine {
  /**
   * Helper to normalize answers for comparison.
   */
  static normalizeToArray(val) {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) {
      return val.map(x => String(x).trim().toLowerCase()).filter(Boolean).sort();
    }
    const str = String(val).trim().toLowerCase();
    return str ? [str] : [];
  }

  /**
   * Auto-evaluate a single response against its frozen snapshot.
   */
  static autoGrade({ snapshot, studentAnswer }) {
    const q = snapshot.question_snapshot || {};
    const qType = q.question_type;
    const maxMarks = Number(snapshot.marks || 1.0);
    const correctAnswer = q.correct_answer;

    if (correctAnswer === null || correctAnswer === undefined) {
      return {
        evaluable: false,
        marks_awarded: null,
        is_correct: null,
        status: 'REQUIRES_REVIEW',
        method: 'RULE_BASED'
      };
    }

    const normalizeChoice=value=>{
      if(!Array.isArray(q.options))return value;
      if(Array.isArray(value))return value.map(normalizeChoice);
      if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<q.options.length){const option=q.options[value];return typeof option==='object'?option.id:option;}
      if(typeof value==='string'){
        const exact=q.options.find(o=>typeof o==='object'&&String(o.id).toLowerCase()===value.trim().toLowerCase());if(exact)return exact.id;
        const text=q.options.find(o=>(typeof o==='object'?o.text:o)===value.trim());if(text)return typeof text==='object'?text.id:text;
      }
      return value;
    };
    const sArr = this.normalizeToArray(['mcq','multiple_select'].includes(qType)?normalizeChoice(studentAnswer):studentAnswer);
    const cArr = this.normalizeToArray(['mcq','multiple_select'].includes(qType)?normalizeChoice(correctAnswer):correctAnswer);

    let isCorrect = false;

    if (qType === 'mcq' || qType === 'true_false' || qType === 'fill_blank') {
      if (sArr.length === 1 && cArr.includes(sArr[0])) {
        isCorrect = true;
      } else if (sArr.length > 0 && sArr.length === cArr.length && sArr.every((val, idx) => val === cArr[idx])) {
        isCorrect = true;
      }
    } else if (qType === 'multiple_select') {
      if (sArr.length > 0 && sArr.length === cArr.length && sArr.every((val, idx) => val === cArr[idx])) {
        isCorrect = true;
      }
    } else if (qType === 'numeric') {
      const numStudent = sArr.length===1?Number(sArr[0]):NaN;
      const numCorrect = cArr.length===1?Number(cArr[0]):NaN;
      if (Number.isFinite(numStudent) && Number.isFinite(numCorrect)) {
        isCorrect = Math.abs(numStudent - numCorrect) < 0.0001;
      }
    } else {
      // Subjective, short_answer, rubric_project, etc. require teacher/moderator review
      return {
        evaluable: false,
        marks_awarded: null,
        is_correct: null,
        status: 'REQUIRES_REVIEW',
        method: 'TEACHER'
      };
    }

    return {
      evaluable: true,
      marks_awarded: isCorrect ? maxMarks : 0,
      is_correct: isCorrect,
      status: 'AUTO_EVALUATED',
      method: 'AUTO'
    };
  }

  /**
   * Evaluate all responses in an attempt.
   */
  static async evaluateAttempt({ schoolId, attemptId, evaluatorId = null, manualEvaluations = [] }) {
    const numericSchoolId = Number(schoolId);

    return sql.begin(async (tx) => {
      // 1. Fetch responses with snapshots
      const responses = await tx`
        SELECT r.*,
               s.marks AS snapshot_marks,
               s.question_snapshot,
               s.competency_weights,
               s.outcome_weights
        FROM public.student_question_responses r
        JOIN public.assessment_question_snapshots s ON s.id = r.snapshot_question_id
        WHERE r.attempt_id = ${attemptId}
          AND r.school_id = ${numericSchoolId}
      `;

      if (responses.length === 0) {
        return { evaluated_count: 0, status: 'empty' };
      }

      // Map manual evaluations by response_id
      const manualMap = new Map();
      if (Array.isArray(manualEvaluations)) {
        for (const m of manualEvaluations) {
          if (m.response_id) manualMap.set(m.response_id, m);
        }
      }

      let allEvaluated = true;
      let evaluatedCount = 0;

      for (const resp of responses) {
        let decision = null;

        // Check if teacher manual evaluation provided
        if (manualMap.has(resp.id)) {
          const manual = manualMap.get(resp.id);
          const maxMarks = Number(resp.snapshot_marks);
          const marksAwarded = Math.min(maxMarks, Math.max(0, Number(manual.marks_awarded || 0)));
          decision = {
            marks_awarded: marksAwarded,
            is_correct: manual.is_correct ?? (marksAwarded === maxMarks),
            status: 'MANUALLY_EVALUATED',
            method: 'TEACHER',
            evaluator_id: evaluatorId,
            reason: manual.reason || 'Teacher evaluation'
          };
        } else {
          // Attempt auto-grading
          const auto = this.autoGrade({
            snapshot: {
              marks: resp.snapshot_marks,
              question_snapshot: resp.question_snapshot
            },
            studentAnswer: resp.student_answer
          });

          if (auto.evaluable) {
            decision = {
              marks_awarded: auto.marks_awarded,
              is_correct: auto.is_correct,
              status: auto.status,
              method: auto.method,
              evaluator_id: evaluatorId,
              reason: 'Deterministic auto-score'
            };
          } else {
            allEvaluated = false;
            // Mark pending teacher review
            await tx`
              UPDATE public.student_question_responses
              SET evaluation_status = 'REQUIRES_REVIEW'
              WHERE id = ${resp.id}
            `;
            continue;
          }
        }

        // 2. Fetch current evaluation version
        const [currentEval] = await tx`
          SELECT evaluation_version FROM public.response_evaluations
          WHERE response_id = ${resp.id}
          ORDER BY evaluation_version DESC
          LIMIT 1
        `;

        const newVersion = currentEval ? currentEval.evaluation_version + 1 : 1;

        if (currentEval) {
          // Supersede previous evaluation
          await tx`
            UPDATE public.response_evaluations
            SET is_current = false, superseded_at = now()
            WHERE response_id = ${resp.id} AND is_current = true
          `;
        }

        // 3. Insert response evaluation record
        const [insertedEval] = await tx`
          INSERT INTO public.response_evaluations (
            school_id, response_id, evaluation_version, marks_awarded,
            is_correct, evaluation_method, evaluated_by, reason, is_current
          ) VALUES (
            ${numericSchoolId}, ${resp.id}, ${newVersion}, ${decision.marks_awarded},
            ${decision.is_correct}, ${decision.method}, ${decision.evaluator_id || null},
            ${decision.reason}, true
          )
          RETURNING *
        `;

        // 4. Update student_question_response row
        await tx`
          UPDATE public.student_question_responses
          SET marks_awarded = ${decision.marks_awarded},
              is_correct = ${decision.is_correct},
              evaluation_status = ${decision.status},
              evaluation_method = ${decision.method},
              evaluator_id = ${decision.evaluator_id || null},
              evaluated_at = now(),
              updated_at = now()
          WHERE id = ${resp.id}
        `;

        evaluatedCount++;
      }

      // If all questions in the attempt have been evaluated, generate canonical result
      if (allEvaluated && evaluatedCount > 0) {
        await AssessmentResultService.generateResult({
          schoolId: numericSchoolId,
          attemptId,
          publishedBy: evaluatorId,
          tx
        });
      }

      return {
        attempt_id: attemptId,
        evaluated_count: evaluatedCount,
        all_completed: allEvaluated
      };
    });
  }
}

export default AssessmentEvaluationEngine;
