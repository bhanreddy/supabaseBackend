import sql from '../db.js';

/**
 * 3-Way Merge Conflict Detection & Resolution Engine for Curriculum Upgrades.
 * Compares: Base Master Snapshot vs School Override vs New Master Version.
 */
class CurriculumConflictEngine {

  /**
   * Preview an upgrade from the school's currently assigned version to a target version.
   * Generates conflict records for any field modified concurrently by both the school and NexSyrus.
   */
  static async previewUpgrade({ schoolId, academicYearId, targetVersionId }) {
    const numericSchoolId = Number(schoolId);

    // 1. Get current active assignment
    const [assignment] = await sql`
      SELECT sca.*, cv.version_label AS current_version_label
      FROM school_curriculum_assignments sca
      JOIN curriculum_versions cv ON cv.id = sca.curriculum_version_id
      WHERE sca.school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`sca.academic_year_id = ${academicYearId}` : sql`sca.status = 'ACTIVE'`})
      LIMIT 1;
    `;
    if (!assignment) {
      const err = new Error('No active curriculum assignment found for this school');
      err.statusCode = 404;
      throw err;
    }

    const fromVersionId = assignment.curriculum_version_id;

    const [targetVersion] = await sql`
      SELECT id, version_label, status FROM curriculum_versions WHERE id = ${targetVersionId};
    `;
    if (!targetVersion) {
      const err = new Error('Target version not found');
      err.statusCode = 404;
      throw err;
    }

    // 2. Fetch all approved school overrides for this school & academic year
    const overrides = await sql`
      SELECT * FROM school_curriculum_overrides
      WHERE school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`academic_year_id = ${academicYearId}` : sql`true`})
        AND status = 'APPROVED';
    `;

    // 3. For each override, check if the entity exists in target version and if fields conflict
    const conflicts = [];
    const autoResolvable = [];

    for (const ov of overrides) {
      const payload = ov.override_payload || {};
      const baseSnap = ov.base_snapshot || {};

      // Fetch node in target version matching the code of the overridden entity
      let targetNode = null;
      if (ov.entity_type === 'LESSON') {
        const [targetLesson] = await sql`
          SELECT tl.estimated_minutes, tl.teacher_guidance, tl.student_summary, tl.is_optional, tl.title
          FROM curriculum_master_lessons tl
          JOIN curriculum_master_chapters tch ON tch.id = tl.chapter_id
          JOIN curriculum_master_units tu ON tu.id = tch.unit_id
          JOIN curriculum_offerings tco ON tco.id = tu.offering_id
          WHERE tco.curriculum_version_id = ${targetVersionId}
            AND tl.code = (SELECT code FROM curriculum_master_lessons WHERE id = ${ov.entity_id})
          LIMIT 1;
        `;
        targetNode = targetLesson || null;
      }

      if (!targetNode) {
        // Entity was removed in the new version!
        conflicts.push({
          override_id: ov.id,
          entity_type: ov.entity_type,
          entity_id: ov.entity_id,
          field_path: 'entity_existence',
          old_master_value: 'EXISTS',
          school_override_value: payload,
          new_master_value: 'REMOVED_IN_NEW_VERSION',
          is_deletion_conflict: true,
          status: 'OPEN'
        });
        continue;
      }

      // Check field-level 3-way conflicts
      for (const [field, overrideVal] of Object.entries(payload)) {
        if (field === 'is_hidden') continue; // Hide overrides can carry forward unless entity deleted

        const oldMasterVal = baseSnap[field] !== undefined ? baseSnap[field] : null;
        const newMasterVal = targetNode[field] !== undefined ? targetNode[field] : null;

        const schoolModified = JSON.stringify(oldMasterVal) !== JSON.stringify(overrideVal);
        const masterModified = JSON.stringify(oldMasterVal) !== JSON.stringify(newMasterVal);

        if (masterModified && schoolModified) {
          // If master and school made the EXACT same modification, it's auto-resolved
          if (JSON.stringify(newMasterVal) === JSON.stringify(overrideVal)) {
            autoResolvable.push({
              override_id: ov.id,
              field_path: field,
              reason: 'Master adopted same value as school'
            });
          } else {
            // TRUE 3-WAY CONFLICT
            conflicts.push({
              override_id: ov.id,
              entity_type: ov.entity_type,
              entity_id: ov.entity_id,
              field_path: field,
              old_master_value: oldMasterVal,
              school_override_value: overrideVal,
              new_master_value: newMasterVal,
              status: 'OPEN'
            });
          }
        } else {
          autoResolvable.push({
            override_id: ov.id,
            field_path: field,
            reason: masterModified ? 'School did not touch field' : 'Master did not touch field'
          });
        }
      }
    }

    return {
      from_version: assignment.current_version_label,
      to_version: targetVersion.version_label,
      total_overrides_checked: overrides.length,
      auto_resolvable_count: autoResolvable.length,
      conflicts_count: conflicts.length,
      conflicts
    };
  }

  /**
   * Execute curriculum upgrade with explicit conflict resolutions.
   */
  static async executeUpgrade({ schoolId, academicYearId, targetVersionId, conflictResolutions = [], userId }) {
    const numericSchoolId = Number(schoolId);

    return await sql.begin(async (tx) => {
      // 1. Lock active assignment
      const [assignment] = await tx`
        SELECT * FROM school_curriculum_assignments
        WHERE school_id = ${numericSchoolId} AND academic_year_id = ${academicYearId}
        FOR UPDATE;
      `;
      if (!assignment) throw new Error('Active assignment not found');

      const fromVersionId = assignment.curriculum_version_id;

      // 2. Apply conflict resolutions
      for (const res of conflictResolutions) {
        const { override_id, resolution, field_path } = res;

        if (resolution === 'USE_NEW_MASTER') {
          // Deactivate override
          await tx`
            UPDATE school_curriculum_overrides
            SET status = 'DISABLED', updated_at = now()
            WHERE id = ${override_id} AND school_id = ${numericSchoolId};
          `;
        } else if (resolution === 'KEEP_SCHOOL_OVERRIDE') {
          // Re-base override to target version
          await tx`
            UPDATE school_curriculum_overrides
            SET base_curriculum_version_id = ${targetVersionId}, updated_at = now()
            WHERE id = ${override_id} AND school_id = ${numericSchoolId};
          `;
        } else if (resolution === 'DISABLE_OVERRIDE') {
          await tx`
            UPDATE school_curriculum_overrides
            SET status = 'DISABLED', updated_at = now()
            WHERE id = ${override_id} AND school_id = ${numericSchoolId};
          `;
        }

        // Record conflict audit
        await tx`
          INSERT INTO curriculum_override_conflicts (
            school_id, override_id, from_version_id, to_version_id, entity_type,
            entity_id, field_path, old_master_value, school_override_value, new_master_value,
            status, resolution, resolved_by, resolved_at
          ) VALUES (
            ${numericSchoolId}, ${override_id}, ${fromVersionId}, ${targetVersionId}, 'LESSON',
            (SELECT entity_id FROM school_curriculum_overrides WHERE id = ${override_id}),
            ${field_path || 'general'}, ${tx.json({})}, ${tx.json({})}, ${tx.json({})},
            'RESOLVED', ${resolution}, ${userId || null}, now()
          )
          ON CONFLICT (school_id, override_id, to_version_id, field_path)
          DO UPDATE SET
            status = 'RESOLVED',
            resolution = EXCLUDED.resolution,
            resolved_by = EXCLUDED.resolved_by,
            resolved_at = now();
        `;
      }

      // 3. Switch assigned version
      const [updated] = await tx`
        UPDATE school_curriculum_assignments
        SET curriculum_version_id = ${targetVersionId}, updated_at = now()
        WHERE id = ${assignment.id}
        RETURNING *;
      `;

      // 4. Record history
      await tx`
        INSERT INTO curriculum_assignment_history (
          school_id, academic_year_id, assignment_id, from_version_id, to_version_id, action, reason, performed_by
        ) VALUES (
          ${numericSchoolId}, ${academicYearId}, ${assignment.id}, ${fromVersionId},
          ${targetVersionId}, 'UPGRADE', 'Upgrade executed with conflict resolution', ${userId || null}
        );
      `;

      return {
        success: true,
        assignment: updated,
        upgraded_to_version_id: targetVersionId
      };
    });
  }
}

export default CurriculumConflictEngine;
