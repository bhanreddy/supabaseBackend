import sql from '../../db.js';

/**
 * Content Binding Service (CONTENT-009, Section 8)
 * Connects assets dynamically to curriculum lessons, questions, worksheets, and remediation plans.
 * Never hardcodes binary URLs onto entities.
 */
class ContentBindingService {
  /**
   * Bind an asset to a domain entity.
   */
  static async bindAsset({
    schoolId = null,
    assetId,
    entityType,
    entityId,
    purpose,
    sequence = 1,
    required = false
  }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [binding] = await sql`
      INSERT INTO public.content_asset_bindings (
        school_id, asset_id, entity_type, entity_id, purpose, sequence, required, created_at
      ) VALUES (
        ${numericSchoolId}, ${assetId}, ${entityType}, ${entityId}, ${purpose}, ${sequence}, ${required}, now()
      )
      ON CONFLICT (asset_id, entity_type, entity_id, purpose) DO UPDATE SET
        sequence = EXCLUDED.sequence,
        required = EXCLUDED.required
      RETURNING *
    `;

    return binding;
  }

  /**
   * Fetch all assets bound to an entity with role-based filtering.
   * Invariant (Section 13 & 40): Students never receive answer keys!
   */
  static async getEntityBindings({ schoolId = null, entityType, entityId, userRole = 'student' }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const isStaffOrAdmin = ['admin', 'teacher', 'staff', 'principal'].includes(userRole?.toLowerCase());

    return sql`
      SELECT b.*,
             a.title,
             a.asset_type,
             a.mime_type,
             a.status,
             a.version,
             a.file_size_bytes,
             a.page_count,
             a.duration_seconds
      FROM public.content_asset_bindings b
      JOIN public.content_assets a ON a.id = b.asset_id
      WHERE b.entity_type = ${entityType}
        AND b.entity_id = ${entityId}
        ${numericSchoolId ? sql`AND (b.school_id = ${numericSchoolId} OR b.school_id IS NULL)` : sql``}
        ${!isStaffOrAdmin ? sql`AND b.purpose <> 'ANSWER_KEY' AND a.asset_type <> 'ANSWER_KEY'` : sql``}
      ORDER BY b.sequence ASC, b.created_at ASC
    `;
  }

  /**
   * Remove a binding.
   */
  static async removeBinding({ schoolId = null, bindingId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [deleted] = await sql`
      DELETE FROM public.content_asset_bindings
      WHERE id = ${bindingId}
        ${numericSchoolId ? sql`AND (school_id = ${numericSchoolId} OR school_id IS NULL)` : sql``}
      RETURNING *
    `;

    return deleted || null;
  }
}

export default ContentBindingService;
