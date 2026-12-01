import crypto from 'node:crypto';
import sql from '../db.js';
import logger from '../utils/logger.js';
import { uploadAvatar } from '../utils/avatarStorage.js';
import { avatarProvider, avatarError, createAvatarObjectStore } from './avatarObjectStore.js';
import { studentCacheDeleteByPrefix } from '../utils/studentDataCache.js';

/** Update existing materialized contexts, including guardians viewing this child. */
export async function updatePhotoReferences(tx, schoolId, personId, url) {
  await tx`UPDATE user_access_contexts c SET photo_url = ${url}, updated_at = now()
    WHERE c.school_id = ${schoolId} AND (
      (c.student_id IS NOT NULL AND EXISTS (SELECT 1 FROM students s
        WHERE s.id = c.student_id AND s.school_id = ${schoolId} AND s.person_id = ${personId}))
      OR (c.student_id IS NULL AND EXISTS (SELECT 1 FROM users u
        WHERE u.id = c.user_id AND u.school_id = ${schoolId} AND u.person_id = ${personId})))`;
}

export function createProfilePhotoService({ db = sql, provider = avatarProvider, getStore = createAvatarObjectStore, legacyUpload = uploadAvatar, log = logger } = {}) {
  const snapshot = async (schoolId, personId) => {
    const [row] = await db`SELECT photo_url, updated_at::text AS photo_version FROM persons
      WHERE school_id = ${schoolId} AND id = ${personId} AND deleted_at IS NULL`;
    if (!row) throw avatarError(404, 'PROFILE_NOT_FOUND', 'Profile not found');
    return row;
  };
  const enqueue = async (tx, schoolId, personId, url, reason, delaySeconds) => {
    await tx`INSERT INTO avatar_object_cleanup (school_id, person_id, photo_url, reason, due_at)
      VALUES (${schoolId}, ${personId}, ${url}, ${reason}, now() + ${delaySeconds} * interval '1 second')
      ON CONFLICT (photo_url) DO UPDATE SET reason = EXCLUDED.reason, due_at = LEAST(avatar_object_cleanup.due_at, EXCLUDED.due_at)`;
  };
  return {
    async replace(schoolId, personId, bytes) {
      const before = await snapshot(schoolId, personId);
      const r2 = provider() === 'r2' ? getStore() : null;
      let next;
      if (r2) {
        const version = crypto.randomUUID();
        next = r2.url(schoolId, personId, version);
        // Intent recorded before storage writes: a crash cannot leave an untracked object.
        await enqueue(db, schoolId, personId, next, 'unattached-upload', 86400);
        await r2.put(schoolId, personId, bytes, { version });
      } else { next = await legacyUpload(schoolId, personId, bytes); }
      await db.begin(async tx => {
        const [updated] = await tx`UPDATE persons SET photo_url = ${next}, updated_at = now()
          WHERE school_id = ${schoolId} AND id = ${personId} AND deleted_at IS NULL
            AND photo_url IS NOT DISTINCT FROM ${before.photo_url} AND updated_at::text = ${before.photo_version}
          RETURNING id`;
        if (!updated) throw avatarError(409, 'PHOTO_CHANGED', 'Profile photo changed concurrently. Refresh and try again.');
        await updatePhotoReferences(tx, schoolId, personId, next);
        if (r2) {
          await tx`DELETE FROM avatar_object_cleanup WHERE photo_url = ${next} AND school_id = ${schoolId} AND person_id = ${personId}`;
          if (r2.keyForUrl(before.photo_url, schoolId, personId)) await enqueue(tx, schoolId, personId, before.photo_url, 'replaced', 30 * 86400);
        }
      });
      studentCacheDeleteByPrefix(`${schoolId}:`);
      return next;
    },
    async remove(schoolId, personId) {
      await db.begin(async tx => {
        const [before] = await tx`SELECT photo_url FROM persons WHERE school_id = ${schoolId} AND id = ${personId}
          AND deleted_at IS NULL FOR UPDATE`;
        if (!before) throw avatarError(404, 'PROFILE_NOT_FOUND', 'Profile not found');
        await tx`UPDATE persons SET photo_url = NULL, updated_at = now() WHERE school_id = ${schoolId} AND id = ${personId}`;
        await updatePhotoReferences(tx, schoolId, personId, null);
        // Original Supabase files remain available for migration rollback.
        if (provider() === 'r2') {
          const store = getStore();
          if (store.keyForUrl(before.photo_url, schoolId, personId)) await enqueue(tx, schoolId, personId, before.photo_url, 'removed', 0);
        }
      });
      studentCacheDeleteByPrefix(`${schoolId}:`);
    },
    async cleanup(limit = 100) {
      const store = getStore(); let removed = 0; let failed = 0;
      // Lease rows before remote calls; crashes are retried after five minutes.
      const rows = await db.begin(async tx => tx`UPDATE avatar_object_cleanup SET due_at = now() + interval '5 minutes', attempts = attempts + 1
        WHERE id IN (SELECT id FROM avatar_object_cleanup WHERE due_at <= now() ORDER BY due_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        RETURNING *`);
      for (const row of rows) {
        try {
          await db.begin(async tx => {
            // Serialize retirement with writers/migration for this same person.
            // Otherwise a reference could be reattached between checking and deleting.
            await tx`SELECT id FROM persons WHERE school_id = ${row.school_id} AND id = ${row.person_id} FOR UPDATE`;
            const [queued] = await tx`SELECT id FROM avatar_object_cleanup WHERE id = ${row.id} AND school_id = ${row.school_id} FOR UPDATE`;
            if (!queued) return;
            const [refs] = await tx`SELECT EXISTS(SELECT 1 FROM persons WHERE school_id = ${row.school_id} AND photo_url = ${row.photo_url})
              OR EXISTS(SELECT 1 FROM school_stories WHERE school_id = ${row.school_id} AND author_photo_url = ${row.photo_url} AND expires_at > now()) AS referenced`;
            if (refs.referenced) {
              await tx`UPDATE avatar_object_cleanup SET due_at = now() + interval '1 day' WHERE id = ${row.id} AND school_id = ${row.school_id}`;
              return;
            }
            await store.remove(row.photo_url, row.school_id, row.person_id);
            await tx`DELETE FROM avatar_object_cleanup WHERE id = ${row.id} AND school_id = ${row.school_id}`;
            removed++;
          });
        } catch (error) {
          failed++;
          await db`UPDATE avatar_object_cleanup SET last_error = ${String(error.code || error.name).slice(0,100)}, due_at = now() + interval '1 hour'
            WHERE id = ${row.id} AND school_id = ${row.school_id}`;
          log.warn({ event: 'avatar_cleanup_failed', schoolId: row.school_id, cleanupId: row.id, code: error.code || error.name }, 'Avatar cleanup will retry');
        }
      }
      return { removed, failed };
    },
  };
}

export const profilePhotos = createProfilePhotoService();
