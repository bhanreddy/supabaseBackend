import sql from '../db.js';

/**
 * Curriculum Root Service
 * Implements Section 3: Curriculum Root (Logical Product)
 */
class CurriculumRootService {
  /**
   * Create a new curriculum product and its initial draft release version.
   */
  static async createCurriculum({ schoolId, name, code, academic_year, description, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    // Use transaction to create both curriculum and initial draft version
    return sql.begin(async (tx) => {
      // 1. Insert curriculum
      const [curriculum] = await tx`
        INSERT INTO public.curricula (
          school_id, name, code, academic_year, description, status, version, created_by, updated_by
        ) VALUES (
          ${numericSchoolId}, ${name}, ${code}, ${academic_year || null}, ${description || null},
          'draft', 1, ${userId || null}, ${userId || null}
        )
        RETURNING *
      `;

      // 2. Insert initial version (1.0.0 draft)
      const [initialVersion] = await tx`
        INSERT INTO public.curriculum_release_versions (
          curriculum_id, version_number, status, changelog, created_by, updated_by
        ) VALUES (
          ${curriculum.id}, '1.0.0', 'draft', 'Initial curriculum creation',
          ${userId || null}, ${userId || null}
        )
        RETURNING *
      `;

      // 3. Link current_version_id
      const [updatedCurriculum] = await tx`
        UPDATE public.curricula
        SET current_version_id = ${initialVersion.id},
            updated_at = now()
        WHERE id = ${curriculum.id}
        RETURNING *
      `;

      return {
        ...updatedCurriculum,
        current_version: initialVersion
      };
    });
  }

  /**
   * Get single curriculum by ID.
   */
  static async getCurriculumById({ schoolId, curriculumId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [curriculum] = await sql`
      SELECT c.*, 
             cv.version_number AS current_version_number,
             cv.status AS current_version_status,
             cv.published_at AS current_version_published_at
      FROM public.curricula c
      LEFT JOIN public.curriculum_release_versions cv ON cv.id = c.current_version_id
      WHERE c.id = ${curriculumId}
        AND c.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId})
    `;

    return curriculum || null;
  }

  /**
   * List curricula with filters, search, and pagination.
   */
  static async listCurricula({ schoolId, status, academic_year, search, page = 1, limit = 25, sort = 'created_at:desc' }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const offset = (Number(page) - 1) * Number(limit);

    // Build conditions
    const whereConditions = [
      sql`c.deleted_at IS NULL`,
      sql`(${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId})`
    ];

    if (status) {
      whereConditions.push(sql`c.status = ${status}`);
    }
    if (academic_year) {
      whereConditions.push(sql`c.academic_year = ${academic_year}`);
    }
    if (search) {
      whereConditions.push(sql`(c.name ILIKE ${'%' + search + '%'} OR c.code ILIKE ${'%' + search + '%'})`);
    }

    const whereClause = whereConditions.reduce((acc, curr, idx) => {
      return idx === 0 ? sql`WHERE ${curr}` : sql`${acc} AND ${curr}`;
    });

    const [countResult] = await sql`
      SELECT count(*)::int AS total
      FROM public.curricula c
      ${whereClause}
    `;

    const total = countResult ? countResult.total : 0;

    const items = await sql`
      SELECT c.*, 
             cv.version_number AS current_version_number,
             cv.status AS current_version_status
      FROM public.curricula c
      LEFT JOIN public.curriculum_release_versions cv ON cv.id = c.current_version_id
      ${whereClause}
      ORDER BY c.created_at DESC
      LIMIT ${Number(limit)} OFFSET ${offset}
    `;

    return {
      items,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        has_more: offset + items.length < total
      }
    };
  }
}

export default CurriculumRootService;
