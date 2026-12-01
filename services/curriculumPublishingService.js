import crypto from 'node:crypto';
import sql from '../db.js';

/**
 * Curriculum Publishing & Versioning Service
 * Implements Sections 20-27, 30, 31, 32:
 * Version Lifecycle, 14-Step Publication Transaction, Pre-Publish Validation, Rollback, Diff, and Audit.
 */
class CurriculumPublishingService {
  /**
   * Create a new draft curriculum release version.
   */
  static async createDraftVersion({ schoolId, curriculumId, data, userId }) {
    const { based_on_version_id = null, version_number, changelog = null } = data;

    return sql.begin(async (tx) => {
      const [newVersion] = await tx`
        INSERT INTO public.curriculum_release_versions (
          curriculum_id, version_number, status, based_on_version_id,
          changelog, created_by, updated_by
        ) VALUES (
          ${curriculumId}, ${version_number}, 'draft', ${based_on_version_id || null},
          ${changelog}, ${userId || null}, ${userId || null}
        )
        RETURNING *
      `;

      // If based on prior version, clone nodes transactionally
      if (based_on_version_id) {
        const priorNodes = await tx`
          SELECT * FROM public.curriculum_nodes
          WHERE curriculum_version_id = ${based_on_version_id} AND deleted_at IS NULL
          ORDER BY sequence ASC
        `;

        const idMap = new Map();
        for (const oldNode of priorNodes) {
          const newId = crypto.randomUUID();
          idMap.set(oldNode.id, newId);
        }

        for (const oldNode of priorNodes) {
          const mappedParentId = oldNode.parent_id ? (idMap.get(oldNode.parent_id) || null) : null;
          await tx`
            INSERT INTO public.curriculum_nodes (
              id, curriculum_id, curriculum_version_id, type, parent_id,
              code, title, description, sequence, metadata, status,
              version, school_id, created_by, updated_by
            ) VALUES (
              ${idMap.get(oldNode.id)}, ${curriculumId}, ${newVersion.id}, ${oldNode.type},
              ${mappedParentId}, ${oldNode.code}, ${oldNode.title}, ${oldNode.description},
              ${oldNode.sequence}, ${tx.json(oldNode.metadata)}, 'draft', 1,
              ${schoolId ? Number(schoolId) : null}, ${userId || null}, ${userId || null}
            )
          `;
        }
      }

      return newVersion;
    });
  }

  /**
   * Submit version for academic review (draft -> in_review).
   */
  static async submitReview({ schoolId, versionId }) {
    const [version] = await sql`
      UPDATE public.curriculum_release_versions
      SET status = 'in_review',
          updated_at = now()
      WHERE id = ${versionId} AND status = 'draft'
      RETURNING *
    `;

    if (!version) {
      const err = new Error('Version must be in draft status to submit for review');
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 400;
      throw err;
    }

    return version;
  }

  /**
   * Academic review decision (approve or request changes).
   */
  static async reviewDecision({ schoolId, versionId, data, userId }) {
    const { decision, comments = null } = data;
    const targetStatus = decision === 'approve' ? 'approved' : 'draft';

    const [version] = await sql`
      UPDATE public.curriculum_release_versions
      SET status = ${targetStatus},
          changelog = COALESCE(${comments}, changelog),
          updated_at = now()
      WHERE id = ${versionId} AND status = 'in_review'
      RETURNING *
    `;

    if (!version) {
      const err = new Error('Version must be in_review status to record a review decision');
      err.code = 'INVALID_STATE_TRANSITION';
      err.statusCode = 400;
      throw err;
    }

    return version;
  }

  /**
   * Pre-Publish Validation per Section 26.
   * Errors block publishing; warnings permit publishing.
   */
  static async validateVersion({ schoolId, versionId }) {
    const errors = [];
    const warnings = [];

    // 1. Check for lessons without learning outcomes
    const lessonsWithoutOutcomes = await sql`
      SELECT n.id, n.title
      FROM public.curriculum_nodes n
      LEFT JOIN public.node_outcome_mappings nom ON nom.node_id = n.id
      WHERE n.curriculum_version_id = ${versionId}
        AND n.type = 'lesson'
        AND n.deleted_at IS NULL
        AND nom.outcome_id IS NULL
    `;

    for (const lesson of lessonsWithoutOutcomes) {
      errors.push({
        code: 'LESSON_WITHOUT_OUTCOME',
        entity_id: lesson.id,
        message: `Lesson "${lesson.title}" has no learning outcomes.`
      });
    }

    // 2. Check for lessons without learning resources (Warning)
    const lessonsWithoutResources = await sql`
      SELECT n.id, n.title
      FROM public.curriculum_nodes n
      LEFT JOIN public.resource_attachments ra 
        ON ra.entity_id = n.id AND ra.entity_type = 'lesson'
      WHERE n.curriculum_version_id = ${versionId}
        AND n.type = 'lesson'
        AND n.deleted_at IS NULL
        AND ra.resource_id IS NULL
    `;

    for (const lesson of lessonsWithoutResources) {
      warnings.push({
        code: 'LESSON_WITHOUT_RESOURCE',
        entity_id: lesson.id,
        message: `No learning resources are attached to lesson "${lesson.title}".`
      });
    }

    return {
      publishable: errors.length === 0,
      errors,
      warnings
    };
  }

  /**
   * All-or-Nothing 14-Step Publishing Transaction per Section 25.
   */
  static async publishVersion({ schoolId, versionId, data, userId }) {
    const { publish_scope = 'global', effective_from = new Date().toISOString() } = data;

    return sql.begin(async (tx) => {
      // Step 1 - 8: Pre-publish validation
      const validation = await CurriculumPublishingService.validateVersion({ schoolId, versionId });
      if (!validation.publishable) {
        const err = new Error('Curriculum version failed pre-publish validation checks');
        err.code = 'CURRICULUM_NOT_PUBLISHABLE';
        err.statusCode = 422;
        err.details = validation.errors;
        throw err;
      }

      // Step 9: Lock version & all its nodes
      const [version] = await tx`
        SELECT * FROM public.curriculum_release_versions
        WHERE id = ${versionId}
        FOR UPDATE
      `;

      if (!version) {
        const err = new Error('Curriculum version not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      if (version.status === 'published') {
        const err = new Error('This version has already been published');
        err.code = 'ENTITY_ALREADY_PUBLISHED';
        err.statusCode = 409;
        throw err;
      }

      // Step 10: Generate immutable snapshot and SHA-256 checksum
      const nodes = await tx`
        SELECT * FROM public.curriculum_nodes
        WHERE curriculum_version_id = ${versionId} AND deleted_at IS NULL
        ORDER BY sequence ASC
      `;

      const snapshotPayload = {
        curriculum_id: version.curriculum_id,
        version_id: version.id,
        version_number: version.version_number,
        published_at: new Date().toISOString(),
        nodes_count: nodes.length,
        nodes
      };

      const checksum = crypto
        .createHash('sha256')
        .update(JSON.stringify(snapshotPayload))
        .digest('hex');

      // Update version record to published
      const [publishedVersion] = await tx`
        UPDATE public.curriculum_release_versions
        SET status = 'published',
            snapshot = ${tx.json(snapshotPayload)},
            checksum = ${checksum},
            published_at = now(),
            published_by = ${userId || null},
            updated_at = now()
        WHERE id = ${versionId}
        RETURNING *
      `;

      // Lock all contained nodes to 'published'
      await tx`
        UPDATE public.curriculum_nodes
        SET status = 'published',
            updated_at = now()
        WHERE curriculum_version_id = ${versionId}
      `;

      // Step 11: Update active-version pointer
      await tx`
        UPDATE public.curricula
        SET current_version_id = ${versionId},
            status = 'published',
            updated_at = now()
        WHERE id = ${version.curriculum_id}
      `;

      // Step 12: Create audit log
      await tx`
        INSERT INTO public.curriculum_audit_logs_v1 (
          school_id, actor_id, action, entity_type, entity_id, before, after
        ) VALUES (
          ${schoolId ? Number(schoolId) : null}, ${userId || null}, 'CURRICULUM_PUBLISHED',
          'curriculum_version', ${versionId},
          ${tx.json({ status: version.status })},
          ${tx.json({ status: 'published', checksum, effective_from })}
        )
      `;

      // Step 14: Emit curriculum.published event
      await tx`
        INSERT INTO public.curriculum_domain_events (
          type, school_id, entity_id, version_id, actor_id, payload
        ) VALUES (
          'curriculum.published', ${schoolId ? Number(schoolId) : 1},
          ${version.curriculum_id}, ${versionId}, ${userId || null},
          ${tx.json({ publish_scope, effective_from, checksum })}
        )
      `;

      return {
        success: true,
        version: publishedVersion,
        checksum,
        published_at: publishedVersion.published_at
      };
    });
  }

  /**
   * Safe Rollback per Section 27.
   * Creates a new publication event referencing the earlier snapshot without mutating history.
   */
  static async rollback({ schoolId, curriculumId, data, userId }) {
    const { target_version_id, reason } = data;

    return sql.begin(async (tx) => {
      // 1. Verify target version exists and was published
      const [targetVersion] = await tx`
        SELECT * FROM public.curriculum_release_versions
        WHERE id = ${target_version_id} 
          AND curriculum_id = ${curriculumId}
          AND status = 'published'
      `;

      if (!targetVersion) {
        const err = new Error('Target rollback version must exist and be an already published version');
        err.code = 'ROLLBACK_TARGET_INVALID';
        err.statusCode = 400;
        throw err;
      }

      // 2. Fetch current curriculum pointer
      const [curriculum] = await tx`
        SELECT current_version_id FROM public.curricula WHERE id = ${curriculumId} FOR UPDATE
      `;

      const priorVersionId = curriculum ? curriculum.current_version_id : null;

      // 3. Update current_version_id pointer
      await tx`
        UPDATE public.curricula
        SET current_version_id = ${target_version_id},
            updated_at = now()
        WHERE id = ${curriculumId}
      `;

      // 4. Record audit log
      await tx`
        INSERT INTO public.curriculum_audit_logs_v1 (
          school_id, actor_id, action, entity_type, entity_id, before, after
        ) VALUES (
          ${schoolId ? Number(schoolId) : null}, ${userId || null}, 'CURRICULUM_ROLLED_BACK',
          'curriculum', ${curriculumId},
          ${tx.json({ from_version_id: priorVersionId })},
          ${tx.json({ to_version_id: target_version_id, reason })}
        )
      `;

      // 5. Emit curriculum.rolled_back domain event
      await tx`
        INSERT INTO public.curriculum_domain_events (
          type, school_id, entity_id, version_id, actor_id, payload
        ) VALUES (
          'curriculum.rolled_back', ${schoolId ? Number(schoolId) : 1},
          ${curriculumId}, ${target_version_id}, ${userId || null},
          ${tx.json({ reason, prior_version_id: priorVersionId })}
        )
      `;

      return {
        curriculum_id: curriculumId,
        active_version_id: target_version_id,
        rolled_back_at: new Date().toISOString()
      };
    });
  }

  /**
   * Version Diff Engine per Section 31.
   */
  static async diffVersions({ schoolId, versionId, otherVersionId }) {
    const nodesA = await sql`
      SELECT id, code, title, type, sequence, metadata 
      FROM public.curriculum_nodes 
      WHERE curriculum_version_id = ${versionId} AND deleted_at IS NULL
    `;

    const nodesB = await sql`
      SELECT id, code, title, type, sequence, metadata 
      FROM public.curriculum_nodes 
      WHERE curriculum_version_id = ${otherVersionId} AND deleted_at IS NULL
    `;

    const mapA = new Map(nodesA.map(n => [n.code, n]));
    const mapB = new Map(nodesB.map(n => [n.code, n]));

    const added = [];
    const modified = [];
    const removed = [];

    // Nodes in B but not in A are added
    for (const [code, nodeB] of mapB) {
      if (!mapA.has(code)) {
        added.push(nodeB);
      } else {
        const nodeA = mapA.get(code);
        const changes = {};
        if (nodeA.title !== nodeB.title) {
          changes.title = { from: nodeA.title, to: nodeB.title };
        }
        if (nodeA.sequence !== nodeB.sequence) {
          changes.sequence = { from: nodeA.sequence, to: nodeB.sequence };
        }
        if (Object.keys(changes).length > 0) {
          modified.push({
            entity_type: nodeB.type,
            entity_id: nodeB.id,
            code,
            changes
          });
        }
      }
    }

    // Nodes in A but not in B are removed
    for (const [code, nodeA] of mapA) {
      if (!mapB.has(code)) {
        removed.push(nodeA);
      }
    }

    return {
      added,
      modified,
      removed
    };
  }

  /**
   * Append-only audit history per Section 32.
   */
  static async getAuditLog({ schoolId, versionId }) {
    return sql`
      SELECT * FROM public.curriculum_audit_logs_v1
      WHERE entity_id = ${versionId} OR entity_type = 'curriculum_version'
      ORDER BY timestamp DESC
      LIMIT 100
    `;
  }
}

export default CurriculumPublishingService;
