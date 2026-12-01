import sql from '../db.js';

/**
 * Competencies Service
 * Implements Section 8: Competencies (Outcome -> Competency layer)
 */
class CompetencyService {
  /**
   * Create a new competency.
   */
  static async createCompetency({ schoolId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const { code, name, category, description = null } = data;

    const [competency] = await sql`
      INSERT INTO public.competencies (
        school_id, code, name, category, description, status, version, created_by, updated_by
      ) VALUES (
        ${numericSchoolId}, ${code}, ${name}, ${category}, ${description}, 'active', 1,
        ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return competency;
  }

  /**
   * List competencies.
   */
  static async listCompetencies({ schoolId, category = null }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT c.*,
             (SELECT count(*)::int FROM public.learning_outcomes lo WHERE lo.competency_id = c.id AND lo.deleted_at IS NULL) AS outcomes_count
      FROM public.competencies c
      WHERE c.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId})
        ${category ? sql`AND c.category = ${category}` : sql``}
      ORDER BY c.category ASC, c.name ASC
    `;
  }

  /**
   * Get single competency by ID.
   */
  static async getCompetencyById({ schoolId, id }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [competency] = await sql`
      SELECT * FROM public.competencies
      WHERE id = ${id}
        AND deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR school_id IS NULL OR school_id = ${numericSchoolId})
    `;

    return competency || null;
  }

  /**
   * Update competency.
   */
  static async updateCompetency({ schoolId, id, data, userId, ifMatch }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT * FROM public.competencies
        WHERE id = ${id}
          AND deleted_at IS NULL
          AND (${numericSchoolId}::int IS NULL OR school_id IS NULL OR school_id = ${numericSchoolId})
        FOR UPDATE
      `;

      if (!existing) {
        const err = new Error('Competency not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      if (ifMatch) {
        const cleanHeader = String(ifMatch).replace(/^"|"$/g, '').trim();
        if (String(existing.version) !== cleanHeader) {
          const err = new Error('This resource has changed since it was loaded.');
          err.code = 'VERSION_CONFLICT';
          err.statusCode = 409;
          throw err;
        }
      }

      const [updated] = await tx`
        UPDATE public.competencies
        SET name = COALESCE(${data.name}, name),
            category = COALESCE(${data.category}, category),
            description = COALESCE(${data.description}, description),
            status = COALESCE(${data.status}, status),
            version = version + 1,
            updated_by = ${userId || null},
            updated_at = now()
        WHERE id = ${id}
        RETURNING *
      `;

      return updated;
    });
  }
}

export default CompetencyService;
