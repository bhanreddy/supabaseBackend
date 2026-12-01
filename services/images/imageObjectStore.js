import { createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { imageConfiguration, imageError, imageKey, imageDeliveryUrl } from './imagePolicy.js';

export function createImageObjectStore(config = imageConfiguration(), client) {
  client ||= new S3Client({ region: 'auto', endpoint: config.endpoint, credentials: config.credentials, maxAttempts: 3, forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const assertKey = key => {
    const tail = key?.slice(config.imagePrefix.length + 1);
    if (!key?.startsWith(`${config.imagePrefix}/`) || !/^(public|private)\/([1-9]\d*|unassigned)\/[a-zA-Z0-9_-]+\/[a-f0-9]{64}\/[a-f0-9]{64}\.[a-z]+$/.test(tail)
      || tail.startsWith('public/unassigned/')) throw imageError(403, 'IMAGE_KEY_INVALID', 'Image key is outside this environment');
  };
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(120000) });
  const checksum = async (key, size) => {
    assertKey(key);
    const object = await send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
    const hash = crypto.createHash('sha256'); let length = 0;
    try {
      if (object.ContentLength != null && Number(object.ContentLength) !== size) throw imageError(409, 'IMAGE_SIZE_MISMATCH', 'Image size differs');
      for await (const part of object.Body) { length += part.length; if (length > size) throw imageError(409, 'IMAGE_SIZE_MISMATCH', 'Image exceeds declared size'); hash.update(part); }
      if (length !== size) throw imageError(409, 'IMAGE_SIZE_MISMATCH', 'Image size differs');
      return hash.digest('hex');
    } finally { object.Body?.destroy?.(); }
  };
  return {
    config, checksum,
    plan(meta) { const key = imageKey(config, meta); return { key, url: meta.visibility === 'public' ? imageDeliveryUrl(config, key, meta.path) : null }; },
    async put(meta, source) {
      const { key, url } = this.plan(meta);
      const body = typeof source === 'string' ? createReadStream(source) : source;
      try {
        await send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentLength: meta.size,
          ContentType: meta.mimeType, CacheControl: meta.visibility === 'public' ? 'public, max-age=300' : 'private, no-store',
          IfNoneMatch: '*', Metadata: { sha256: meta.checksum, ...(meta.sourceObjectId ? { 'supabase-object-id': meta.sourceObjectId } : {}) } }));
      } catch (error) { if (error.$metadata?.httpStatusCode !== 412) throw error; }
      finally { if (typeof source === 'string') body.destroy(); }
      if (await checksum(key, meta.size) !== meta.checksum) throw imageError(409, 'IMAGE_CHECKSUM_MISMATCH', 'Stored image checksum differs');
      return { key, url };
    },
    async sign(row, schoolId, expiresIn) {
      if (!schoolId || Number(row.school_id) !== Number(schoolId) || row.visibility !== 'private' || row.status !== 'active'
        || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600) throw imageError(403, 'IMAGE_ACCESS_DENIED', 'Image access denied');
      assertKey(row.r2_key);
      const expected = imageKey(config, { bucket: row.logical_bucket, path: row.logical_path, schoolId: Number(schoolId),
        visibility: 'private', checksum: row.checksum, mimeType: row.mime_type });
      if (row.r2_bucket !== config.bucket || row.r2_key !== expected) throw imageError(403, 'IMAGE_ACCESS_DENIED', 'Image identity does not match its storage key');
      return getSignedUrl(client, new GetObjectCommand({ Bucket: config.bucket, Key: row.r2_key,
        ResponseContentType: row.mime_type, ResponseCacheControl: 'private, no-store',
        ResponseContentDisposition: 'attachment' }), { expiresIn });
    },
  };
}
