import sql from '../db.js';

/**
 * Learning Outcomes Service
 * Implements Section 7: Learning Outcomes (First-Class Pedagogical Outcomes)
 */
class LearningOutcomeService {
  /**
   * Create a new first-class learning outcome.
   */
  static async createOutcome({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      node_id,
      code,
      statement,
      domain,
      competency_id = null,
      bloom_level = null,
      expected_mastery_percentage = 80,
      measurable = true,
      sequence = 1
    } = data;

    // 1. Validate node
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

    return sql.begin(async (tx) => {
      // 2. Insert outcome
      const [outcome] = await tx`
        INSERT INTO public.learning_outcomes (
          school_id, curriculum_id, curriculum_version_id, node_id,
          code, statement, domain, competency_id, bloom_level,
          expected_mastery_percentage, measurable, sequence,
          status, version, created_by, updated_by
        ) VALUES (
          ${numericSchoolId}, ${curriculumId}, ${node.curriculum_version_id}, ${node_id},
          ${code}, ${statement}, ${domain}, ${competency_id || null}, ${bloom_level || null},
          ${Number(expected_mastery_percentage)}, ${Boolean(measurable)}, ${Number(sequence)},
          'draft', 1, ${userId || null}, ${userId || null}
        )
        RETURNING *
      `;

      // 3. Auto map to node
      await tx`
        INSERT INTO public.node_outcome_mappings (node_id, outcome_id)
        VALUES (${node_id}, ${outcome.id})
        ON CONFLICT (node_id, outcome_id) DO NOTHING
      `;

      return outcome;
    });
  }

  /**
   * Retrieve outcomes with various hierarchy and taxonomy filters.
   */
  static async listOutcomes({ schoolId, curriculumId, filters = {} }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      node_id,
      lesson_id,
      chapter_id,
      unit_id,
      competency_id,
      bloom_level,
      status
    } = filters;

    const targetNodeId = node_id || lesson_id || chapter_id || unit_id;

    return sql`
      SELECT 
        o.*,
        c.name AS competency_name,
        c.category AS competency_category
      FROM public.learning_outcomes o
      LEFT JOIN public.competencies c ON c.id = o.competency_id
      LEFT JOIN public.node_outcome_mappings nom ON nom.outcome_id = o.id
      WHERE o.curriculum_id = ${curriculumId}
        AND o.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR o.school_id IS NULL OR o.school_id = ${numericSchoolId})
        ${targetNodeId ? sql`AND (o.node_id = ${targetNodeId} OR nom.node_id = ${targetNodeId})` : sql``}
        ${competency_id ? sql`AND o.competency_id = ${competency_id}` : sql``}
        ${bloom_level ? sql`AND o.bloom_level = ${bloom_level}` : sql``}
        ${status ? sql`AND o.status = ${status}` : sql``}
      GROUP BY o.id, c.name, c.category
      ORDER BY o.sequence ASC, o.code ASC
    `;
  }

  /**
   * Attach an outcome to a lesson.
   */
  static async attachOutcomeToLesson({ schoolId, lessonId, outcomeId }) {
    const [mapping] = await sql`
      INSERT INTO public.node_outcome_mappings (node_id, outcome_id)
      VALUES (${lessonId}, ${outcomeId})
      ON CONFLICT (node_id, outcome_id) DO UPDATE SET created_at = now()
      RETURNING *
    `;
    return mapping;
  }

  /**
   * Remove outcome mapping from a lesson without deleting the outcome itself.
   */
  static async removeOutcomeMapping({ schoolId, lessonId, outcomeId }) {
    const [deleted] = await sql`
      DELETE FROM public.node_outcome_mappings
      WHERE node_id = ${lessonId} AND outcome_id = ${outcomeId}
      RETURNING *
    `;
    return Boolean(deleted);
  }
}

export default LearningOutcomeService;
