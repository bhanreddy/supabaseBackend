import crypto from 'node:crypto';
import { imageError, assertImageIdentity } from './imagePolicy.js';

export function createImageRegistry(db) {
  const current = async (bucket, path, schoolId) => {
    assertImageIdentity(bucket, path, schoolId, { unassigned: true });
    const [row] = await db`SELECT * FROM image_storage_objects WHERE logical_bucket=${bucket} AND logical_path=${path}
      AND school_id IS NOT DISTINCT FROM ${schoolId == null ? null : Number(schoolId)} AND status='active'`;
    return row || null;
  };
  return {
    current,
    async intent(meta, destination, config) {
      assertImageIdentity(meta.bucket, meta.path, meta.schoolId, { unassigned: true });
      const [row] = await db`INSERT INTO image_storage_objects
        (id,school_id,logical_bucket,logical_path,source_object_id,source_version,r2_bucket,r2_key,public_url,checksum,size_bytes,mime_type,visibility)
        VALUES (${crypto.randomUUID()},${meta.schoolId},${meta.bucket},${meta.path},${meta.sourceObjectId || null},${meta.sourceVersion || null},
          ${config.bucket},${destination.key},${destination.url},${meta.checksum},${meta.size},${meta.mimeType},${meta.visibility})
        ON CONFLICT(r2_key) DO UPDATE SET updated_at=image_storage_objects.updated_at RETURNING *`;
      if (row.checksum !== meta.checksum || row.logical_bucket !== meta.bucket || row.logical_path !== meta.path
        || Number(row.school_id) !== Number(meta.schoolId) || row.r2_bucket !== config.bucket) throw imageError(409, 'IMAGE_REGISTRY_CONFLICT', 'Image registry identity differs');
      return row;
    },
    async verified(id, { reupload = false } = {}) {
      await db`UPDATE image_storage_objects SET status='verified',updated_at=now() WHERE id=${id}
        AND (status='pending' OR (${reupload} AND status IN ('removed','rolled_back')))`;
    },
    async activate(tx, row, expectedId, { runId = null } = {}) {
      // Transaction advisory lock also serializes the initially absent pointer.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${row.logical_bucket}/${row.logical_path}`}, 711161))`;
      const [active] = await tx`SELECT id FROM image_storage_objects WHERE logical_bucket=${row.logical_bucket} AND logical_path=${row.logical_path}
        AND school_id IS NOT DISTINCT FROM ${row.school_id} AND status='active' FOR UPDATE`;
      if (active?.id === row.id) return;
      if ((active?.id || null) !== (expectedId || null)) throw imageError(409, 'IMAGE_CHANGED', 'Image changed concurrently');
      await tx`UPDATE image_storage_objects SET status='retired',updated_at=now() WHERE logical_bucket=${row.logical_bucket}
        AND logical_path=${row.logical_path} AND school_id IS NOT DISTINCT FROM ${row.school_id} AND status='active'`;
      const [updated] = await tx`UPDATE image_storage_objects SET status='active',migration_run_id=${runId},updated_at=now() WHERE id=${row.id}
        AND school_id IS NOT DISTINCT FROM ${row.school_id} AND status IN ('verified','retired') RETURNING id`;
      if (!updated) throw imageError(409, 'IMAGE_NOT_VERIFIED', 'Only verified image versions can become active');
    },
    async remove(bucket, path, schoolId) {
      assertImageIdentity(bucket, path, schoolId);
      // Retain bytes and history. Source retirement and R2 reclamation are separate releases.
      await db.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${bucket}/${path}`}, 711161))`;
        await tx`UPDATE image_storage_objects SET status='removed',updated_at=now() WHERE logical_bucket=${bucket}
          AND logical_path=${path} AND school_id=${Number(schoolId)} AND status IN ('active','pending','verified')`;
      });
    },
  };
}
