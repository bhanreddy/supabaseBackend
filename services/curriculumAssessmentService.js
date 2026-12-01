import sql from '../db.js';
import AssessmentSnapshotService from './assessmentSnapshotService.js';
import AssessmentAttemptService from './assessmentAttemptService.js';
import AssessmentEvaluationEngine from './assessmentEvaluationEngine.js';
import AssessmentResultService from './assessmentResultService.js';

/**
 * Curriculum Assessment Service
 * Implements Sections 9, 10, 11: Assessments, Assignments, Attempts & Grading
 * Enhanced with Question Snapshotting, Granular Response Persistence,
 * Deterministic Auto-Evaluation, and Canonical Result Generation.
 */
class CurriculumAssessmentService {
  /**
   * Create assessment definition.
   */
  static async createAssessment({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      node_id,
      title,
      type = 'formative',
      delivery_mode = 'offline',
      total_marks = 100,
      passing_marks = 40,
      duration_minutes = 60,
      instructions = null,
      outcomes = [],
      grading_strategy = 'marks'
    } = data;

    const [node] = await sql`
      SELECT id, curriculum_id, curriculum_version_id 
      FROM public.curriculum_nodes 
      WHERE id = ${node_id} AND deleted_at IS NULL
    `;

    if (!node) {
      const err = new Error('Associated curriculum node not found');
      err.code = 'INVALID_HIERARCHY';
      err.statusCode = 404;
      throw err;
    }

    const [assessment] = await sql`
      INSERT INTO public.curriculum_v1_assessments (
        school_id, curriculum_id, curriculum_version_id, node_id,
        title, type, delivery_mode, total_marks, passing_marks,
        duration_minutes, instructions, outcomes, grading_strategy,
        status, version, created_by, updated_by
      ) VALUES (
        ${numericSchoolId}, ${curriculumId}, ${node.curriculum_version_id}, ${node_id},
        ${title}, ${type}, ${delivery_mode}, ${total_marks}, ${passing_marks},
        ${duration_minutes}, ${instructions}, ${outcomes}, ${grading_strategy},
        'draft', 1, ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return assessment;
  }

  /**
   * Add question to assessment (and sync to question_bank_items).
   */
  static async addQuestion({ schoolId, assessmentId, questionData }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      type,
      question,
      options = null,
      correct_answer = null,
      marks = 1.0,
      outcomes = [],
      difficulty = 'medium',
      sequence = 1
    } = questionData;

    const [assessment] = await sql`
      SELECT id, status FROM public.curriculum_v1_assessments
      WHERE id = ${assessmentId} AND deleted_at IS NULL
    `;

    if (!assessment) {
      const err = new Error('Assessment not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (assessment.status === 'published') {
      const err = new Error('Cannot add questions to an assessment that is already published');
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 409;
      throw err;
    }

    return sql.begin(async (tx) => {
      // 1. Insert into curriculum_assessment_questions
      const [q] = await tx`
        INSERT INTO public.curriculum_assessment_questions (
          assessment_id, type, question, options, correct_answer,
          marks, outcomes, difficulty, sequence
        ) VALUES (
          ${assessmentId}, ${type}, ${question}, ${options ? tx.json(options) : null},
          ${correct_answer ? tx.json(correct_answer) : null}, ${marks},
          ${outcomes}, ${difficulty}, ${Number(sequence)}
        )
        RETURNING *
      `;

      // 2. Also mirror into question_bank_items for durable banking
      const [qbItem] = await tx`
        INSERT INTO public.question_bank_items (
          school_id, question_text, question_type, default_marks,
          options, correct_answer, difficulty, created_by
        ) VALUES (
          ${numericSchoolId}, ${question}, ${type}, ${marks},
          ${options ? tx.json(options) : null},
          ${correct_answer ? tx.json(correct_answer) : null},
          ${difficulty}, null
        )
        RETURNING *
      `;

      // Map outcomes if provided
      if (Array.isArray(outcomes)) {
        for (const outId of outcomes) {
          await tx`
            INSERT INTO public.question_outcome_mappings (
              question_id, outcome_id, weight
            ) VALUES (
              ${qbItem.id}, ${outId}, 1.000
            )
            ON CONFLICT DO NOTHING
          `;
        }
      }

      return {
        ...q,
        question_bank_item_id: qbItem.id
      };
    });
  }

  /**
   * Publish assessment: creates immutable question snapshots.
   */
  static async publishAssessment({ schoolId, assessmentId, questionIds = [], userId = null, selectionResolutions=[] }) {
    return AssessmentSnapshotService.publishAssessment({
      schoolId,
      assessmentId,
      questionIds,
      userId,selectionResolutions
    });
  }

  /**
   * Get frozen snapshots for an assessment.
   */
  static async getSnapshots({ schoolId, assessmentId, studentView = false,studentId=null }) {
    return AssessmentSnapshotService.getAssessmentSnapshots({
      schoolId,
      assessmentId,
      studentView,studentId
    });
  }

  /**
   * Create student/class assignment for an assessment.
   */
  static async createAssignment({ schoolId, assessmentId, data, userId }) {
    const { class_id, section_ids = [], student_ids = [], available_from, due_at } = data;

    const [assignment] = await sql`
      INSERT INTO public.assessment_assignments (
        school_id, assessment_id, class_id, section_ids, student_ids,
        available_from, due_at, created_by
      ) VALUES (
        ${Number(schoolId)}, ${assessmentId}, ${class_id}, ${section_ids},
        ${student_ids}, ${available_from}, ${due_at}, ${userId || null}
      )
      RETURNING *
    `;

    return assignment;
  }

  /**
   * Student starts an attempt (with frozen snapshot questions returned).
   */
  static async startAttempt({ schoolId, assignmentId, studentId }) {
    return AssessmentAttemptService.startAttempt({
      schoolId,
      assignmentId,
      studentId
    });
  }

  /**
   * Save answers during attempt (supports both legacy raw array and granular response rows).
   */
  static async saveAnswers({ schoolId, attemptId, answers = [], studentId = null }) {
    const numericSchoolId = Number(schoolId);
    if(!studentId||!Array.isArray(answers)||answers.length>200)throw Object.assign(new Error('Provide a verified student and at most 200 responses'),{statusCode:422,code:'RESPONSE_INVALID'});
    return sql.begin(async tx=>{
    // Save raw answers in assessment_attempts for backwards compatibility
    const [attempt] = await tx`
      UPDATE public.assessment_attempts
      SET answers = ${tx.json(answers)},
          updated_at = now()
      WHERE id = ${attemptId}
        AND school_id = ${numericSchoolId}
        AND student_id = ${studentId}
        AND status = 'in_progress'
      RETURNING *
    `;

    if (!attempt) {
      const err = new Error('Attempt not found or already submitted');
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 400;
      throw err;
    }

    // Also persist granular question responses if structured
    if (Array.isArray(answers) && answers.length > 0) {
      const formatted = answers.map((a) => ({
        snapshot_question_id: a.snapshot_question_id || a.question_id,
        answer: a.answer,
        response_time_ms: a.response_time_ms || 0
      }));

      await AssessmentAttemptService.saveQuestionResponses({
        schoolId: numericSchoolId,
        attemptId,
        studentId,
        responses: formatted,tx
      });
    }

    return attempt;
    });
  }

  /**
   * Submit attempt (idempotent, triggers auto-evaluation and result calculation).
   */
  static async submitAttempt({ schoolId, attemptId, studentId = null, idempotencyKey = null }) {
    return AssessmentAttemptService.submitAttempt({
      schoolId,
      attemptId,
      studentId,
      idempotencyKey
    });
  }

  /**
   * Evaluate responses in an attempt (Auto + Teacher moderation).
   */
  static async evaluateAttempt({ schoolId, attemptId, evaluatorId = null, manualEvaluations = [] }) {
    return AssessmentEvaluationEngine.evaluateAttempt({
      schoolId,
      attemptId,
      evaluatorId,
      manualEvaluations
    });
  }

  /**
   * Fetch canonical calculated result for an attempt.
   */
  static async getResult({ schoolId, attemptId,studentId=null }) {
    return AssessmentResultService.getResultByAttemptId({
      schoolId,
      attemptId,studentId
    });
  }
}

export default CurriculumAssessmentService;
