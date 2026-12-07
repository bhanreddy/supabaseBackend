import { parseImageDeliveryUrl } from '../services/images/imagePolicy.js';

export const DIARY_ATTACHMENTS_BUCKET = 'diary-attachments';

export const privateDiaryAttachmentsEnabled = () => process.env.DIARY_PRIVATE_ATTACHMENTS === 'true';

const DIARY_MEDIA_PATH = /^[1-9]\d*\/(?:photos|class-diary|audio)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp|mp3|mp4|mpeg|m4a|webm|wav)$/i;

export function schoolDiaryMediaPath(url, schoolId, supabaseUrl) {
  if (typeof url !== 'string' || !schoolId || !supabaseUrl) return null;
  const r2 = parseImageDeliveryUrl(url, DIARY_ATTACHMENTS_BUCKET, schoolId);
  if (r2) return DIARY_MEDIA_PATH.test(r2.path) ? r2.path : null;

  try {
    const parsed = new URL(url);
    if (parsed.origin !== new URL(supabaseUrl).origin || parsed.username || parsed.password || parsed.hash) return null;
    const modes = privateDiaryAttachmentsEnabled() ? ['public', 'sign'] : ['public'];
    for (const mode of modes) {
      const prefix = `/storage/v1/object/${mode}/${DIARY_ATTACHMENTS_BUCKET}/`;
      if (!parsed.pathname.startsWith(prefix)) continue;
      const path = decodeURIComponent(parsed.pathname.slice(prefix.length));
      if (path.startsWith(`${schoolId}/`) && DIARY_MEDIA_PATH.test(path)) return path;
    }
  } catch {}
  return null;
}

/** Accept only this project's uploaded image paths when a client publishes a diary. */
export function isSchoolDiaryImageUrl(url, schoolId, supabaseUrl) {
  const path = schoolDiaryMediaPath(url, schoolId, supabaseUrl);
  return Boolean(path && /\/(?:photos|class-diary)\/[^/]+\.(?:jpg|jpeg|png|webp)$/i.test(path));
}

export function canonicalDiaryMediaReference(path, supabaseUrl) {
  return new URL(`/storage/v1/object/public/${DIARY_ATTACHMENTS_BUCKET}/${path}`, supabaseUrl).href;
}

export function diaryStoragePathFromUrl(url, bucket = DIARY_ATTACHMENTS_BUCKET) {
  const r2 = parseImageDeliveryUrl(url, bucket);
  if (r2) return r2.path;
  const text = String(url || '');
  const marker = `/object/public/${bucket}/`;
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  try {
    return decodeURIComponent(text.slice(idx + marker.length).split('?')[0]);
  } catch {
    return text.slice(idx + marker.length).split('?')[0];
  }
}
