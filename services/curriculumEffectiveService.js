import sql from '../db.js';

/**
 * Effective Curriculum Service
 * Implements Sections 28 & 29: School-Specific Overrides & Effective Curriculum Resolution
 * Formula: Published Master Version + School Overrides = Effective Curriculum
 */
class CurriculumEffectiveService {
  /**
   * Create or update a school-specific override.
   */
  static async createOverride({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = Number(schoolId);
    const {
      base_entity_type,
      base_entity_id,
      override_type,
      payload = {},
      effective_from = null,
      effective_until = null
    } = data;

    const [override] = await sql`
      INSERT INTO public.school_curriculum_overrides_v1 (
        school_id, curriculum_id, base_entity_type, base_entity_id,
        override_type, payload, effective_from, effective_until,
        status, version, created_by, updated_by
      ) VALUES (
        ${numericSchoolId}, ${curriculumId}, ${base_entity_type}, ${base_entity_id},
        ${override_type}, ${sql.json(payload)}, ${effective_from}, ${effective_until},
        'active', 1, ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return override;
  }

  /**
   * Resolve and return the Effective Curriculum for a school.
   */
  static async getEffectiveCurriculum({ schoolId, curriculumId, filters = {} }) {
    const numericSchoolId = Number(schoolId);

    // 1. Get active published version for this curriculum
    const [curriculum] = await sql`
      SELECT c.*, cv.snapshot, cv.version_number
      FROM public.curricula c
      JOIN public.curriculum_release_versions cv ON cv.id = c.current_version_id
      WHERE c.id = ${curriculumId} AND c.deleted_at IS NULL
    `;

    if (!curriculum) {
      const err = new Error('Curriculum or active published version not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    // 2. Load base nodes from snapshot (or DB fallback)
    let baseNodes = [];
    if (curriculum.snapshot && Array.isArray(curriculum.snapshot.nodes)) {
      baseNodes = curriculum.snapshot.nodes;
    } else {
      baseNodes = await sql`
        SELECT * FROM public.curriculum_nodes
        WHERE curriculum_version_id = ${curriculum.current_version_id} AND deleted_at IS NULL
        ORDER BY sequence ASC
      `;
    }

    // 3. Load active school overrides
    const overrides = await sql`
      SELECT * FROM public.school_curriculum_overrides_v1
      WHERE school_id = ${numericSchoolId}
        AND curriculum_id = ${curriculumId}
        AND status = 'active'
        AND (effective_from IS NULL OR effective_from <= now())
        AND (effective_until IS NULL OR effective_until >= now())
    `;

    const overrideMap = new Map();
    for (const ov of overrides) {
      overrideMap.set(ov.base_entity_id, ov);
    }

    // 4. Apply overrides onto base nodes
    const effectiveNodes = [];

    for (const node of baseNodes) {
      const ov = overrideMap.get(node.id);
      if (ov) {
        if (ov.override_type === 'hide') {
          continue; // Hidden by school
        }
        if (ov.override_type === 'replace') {
          effectiveNodes.push({
            ...node,
            ...ov.payload,
            is_overridden: true,
            override_id: ov.id
          });
          continue;
        }
        if (ov.override_type === 'reorder' && ov.payload.sequence !== undefined) {
          effectiveNodes.push({
            ...node,
            sequence: ov.payload.sequence,
            is_overridden: true,
            override_id: ov.id
          });
          continue;
        }
      }
      effectiveNodes.push({
        ...node,
        is_overridden: false
      });
    }

    // 5. Build effective nested tree
    const nodeMap = new Map();
    const roots = [];

    for (const node of effectiveNodes) {
      nodeMap.set(node.id, { ...node, children: [] });
    }

    for (const node of effectiveNodes) {
      const treeNode = nodeMap.get(node.id);
      if (node.parent_id && nodeMap.has(node.parent_id)) {
        nodeMap.get(node.parent_id).children.push(treeNode);
      } else {
        roots.push(treeNode);
      }
    }

    return {
      curriculum_id: curriculum.id,
      name: curriculum.name,
      code: curriculum.code,
      version_number: curriculum.version_number,
      school_id: numericSchoolId,
      overrides_applied_count: overrides.length,
      tree: roots
    };
  }
}

export default CurriculumEffectiveService;
