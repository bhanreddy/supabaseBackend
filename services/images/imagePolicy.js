import crypto from 'node:crypto';
import { r2Configuration } from '../../config/r2.js';

export const imageError = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, status: statusCode, code });
export const imageHash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export const IMAGE_TYPES = Object.freeze({
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/tiff': 'tif',
  'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico', 'image/heic': 'heic', 'image/heif': 'heif',
});
export const PRIVATE_IMAGE_BUCKETS = new Set(['admission-documents', 'anecdote-evidence']);
export const PUBLIC_IMAGE_BUCKETS = new Set(['avatars', 'school-website-assets', 'diary-attachments']);

export function imageProvider(env = process.env) {
  const provider = env.IMAGE_STORAGE_PROVIDER || 'supabase';
  if (!['supabase', 'r2'].includes(provider)) throw imageError(503, 'IMAGE_CONFIG_INVALID', 'Invalid image storage provider');
  return provider;
}

export function imageConfiguration(env = process.env) {
  const config = r2Configuration(env);
  if (config.environment === 'restore') throw imageError(503, 'IMAGE_RESTORE_DISABLED', 'Image writes are disabled in restore environments');
  let base;
  try { base = new URL(env.R2_IMAGE_PUBLIC_BASE_URL || env.R2_AVATAR_PUBLIC_BASE_URL); } catch {
    throw imageError(503, 'IMAGE_DELIVERY_UNCONFIGURED', 'Configure the image delivery URL');
  }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/'
    || base.hostname.endsWith('.r2.cloudflarestorage.com') || base.hostname.endsWith('.r2.dev')) {
    throw imageError(503, 'IMAGE_DELIVERY_INVALID', 'Images require a stable HTTPS Worker origin');
  }
  return { ...config, publicBase: base.origin, imagePrefix: `${config.prefix}/images` };
}

export function assertImageIdentity(bucket, path, schoolId, { unassigned = false } = {}) {
  if (typeof bucket !== 'string' || !bucket || bucket.length > 255 || /[\/\\\0]/.test(bucket) || typeof path !== 'string' || !path
    || path.includes('\\') || path.includes('\0') || path.split('/').some(p => !p || p === '.' || p === '..')) {
    throw imageError(400, 'IMAGE_PATH_INVALID', 'Invalid logical image path');
  }
  if (unassigned && schoolId == null) return;
  if (!/^[1-9]\d*$/.test(String(schoolId))) throw imageError(403, 'IMAGE_TENANT_INVALID', 'A verified school is required');
  const owner = bucket === 'avatars' && path.startsWith('school-assets/') ? path.split('/')[1] : path.split('/')[0];
  if (owner !== String(schoolId)) throw imageError(403, 'IMAGE_TENANT_MISMATCH', 'Image path belongs to another school');
}

export function imageKey(config, { bucket, path, schoolId, visibility, checksum, mimeType }) {
  assertImageIdentity(bucket, path, schoolId, { unassigned: true });
  if (!['public', 'private'].includes(visibility) || !/^[a-f0-9]{64}$/.test(checksum) || !IMAGE_TYPES[mimeType]
    || (visibility === 'public' && schoolId == null)) throw imageError(400, 'IMAGE_METADATA_INVALID', 'Invalid image metadata');
  const safeBucket = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(bucket) ? bucket : `bucket-${imageHash(bucket)}`;
  return `${config.imagePrefix}/${visibility}/${schoolId ?? 'unassigned'}/${safeBucket}/${imageHash(path)}/${checksum}.${IMAGE_TYPES[mimeType]}`;
}

export function publicImageUrl(config, key) {
  if (!key.startsWith(`${config.imagePrefix}/public/`)) throw imageError(403, 'IMAGE_PRIVATE', 'Private images require authorization');
  return `${config.publicBase}/images/${key.slice(config.imagePrefix.length + 1)}`;
}

// URL paths carry the original logical path as well as hashes so old validators and
// retention jobs can resolve it without guessing or an extra database round trip.
export function imageDeliveryUrl(config, key, logicalPath) {
  const url = new URL(publicImageUrl(config, key));
  url.searchParams.set('path', logicalPath);
  return url.href;
}

export function parseImageDeliveryUrl(ref, bucket, schoolId, env = process.env) {
  try {
    const base = new URL(env.R2_IMAGE_PUBLIC_BASE_URL || env.R2_AVATAR_PUBLIC_BASE_URL);
    const url = new URL(ref);
    const match = url.pathname.match(/^\/images\/public\/([1-9]\d*)\/([a-zA-Z0-9_-]+)\/([a-f0-9]{64})\/[a-f0-9]{64}\.(?:jpg|png|webp|gif|avif|svg|bmp|tif|ico|heic|heif)$/);
    const path = url.searchParams.get('path');
    if (url.origin !== base.origin || url.username || url.password || url.hash || !match || match[2] !== bucket || !path
      || (schoolId != null && match[1] !== String(schoolId)) || imageHash(path) !== match[3]) return null;
    assertImageIdentity(bucket, path, match[1]);
    return { path, schoolId: Number(match[1]) };
  } catch { return null; }
}

export function detectImageType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.subarray(0, 2).toString() === 'BM') return 'image/bmp';
  if (['49492a00', '4d4d002a'].includes(bytes.subarray(0, 4).toString('hex'))) return 'image/tiff';
  if (bytes.subarray(0, 4).toString('hex') === '00000100') return 'image/x-icon';
  if (bytes.subarray(4, 8).toString() === 'ftyp') {
    const brands = bytes.subarray(8, 64).toString('ascii');
    if (/avif|avis/.test(brands)) return 'image/avif';
    if (/heic|heix|hevc|hevx/.test(brands)) return 'image/heic';
    if (/mif1|msf1/.test(brands)) return 'image/heif';
  }
  if (/^(?:\uFEFF)?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*)*<svg[\s>]/i.test(bytes.subarray(0, 8192).toString('utf8'))) return 'image/svg+xml';
  return null;
}
