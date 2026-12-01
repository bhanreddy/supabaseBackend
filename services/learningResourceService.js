import crypto from 'node:crypto';
import sql from '../db.js';

/**
 * Learning Resources Service
 * Implements Sections 12 & 13: Resources & Attachments
 */
class LearningResourceService {
  /**
   * Create resource metadata record.
   */
  static async createResourceMetadata({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      title,
      description = null,
      resource_type,
      storage_provider = 'supabase',
      object_key = null,
      external_url = null,
      mime_type = null,
      size_bytes = null,
      checksum = null,
      metadata = {}
    } = data;

    const [resource] = await sql`
      INSERT INTO public.learning_resources (
        school_id, curriculum_id, title, description, resource_type,
        storage_provider, object_key, external_url, mime_type,
        size_bytes, checksum, upload_status, metadata, version, created_by
      ) VALUES (
        ${numericSchoolId}, ${curriculumId}, ${title}, ${description}, ${resource_type},
        ${storage_provider}, ${object_key}, ${external_url}, ${mime_type},
        ${size_bytes ? BigInt(size_bytes) : null}, ${checksum}, 'pending',
        ${sql.json(metadata)}, 1, ${userId || null}
      )
      RETURNING *
    `;

    return resource;
  }

  /**
   * Generate direct upload signed URL.
   */
  static async generateUploadUrl({ schoolId, filename, mime_type, size_bytes }) {
    const resourceId = crypto.randomUUID();
    const objectKey = `schools/${schoolId || 'global'}/curriculum/${resourceId}-${encodeURIComponent(filename)}`;

    // Generate signed upload URL (in test / dev, provides direct storage endpoint with token)
    const baseUrl = process.env.SUPABASE_URL || 'https://storage.schoolims.local';
    const uploadUrl = `${baseUrl}/storage/v1/upload/res/${resourceId}?token=${crypto.randomBytes(16).toString('hex')}`;

    return {
      resource_id: resourceId,
      upload_url: uploadUrl,
      object_key: objectKey,
      expires_in: 600
    };
  }

  /**
   * Confirm direct upload completion.
   */
  static async confirmUpload({ schoolId, resourceId }) {
    const [updated] = await sql`
      UPDATE public.learning_resources
      SET upload_status = 'ready',
          updated_at = now()
      WHERE id = ${resourceId}
      RETURNING *
    `;

    if (!updated) {
      const err = new Error('Resource not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    return updated;
  }

  /**
   * Attach resource to any curriculum entity.
   */
  static async attachResource({ schoolId, resourceId, entity_type, entity_id, purpose = 'student_material', sequence = 1 }) {
    // Verify resource exists
    const [resource] = await sql`
      SELECT id FROM public.learning_resources WHERE id = ${resourceId} AND deleted_at IS NULL
    `;

    if (!resource) {
      const err = new Error('Resource not found');
      err.code = 'BROKEN_RESOURCE_REFERENCE';
      err.statusCode = 404;
      throw err;
    }

    const [attachment] = await sql`
      INSERT INTO public.resource_attachments (
        resource_id, entity_type, entity_id, purpose, sequence
      ) VALUES (
        ${resourceId}, ${entity_type}, ${entity_id}, ${purpose}, ${Number(sequence)}
      )
      RETURNING *
    `;

    return attachment;
  }
}

export default LearningResourceService;
