import sql, { supabaseAdmin } from '../../db.js';
import { createImageRegistry } from './imageRegistry.js';
import { createImageObjectStore } from './imageObjectStore.js';
import { imageProvider, imageHash, imageError, assertImageIdentity, detectImageType, PRIVATE_IMAGE_BUCKETS, PUBLIC_IMAGE_BUCKETS } from './imagePolicy.js';

export function createImageStorageService({ db = sql, storage = supabaseAdmin.storage, provider = imageProvider,
  registry = createImageRegistry(db), getStore = createImageObjectStore,
  registryEnabled = () => provider() === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true' } = {}) {
  return {
    async upload({ bucket, path, schoolId, bytes, mimeType, upsert = false, cacheControl = '300' }) {
      assertImageIdentity(bucket, path, schoolId);
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw imageError(400, 'IMAGE_EMPTY', 'Image is empty');
      const detected = detectImageType(bytes);
      const declaredImage = String(mimeType).startsWith('image/');
      const isImage = declaredImage || Boolean(detected);
      if (provider() !== 'r2' || !isImage) {
        const { error } = await storage.from(bucket).upload(path, bytes, { contentType: mimeType, upsert, cacheControl });
        if (error) throw error;
        if (isImage && registryEnabled()) await registry.remove(bucket, path, schoolId);
        const url = PRIVATE_IMAGE_BUCKETS.has(bucket) ? null : storage.from(bucket).getPublicUrl(path).data?.publicUrl;
        if (!PRIVATE_IMAGE_BUCKETS.has(bucket) && !url) throw imageError(502, 'IMAGE_URL_MISSING', 'Storage did not return a usable URL');
        return { storagePath: path, url };
      }
      if (!detected || (declaredImage && detected !== mimeType && !(mimeType === 'image/vnd.microsoft.icon' && detected === 'image/x-icon')))
        throw imageError(415, 'IMAGE_TYPE_MISMATCH', 'Image bytes do not match the declared format');
      if (!PRIVATE_IMAGE_BUCKETS.has(bucket) && !PUBLIC_IMAGE_BUCKETS.has(bucket)) throw imageError(400, 'IMAGE_BUCKET_UNREGISTERED', 'Register image access policy before uploading');
      const before = await registry.current(bucket, path, schoolId);
      if (before && !upsert) throw imageError(409, 'IMAGE_EXISTS', 'Image already exists');
      const store = getStore();
      const meta = { bucket, path, schoolId: Number(schoolId), visibility: PRIVATE_IMAGE_BUCKETS.has(bucket) ? 'private' : 'public',
        checksum: imageHash(bytes), size: bytes.length, mimeType: detected };
      const destination = store.plan(meta);
      const row = await registry.intent(meta, destination, store.config);
      await store.put(meta, bytes);
      await registry.verified(row.id, { reupload: true });
      await db.begin(tx => registry.activate(tx, row, before?.id));
      return { storagePath: path, url: destination.url };
    },
    async signedUrl({ bucket, path, schoolId, expiresIn }) {
      assertImageIdentity(bucket, path, schoolId);
      // Always resolve existing R2 objects, even when future writes are rolled back.
      const row = registryEnabled() ? await registry.current(bucket, path, schoolId) : null;
      if (row) return getStore().sign(row, schoolId, expiresIn);
      const { data, error } = await storage.from(bucket).createSignedUrl(path, expiresIn);
      if (error) throw error;
      if (!data?.signedUrl) throw imageError(502, 'IMAGE_SIGN_FAILED', 'Could not sign attachment');
      return data.signedUrl;
    },
    async remove({ bucket, paths, schoolId }) {
      for (const path of paths.filter(Boolean)) {
        assertImageIdentity(bucket, path, schoolId);
        if (registryEnabled()) await registry.remove(bucket, path, schoolId);
      }
      // No Supabase image deletion during compatibility retention; no R2 byte
      // deletion until a reference-aware reclamation release has been reviewed.
      return { removed: 0, retained: paths.length };
    },
  };
}

// Legacy deployments need no new schema until the feature is enabled. Signing
// checks the registry only once the additive schema is explicitly installed.
export const imageStorage = createImageStorageService();
