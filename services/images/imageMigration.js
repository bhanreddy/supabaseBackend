import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { detectImageType, imageError, imageHash, PRIVATE_IMAGE_BUCKETS, PUBLIC_IMAGE_BUCKETS } from './imagePolicy.js';

export async function* sourceObjects(db, schoolId) {
  let cursor = '00000000-0000-0000-0000-000000000000';
  while (true) {
    // Trusted operator traversal: source buckets can contain unreferenced files
    // and global objects. Tenant filtering is applied after classification.
    const rows = await db`SELECT o.id,o.bucket_id,o.name,o.metadata,o.updated_at::text AS source_version,b.public
      FROM storage.objects o JOIN storage.buckets b ON b.id=o.bucket_id
      WHERE o.id>${cursor} ORDER BY o.id LIMIT 100`;
    if (!rows.length) return;
    for (const row of rows) {
      const owner = row.bucket_id === 'avatars' && row.name.startsWith('school-assets/') ? row.name.split('/')[1] : row.name.split('/')[0];
      if (schoolId == null || owner === String(schoolId)) yield row;
    }
    cursor = rows.at(-1).id;
  }
}

export function sourceUrl(base, object) {
  return `${new URL(base).origin}/storage/v1/object/${encodeURIComponent(object.bucket_id)}/${object.name.split('/').map(encodeURIComponent).join('/')}`;
}

export function sourceReader({ supabaseUrl, serviceRoleKey, fetchImpl = fetch }) {
  const request = (object, headers = {}) => fetchImpl(sourceUrl(supabaseUrl, object), {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, ...headers },
    redirect: 'error', signal: AbortSignal.timeout(120000), cache: 'no-store',
  });
  const retry = async callback => {
    for (let attempt = 0; ; attempt++) {
      try { return await callback(); } catch (error) {
        if (attempt >= 2 || (error.statusCode >= 400 && error.statusCode < 500 && ![408,429].includes(error.statusCode))) throw error;
        await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  };
  const check = response => {
    if (!response.ok) throw imageError(response.status, `SOURCE_HTTP_${response.status}`, 'Source object could not be read');
  };
  return {
    async inspect(object) {
      return retry(async () => {
        const response = await request(object, { Range: 'bytes=0-8191' }); check(response);
        const chunks = []; let size = 0;
        const reader = response.body.getReader();
        try {
          while (size < 8192) {
            const { done, value } = await reader.read(); if (done) break;
            const part = value.subarray(0, 8192 - size); chunks.push(part); size += part.length;
          }
          const mimeType = detectImageType(Buffer.concat(chunks));
          const imageHint = /^image\//i.test(object.metadata?.mimetype || '') || /\.(?:jpe?g|png|webp|gif|avif|svg|bmp|tiff?|ico|heic|heif)$/i.test(object.name);
          if (!mimeType && imageHint) throw imageError(415, 'IMAGE_SIGNATURE_UNKNOWN', 'Image signature cannot be classified safely');
          return mimeType;
        } finally { await reader.cancel(); }
      });
    },
    async download(object, expectedMime) {
      return retry(async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'schoolims-image-'));
        const file = path.join(directory, 'object');
        try {
          const response = await request(object); check(response);
          const declared = Number(object.metadata?.size);
          const hash = crypto.createHash('sha256'); let size = 0; let prefix = Buffer.alloc(0);
          const meter = new Transform({ transform(chunk, encoding, callback) {
            size += chunk.length;
            if (Number.isFinite(declared) && declared > 0 && size > declared) return callback(imageError(409, 'SOURCE_SIZE_CHANGED', 'Source size changed during copy'));
            hash.update(chunk);
            if (prefix.length < 8192) prefix = Buffer.concat([prefix, chunk.subarray(0, 8192 - prefix.length)]);
            callback(null, chunk);
          } });
          await pipeline(response.body, meter, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
          if (!size || (declared > 0 && size !== declared) || detectImageType(prefix) !== expectedMime) throw imageError(409, 'SOURCE_CHANGED', 'Source image changed during copy');
          return { file, size, checksum: hash.digest('hex'), dispose: () => rm(directory, { recursive: true, force: true }) };
        } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
      });
    },
  };
}

export function classifySource(object, mimeType, schools) {
  const candidate = object.bucket_id === 'avatars' && object.name.startsWith('school-assets/') ? object.name.split('/')[1] : object.name.split('/')[0];
  const schoolId = /^[1-9]\d*$/.test(candidate) && schools.has(Number(candidate)) ? Number(candidate) : null;
  const registered = PRIVATE_IMAGE_BUCKETS.has(object.bucket_id) || PUBLIC_IMAGE_BUCKETS.has(object.bucket_id);
  const visibility = schoolId != null && registered && object.public && !PRIVATE_IMAGE_BUCKETS.has(object.bucket_id) ? 'public' : 'private';
  return { bucket: object.bucket_id, path: object.name, schoolId, visibility, mimeType,
    sourceObjectId: object.id, sourceVersion: object.source_version,
    classification: schoolId == null || !registered ? 'private-review' : 'classified' };
}

export async function verifyDelivery(url, expectedChecksum, expectedSize, fetchImpl = fetch) {
  const response = await fetchImpl(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw imageError(502, 'IMAGE_DELIVERY_FAILED', 'Image delivery verification failed');
  const hash = crypto.createHash('sha256'); let size = 0;
  try {
    for await (const chunk of response.body) { size += chunk.length; if (size > expectedSize) throw imageError(409, 'IMAGE_DELIVERY_SIZE', 'Delivered image exceeds expected size'); hash.update(chunk); }
    if (size !== expectedSize || hash.digest('hex') !== expectedChecksum) throw imageError(409, 'IMAGE_DELIVERY_CHECKSUM', 'Delivered image differs from its source');
  } finally { await response.body?.cancel().catch(() => {}); }
}

export async function verifyCutover(url, config, fetchImpl = fetch) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error('A deployed HTTPS readiness URL is required');
  const response = await fetchImpl(endpoint, { redirect: 'error', signal: AbortSignal.timeout(20000), cache: 'no-store' });
  const health = await response.json();
  if (!response.ok || health.ok !== true || health.image_storage !== 'r2' || health.avatar_storage !== 'r2'
    || health.image_delivery !== config.publicBase) throw imageError(503, 'IMAGE_CUTOVER_NOT_READY', 'Deployed backend has not confirmed R2 image writes');
}

export async function copyImage({ object, meta, reader, store, registry, db, apply = false, avatarStore, runId, delivery = verifyDelivery }) {
  const bytes = await reader.download(object, meta.mimeType);
  try {
    Object.assign(meta, { size: bytes.size, checksum: bytes.checksum });
    // Preserve the deployed canonical avatar format for legacy JPEG profiles.
    const avatar = meta.bucket === 'avatars' && meta.visibility === 'public' && meta.mimeType === 'image/jpeg'
      && meta.size <= 1024 * 1024 && meta.path.match(/^([1-9]\d*)\/([a-f0-9-]{36})\.jpg$/);
    let destination;
    if (avatar && avatarStore) {
      const url = avatarStore.url(meta.schoolId, avatar[2], meta.checksum);
      destination = { url, key: avatarStore.keyForUrl(url, meta.schoolId, avatar[2]) };
    } else destination = store.plan(meta);
    const before = await registry.current(meta.bucket, meta.path, meta.schoolId);
    if (before && before.r2_key !== destination.key && (before.source_object_id !== meta.sourceObjectId
      || before.source_version === meta.sourceVersion)) throw imageError(409, 'IMAGE_NEWER_VERSION', 'Logical image has a newer R2 version');
    const row = await registry.intent(meta, destination, store.config);
    if (['removed','rolled_back'].includes(row.status)) throw imageError(409, 'IMAGE_RETIRED', 'Migration cannot reattach a removed image');
    if (avatar && avatarStore) {
      const { readFile } = await import('node:fs/promises');
      await avatarStore.put(meta.schoolId, avatar[2], await readFile(bytes.file), { version: meta.checksum, legacy: true, sourceObjectId: meta.sourceObjectId });
      if (imageHash(await avatarStore.read(destination.url, meta.schoolId, avatar[2])) !== meta.checksum) throw imageError(409, 'IMAGE_CHECKSUM_MISMATCH', 'Stored avatar differs');
    } else await store.put(meta, bytes.file);
    if (destination.url) await delivery(destination.url, meta.checksum, meta.size);
    await registry.verified(row.id);
    if (apply && meta.classification !== 'private-review') {
      const again = await reader.download(object, meta.mimeType);
      try { if (again.checksum !== meta.checksum) throw imageError(409, 'IMAGE_SOURCE_CHANGED', 'Source changed before cutover'); }
      finally { await again.dispose(); }
      await db.begin(tx => registry.activate(tx, row, before?.id, { runId }));
    }
    return { ...row, ...destination, status: apply && meta.classification !== 'private-review' ? 'active' : 'verified' };
  } finally { await bytes.dispose(); }
}
