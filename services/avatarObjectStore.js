import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { r2Configuration } from '../config/r2.js';

export const MAX_AVATAR_BYTES = 100 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const avatarError = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

export function avatarProvider(env = process.env) {
  const provider = env.AVATAR_STORAGE_PROVIDER || 'supabase';
  if (!['supabase', 'r2'].includes(provider)) throw avatarError(503, 'AVATAR_CONFIG_INVALID', 'Invalid avatar storage provider');
  return provider;
}

export function avatarConfiguration(env = process.env) {
  const config = r2Configuration(env);
  if (config.environment === 'restore') throw avatarError(503, 'AVATAR_RESTORE_DISABLED', 'Avatar writes are disabled in restore environments');
  let base;
  try { base = new URL(env.R2_AVATAR_PUBLIC_BASE_URL); } catch { throw avatarError(503, 'AVATAR_DELIVERY_UNCONFIGURED', 'Configure R2_AVATAR_PUBLIC_BASE_URL'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.hostname.endsWith('.r2.cloudflarestorage.com')) {
    throw avatarError(503, 'AVATAR_DELIVERY_INVALID', 'Avatar delivery requires a stable HTTPS delivery URL');
  }
  return { ...config, prefix: `${config.prefix}/avatars`, publicBase: base.href.replace(/\/$/, '') };
}

export function avatarIdentity(schoolId, personId) {
  if (!/^[1-9]\d*$/.test(String(schoolId)) || !UUID.test(String(personId))) throw avatarError(400, 'AVATAR_ID_INVALID', 'Invalid avatar identity');
  return `${schoolId}/${String(personId).toLowerCase()}`;
}

/** Only this project's known avatar bucket is eligible; never fetch arbitrary URLs. */
export function supabaseAvatarPath(ref, schoolId, personId, supabaseUrl) {
  if (typeof ref !== 'string' || !ref) return null;
  const identity = avatarIdentity(schoolId, personId);
  const expected = `${identity}.jpg`;
  if (ref.replace(/^\//, '') === `avatars/${expected}`) return expected;
  try {
    const source = new URL(ref);
    const trusted = new URL(supabaseUrl);
    if (source.origin !== trusted.origin || source.username || source.password) return null;
    return decodeURIComponent(source.pathname) === `/storage/v1/object/public/avatars/${expected}` ? expected : null;
  } catch { return null; }
}

export function createAvatarObjectStore(config = avatarConfiguration(), client) {
  client ||= new S3Client({ region: 'auto', endpoint: config.endpoint, credentials: config.credentials, maxAttempts: 3,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(20000) });
  const relative = (schoolId, personId, version) => {
    if (!/^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(version)) throw avatarError(400, 'AVATAR_VERSION_INVALID', 'Invalid avatar version');
    return `${avatarIdentity(schoolId, personId)}/${version}.jpg`;
  };
  const keyForUrl = (url, schoolId, personId) => {
    if (typeof url !== 'string' || !url.startsWith(`${config.publicBase}/`)) return null;
    const path = url.slice(config.publicBase.length + 1);
    if (!path.startsWith(`${avatarIdentity(schoolId, personId)}/`) || !/^[1-9]\d*\/[a-f0-9-]{36}\/(?:[a-f0-9]{64}|[a-f0-9-]{36})\.jpg$/.test(path)) return null;
    return `${config.prefix}/${path}`;
  };
  const readKey = async (key, maxBytes) => {
    const object = await send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
    const chunks = []; let size = 0;
    try {
      if (object.ContentLength > maxBytes) throw avatarError(413, 'AVATAR_TOO_LARGE', 'Avatar exceeds the read limit');
      for await (const chunk of object.Body) { size += chunk.length; if (size > maxBytes) throw avatarError(413, 'AVATAR_TOO_LARGE', 'Avatar exceeds the read limit'); chunks.push(chunk); }
      return Buffer.concat(chunks);
    } finally { object.Body?.destroy?.(); }
  };
  return {
    config, keyForUrl,
    url(schoolId, personId, version) { return `${config.publicBase}/${relative(schoolId, personId, version)}`; },
    async put(schoolId, personId, bytes, { version = crypto.randomUUID(), legacy = false, sourceObjectId } = {}) {
      const maxBytes = legacy ? 1024 * 1024 : MAX_AVATAR_BYTES;
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes) throw avatarError(413, 'AVATAR_TOO_LARGE', 'Invalid avatar byte size');
      const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
      const path = relative(schoolId, personId, version);
      const key = `${config.prefix}/${path}`;
      try {
        await send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: bytes, ContentType: 'image/jpeg',
          CacheControl: 'public, max-age=300', IfNoneMatch: '*', Metadata: { sha256: checksum, ...(sourceObjectId ? { 'supabase-object-id': sourceObjectId } : {}) },
          ContentMD5: crypto.createHash('md5').update(bytes).digest('base64') }));
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 412) throw error;
        const existing = await readKey(key, maxBytes);
        if (crypto.createHash('sha256').update(existing).digest('hex') !== checksum) throw avatarError(409, 'AVATAR_OBJECT_CONFLICT', 'Avatar version contains different bytes');
      }
      return { url: `${config.publicBase}/${path}`, checksum, size: bytes.length };
    },
    async read(url, schoolId, personId, maxBytes = 1024 * 1024) {
      const key = keyForUrl(url, schoolId, personId);
      if (!key) throw avatarError(400, 'AVATAR_URL_INVALID', 'Avatar URL is outside its tenant');
      return readKey(key, maxBytes);
    },
    async remove(url, schoolId, personId) {
      const key = keyForUrl(url, schoolId, personId);
      if (!key) throw avatarError(400, 'AVATAR_URL_INVALID', 'Avatar URL is outside its tenant');
      await send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },
    async list(continuationToken) {
      return send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: `${config.prefix}/`, MaxKeys: 250, ContinuationToken: continuationToken }));
    },
  };
}
