import sql from '../db.js';

/**
 * Generic Curriculum Hierarchy Service
 * Implements Sections 4 & 5: Curriculum Hierarchy & Generic Nodes API
 */
class CurriculumHierarchyService {
  /**
   * Create a new hierarchy node (chapter, unit, lesson, etc.)
   */
  static async createNode({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      type,
      parent_id = null,
      code,
      title,
      description = null,
      sequence = 1,
      metadata = {},
      curriculum_version_id = null
    } = data;

    // 1. Resolve curriculum and target version
    const [curriculum] = await sql`
      SELECT id, current_version_id, school_id
      FROM public.curricula
      WHERE id = ${curriculumId} AND deleted_at IS NULL
    `;

    if (!curriculum) {
      const err = new Error('Curriculum not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const versionId = curriculum_version_id || curriculum.current_version_id;
    if (!versionId) {
      const err = new Error('No active curriculum version found');
      err.code = 'INVALID_HIERARCHY';
      err.statusCode = 400;
      throw err;
    }

    // Verify version is draft/editable
    const [version] = await sql`
      SELECT id, status FROM public.curriculum_release_versions WHERE id = ${versionId}
    `;
    if (version && version.status === 'published') {
      const err = new Error('Cannot add nodes to a published curriculum version');
      err.code = 'ENTITY_ALREADY_PUBLISHED';
      err.statusCode = 409;
      throw err;
    }

    // 2. Validate parent if specified
    if (parent_id) {
      const [parent] = await sql`
        SELECT id, curriculum_id, curriculum_version_id, type 
        FROM public.curriculum_nodes
        WHERE id = ${parent_id} AND deleted_at IS NULL
      `;

      if (!parent) {
        const err = new Error('Parent node not found');
        err.code = 'INVALID_HIERARCHY';
        err.statusCode = 404;
        throw err;
      }

      if (parent.curriculum_id !== curriculumId || parent.curriculum_version_id !== versionId) {
        const err = new Error('Parent node belongs to a different curriculum or version');
        err.code = 'INVALID_HIERARCHY';
        err.statusCode = 400;
        throw err;
      }
    }

    // 3. Insert node
    const [node] = await sql`
      INSERT INTO public.curriculum_nodes (
        curriculum_id, curriculum_version_id, type, parent_id,
        code, title, description, sequence, metadata, status,
        version, school_id, created_by, updated_by
      ) VALUES (
        ${curriculumId}, ${versionId}, ${type}, ${parent_id},
        ${code}, ${title}, ${description}, ${Number(sequence)},
        ${sql.json(metadata)}, 'draft', 1, ${numericSchoolId},
        ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return node;
  }

  /**
   * Get direct children of a node.
   */
  static async getChildren({ schoolId, curriculumId, nodeId, type }) {
    return sql`
      SELECT n.*,
             (SELECT count(*)::int FROM public.curriculum_nodes c WHERE c.parent_id = n.id AND c.deleted_at IS NULL) AS children_count
      FROM public.curriculum_nodes n
      WHERE n.parent_id = ${nodeId}
        AND n.curriculum_id = ${curriculumId}
        AND n.deleted_at IS NULL
        ${type ? sql`AND n.type = ${type}` : sql``}
      ORDER BY n.sequence ASC, n.title ASC
    `;
  }

  /**
   * Get full hierarchical tree with optional depth filter.
   */
  static async getTree({ schoolId, curriculumId, versionId = null, depth = 7 }) {
    // 1. Resolve version
    let targetVersionId = versionId;
    if (!targetVersionId) {
      const [curriculum] = await sql`
        SELECT current_version_id FROM public.curricula WHERE id = ${curriculumId}
      `;
      targetVersionId = curriculum?.current_version_id;
    }

    if (!targetVersionId) {
      return {
        curriculum_id: curriculumId,
        version_id: null,
        tree: []
      };
    }

    // 2. Fetch all active nodes for this version
    const allNodes = await sql`
      SELECT 
        n.id, n.curriculum_id, n.curriculum_version_id, n.type,
        n.parent_id, n.code, n.title, n.description, n.sequence,
        n.metadata, n.status, n.version
      FROM public.curriculum_nodes n
      WHERE n.curriculum_id = ${curriculumId}
        AND n.curriculum_version_id = ${targetVersionId}
        AND n.deleted_at IS NULL
      ORDER BY n.sequence ASC, n.created_at ASC
    `;

    // 3. Assemble nested JSON tree in memory
    const nodeMap = new Map();
    const roots = [];

    for (const node of allNodes) {
      nodeMap.set(node.id, { ...node, children: [] });
    }

    for (const node of allNodes) {
      const treeNode = nodeMap.get(node.id);
      if (node.parent_id && nodeMap.has(node.parent_id)) {
        nodeMap.get(node.parent_id).children.push(treeNode);
      } else {
        roots.push(treeNode);
      }
    }

    // Apply depth pruning if requested
    function pruneDepth(nodes, currentDepth, maxDepth) {
      if (currentDepth >= maxDepth) {
        for (const n of nodes) {
          delete n.children;
        }
        return;
      }
      for (const n of nodes) {
        if (n.children && n.children.length > 0) {
          pruneDepth(n.children, currentDepth + 1, maxDepth);
        }
      }
    }

    if (depth && Number(depth) > 0) {
      pruneDepth(roots, 1, Number(depth));
    }

    return {
      curriculum_id: curriculumId,
      version_id: targetVersionId,
      tree: roots
    };
  }

  /**
   * Move a node to a new parent or reorder sequence.
   * Enforces no circular hierarchy, valid relationships, and immutability.
   */
  static async moveNode({ schoolId, curriculumId, nodeId, new_parent_id, sequence, userId, ifMatch }) {
    return sql.begin(async (tx) => {
      // 1. Fetch current node
      const [node] = await tx`
        SELECT * FROM public.curriculum_nodes
        WHERE id = ${nodeId} AND curriculum_id = ${curriculumId} AND deleted_at IS NULL
        FOR UPDATE
      `;

      if (!node) {
        const err = new Error('Curriculum node not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      // Check published immutability
      if (node.status === 'published') {
        const err = new Error('Published nodes cannot be moved or mutated.');
        err.code = 'ENTITY_ALREADY_PUBLISHED';
        err.statusCode = 409;
        throw err;
      }

      // Check optimistic lock
      if (ifMatch) {
        const cleanHeader = String(ifMatch).replace(/^"|"$/g, '').trim();
        if (String(node.version) !== cleanHeader) {
          const err = new Error('This resource has changed since it was loaded.');
          err.code = 'VERSION_CONFLICT';
          err.statusCode = 409;
          throw err;
        }
      }

      // 2. Validate new parent
      if (new_parent_id) {
        if (new_parent_id === nodeId) {
          const err = new Error('Cannot set a node as its own parent');
          err.code = 'INVALID_HIERARCHY';
          err.statusCode = 400;
          throw err;
        }

        const [newParent] = await tx`
          SELECT id, curriculum_id, curriculum_version_id 
          FROM public.curriculum_nodes
          WHERE id = ${new_parent_id} AND deleted_at IS NULL
        `;

        if (!newParent) {
          const err = new Error('Target parent node not found');
          err.code = 'INVALID_PARENT_TYPE';
          err.statusCode = 404;
          throw err;
        }

        if (newParent.curriculum_version_id !== node.curriculum_version_id) {
          const err = new Error('Cannot move node to a different curriculum version');
          err.code = 'INVALID_HIERARCHY';
          err.statusCode = 400;
          throw err;
        }

        // Circular hierarchy check: verify nodeId is not in the ancestor path of new_parent_id
        const ancestors = await tx`
          WITH RECURSIVE ancestor_tree AS (
            SELECT id, parent_id FROM public.curriculum_nodes WHERE id = ${new_parent_id}
            UNION ALL
            SELECT n.id, n.parent_id FROM public.curriculum_nodes n
            INNER JOIN ancestor_tree a ON a.parent_id = n.id
          )
          SELECT id FROM ancestor_tree WHERE id = ${nodeId}
        `;

        if (ancestors.length > 0) {
          const err = new Error('Circular hierarchy detected. Cannot move a node under its own descendant.');
          err.code = 'INVALID_HIERARCHY';
          err.statusCode = 400;
          throw err;
        }
      }

      // 3. Update node
      const newSequence = sequence !== undefined ? Number(sequence) : node.sequence;
      const [updated] = await tx`
        UPDATE public.curriculum_nodes
        SET parent_id = ${new_parent_id || null},
            sequence = ${newSequence},
            version = version + 1,
            updated_by = ${userId || null},
            updated_at = now()
        WHERE id = ${nodeId}
        RETURNING *
      `;

      // Log audit
      await tx`
        INSERT INTO public.curriculum_audit_logs_v1 (
          school_id, actor_id, action, entity_type, entity_id, before, after
        ) VALUES (
          ${schoolId ? Number(schoolId) : null}, ${userId || null}, 'NODE_MOVED',
          'curriculum_node', ${nodeId},
          ${tx.json({ parent_id: node.parent_id, sequence: node.sequence })},
          ${tx.json({ parent_id: updated.parent_id, sequence: updated.sequence })}
        )
      `;

      return updated;
    });
  }

  /**
   * Reorder sibling children under a parent transactionally.
   */
  static async reorderChildren({ schoolId, curriculumId, parentId, items, userId }) {
    if (!Array.isArray(items) || items.length === 0) {
      const err = new Error('Items array is required for reordering');
      err.code = 'CURRICULUM_VALIDATION_ERROR';
      err.statusCode = 400;
      throw err;
    }

    return sql.begin(async (tx) => {
      const updatedNodes = [];

      for (const item of items) {
        const [updated] = await tx`
          UPDATE public.curriculum_nodes
          SET sequence = ${Number(item.sequence)},
              version = version + 1,
              updated_by = ${userId || null},
              updated_at = now()
          WHERE id = ${item.id}
            AND curriculum_id = ${curriculumId}
            AND (${parentId}::uuid IS NULL AND parent_id IS NULL OR parent_id = ${parentId}::uuid)
            AND deleted_at IS NULL
          RETURNING *
        `;

        if (updated) {
          updatedNodes.push(updated);
        }
      }

      return updatedNodes;
    });
  }
}

export default CurriculumHierarchyService;
