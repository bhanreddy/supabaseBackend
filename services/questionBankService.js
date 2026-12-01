import sql from '../db.js';
import {assertProjectionAssigned} from './questionBank/runtimeService.js';

/**
 * Question Bank Service (ASM-002, ASM-003)
 * Provides authoring, versioning, curriculum node mapping,
 * and fractional multi-competency weighting for assessable items.
 */
class QuestionBankService {
  /**
   * Create question with competency and outcome mappings in a single transaction.
   */
  static async createQuestion({ schoolId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      curriculum_node_id = null,
      code = null,
      title = null,
      question_text,
      question_type = 'mcq',
      difficulty = 'medium',
      bloom_level = null,
      default_marks = 1.0,
      options = null,
      correct_answer = null,
      rubric = null,
      metadata = {},
      status = 'active',
      competencies = [], // [{ competency_id, weight }]
      outcomes = []      // [{ outcome_id, weight }]
    } = data;

    if (!question_text || typeof question_text !== 'string' || question_text.trim().length === 0) {
      const err = new Error('question_text is required');
      err.code = 'CURRICULUM_VALIDATION_ERROR';
      err.statusCode = 400;
      throw err;
    }

    const validTypes = [
      'mcq', 'multiple_select', 'true_false', 'fill_blank', 'match',
      'short_answer', 'long_answer', 'numeric', 'oral', 'practical',
      'rubric_project', 'observation'
    ];
    if (!validTypes.includes(question_type)) {
      const err = new Error(`Invalid question_type: ${question_type}`);
      err.code = 'CURRICULUM_VALIDATION_ERROR';
      err.statusCode = 400;
      throw err;
    }

    // Validate competency weights sum to 1.0 if provided
    if (Array.isArray(competencies) && competencies.length > 0) {
      let weightSum = 0;
      for (const comp of competencies) {
        if (!comp.competency_id) {
          const err = new Error('Each mapped competency must provide competency_id');
          err.code = 'CURRICULUM_VALIDATION_ERROR';
          err.statusCode = 400;
          throw err;
        }
        const w = Number(comp.weight || 1.0);
        if (w <= 0 || w > 1.0) {
          const err = new Error(`Competency weight must be between 0 and 1. Got: ${w}`);
          err.code = 'CURRICULUM_VALIDATION_ERROR';
          err.statusCode = 400;
          throw err;
        }
        weightSum += w;
      }
      // Allow floating point tolerance: 0.999 to 1.001
      if (Math.abs(weightSum - 1.0) > 0.01) {
        const err = new Error(`Competency weights must sum to 1.00. Current sum: ${weightSum.toFixed(3)}`);
        err.code = 'CURRICULUM_VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }
    }

    return sql.begin(async (tx) => {
      // 1. Insert question bank item
      const [question] = await tx`
        INSERT INTO public.question_bank_items (
          school_id, curriculum_node_id, code, title, question_text,
          question_type, difficulty, bloom_level, default_marks,
          options, correct_answer, rubric, metadata, status,
          version, created_by, updated_by
        ) VALUES (
          ${numericSchoolId}, ${curriculum_node_id}, ${code}, ${title}, ${question_text.trim()},
          ${question_type}, ${difficulty}, ${bloom_level}, ${Number(default_marks)},
          ${options ? tx.json(options) : null}, ${correct_answer ? tx.json(correct_answer) : null},
          ${rubric ? tx.json(rubric) : null}, ${tx.json(metadata)}, ${status},
          1, ${userId || null}, ${userId || null}
        )
        RETURNING *
      `;

      // 2. Insert competency mappings
      const mappedCompetencies = [];
      if (Array.isArray(competencies) && competencies.length > 0) {
        for (const comp of competencies) {
          const [mapping] = await tx`
            INSERT INTO public.question_competency_mappings (
              question_id, competency_id, weight
            ) VALUES (
              ${question.id}, ${comp.competency_id}, ${Number(comp.weight || 1.0)}
            )
            RETURNING *
          `;
          mappedCompetencies.push(mapping);
        }
      }

      // 3. Insert outcome mappings if provided
      const mappedOutcomes = [];
      if (Array.isArray(outcomes) && outcomes.length > 0) {
        for (const out of outcomes) {
          const [mapping] = await tx`
            INSERT INTO public.question_outcome_mappings (
              question_id, outcome_id, weight
            ) VALUES (
              ${question.id}, ${out.outcome_id}, ${Number(out.weight || 1.0)}
            )
            RETURNING *
          `;
          mappedOutcomes.push(mapping);
        }
      }

      return {
        ...question,
        competencies: mappedCompetencies,
        outcomes: mappedOutcomes
      };
    });
  }

  /**
   * Get question by ID with competency and outcome mappings.
   */
  static async getQuestionById({ schoolId, id }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [question] = await sql`
      SELECT q.*,
        COALESCE(
          json_agg(DISTINCT jsonb_build_object(
            'competency_id', c.id,
            'code', c.code,
            'name', c.name,
            'weight', qcm.weight
          )) FILTER (WHERE c.id IS NOT NULL), '[]'::json
        ) AS competencies,
        COALESCE(
          json_agg(DISTINCT jsonb_build_object(
            'outcome_id', lo.id,
            'code', lo.code,
            'statement', lo.statement,
            'weight', qom.weight
          )) FILTER (WHERE lo.id IS NOT NULL), '[]'::json
        ) AS outcomes
      FROM public.question_bank_items q
      LEFT JOIN public.question_competency_mappings qcm ON qcm.question_id = q.id
      LEFT JOIN public.competencies c ON c.id = qcm.competency_id
      LEFT JOIN public.question_outcome_mappings qom ON qom.question_id = q.id
      LEFT JOIN public.learning_outcomes lo ON lo.id = qom.outcome_id
      WHERE q.id = ${id}
        AND (q.school_id = ${numericSchoolId} OR (q.school_id IS NULL AND q.status='active'))
        AND q.deleted_at IS NULL
      GROUP BY q.id
    `;

    if(question)await assertProjectionAssigned(sql,question,numericSchoolId);
    return question || null;
  }

  /**
   * List questions with optional filtering.
   */
  static async listQuestions({ schoolId, node_id, question_type, difficulty, limit = 50, offset = 0 }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    limit=Number(limit);offset=Number(offset);
    if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||offset>10000)throw Object.assign(new Error('Use a page size from 1 to 100'),{statusCode:422,code:'INVALID_PAGE'});

    const items = await sql`
      SELECT q.id, q.school_id, q.curriculum_node_id, q.code, q.title,
             q.question_text, q.question_type, q.difficulty, q.default_marks,
             q.status, q.version, q.created_at
      FROM public.question_bank_items q
      WHERE (q.school_id = ${numericSchoolId} OR (q.school_id IS NULL AND q.status='active'))
        AND (q.canonical_question_id IS NULL OR EXISTS(SELECT 1 FROM public.school_curriculum_assignments a JOIN public.academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id
          JOIN public.curriculum_versions cv ON cv.id=a.curriculum_version_id AND cv.status IN ('PUBLISHED','SUPERSEDED')
          JOIN public.curriculum_release_questions p ON p.curriculum_version_id=a.curriculum_version_id AND p.question_id=q.canonical_question_id AND p.revision=q.canonical_revision AND p.checksum=q.canonical_checksum
          WHERE a.school_id=${numericSchoolId} AND a.status='ACTIVE' AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
          AND y.deleted_at IS NULL AND CURRENT_DATE BETWEEN y.start_date AND y.end_date))
        AND (${node_id ? sql`q.curriculum_node_id = ${node_id}` : sql`TRUE`})
        AND (${question_type ? sql`q.question_type = ${question_type}` : sql`TRUE`})
        AND (${difficulty ? sql`q.difficulty = ${difficulty}` : sql`TRUE`})
        AND q.deleted_at IS NULL
      ORDER BY q.created_at DESC
      LIMIT ${Number(limit)} OFFSET ${Number(offset)}
    `;

    return items;
  }
}

export default QuestionBankService;
