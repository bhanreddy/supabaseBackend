import { randomUUID } from 'crypto';
import sql, { supabaseAdmin } from '../db.js';
import config from '../config/env.js';
import { sendSuccess } from './apiResponse.js';
import {
  DIARY_ATTACHMENTS_BUCKET, privateDiaryAttachmentsEnabled,
  schoolDiaryMediaPath, canonicalDiaryMediaReference,
} from './diaryStoragePath.js';
import { imageStorage } from '../services/images/imageStorageService.js';
import { imageProvider } from '../services/images/imagePolicy.js';

export { DIARY_ATTACHMENTS_BUCKET };
const MAX_STORED_BYTES = 8 * 1024 * 1024;

let ensureBucketPromise = null;

export async function ensureDiaryAttachmentsBucket() {
  if (ensureBucketPromise) return ensureBucketPromise;

  ensureBucketPromise = (async () => {
    const { data: existing } = await supabaseAdmin.storage.getBucket(DIARY_ATTACHMENTS_BUCKET);
    if (existing) {
      if (privateDiaryAttachmentsEnabled() && existing.public !== false) {
        throw new Error('Private diary delivery requires a private Supabase bucket');
      }
      return;
    }

    const { error } = await supabaseAdmin.storage.createBucket(DIARY_ATTACHMENTS_BUCKET, {
      public: !privateDiaryAttachmentsEnabled(),
      fileSizeLimit: `${MAX_STORED_BYTES}`,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'audio/mp4', 'audio/mpeg', 'audio/webm', 'audio/wav', 'audio/x-m4a'],
    });
    if (error && !/already exists/i.test(error.message || '')) throw error;
    if (error && privateDiaryAttachmentsEnabled()) {
      const { data } = await supabaseAdmin.storage.getBucket(DIARY_ATTACHMENTS_BUCKET);
      if (data?.public !== false) throw new Error('Private diary delivery requires a private Supabase bucket');
    }
  })().catch((error) => {
    ensureBucketPromise = null;
    throw error;
  });

  return ensureBucketPromise;
}

export function diaryAttachmentPath(schoolId, kind, id, ext) {
  return `${schoolId}/${kind}/${id}.${ext}`;
}

export async function uploadDiaryAttachment({ schoolId, uploadedBy, buffer, mimeType, kind = 'photos' }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Diary attachment is empty');
  }
  if (buffer.length > MAX_STORED_BYTES) {
    throw new Error('Diary attachment exceeds the 8 MB storage limit');
  }

  const id = randomUUID();
  const ext = extensionForMime(mimeType);
  const storagePath = diaryAttachmentPath(schoolId, kind, id, ext);
  if (privateDiaryAttachmentsEnabled()) {
    if (!uploadedBy) throw new Error('Private diary uploads require an actor');
    await ensureDiaryAttachmentsBucket();
    const { error } = await supabaseAdmin.storage.from(DIARY_ATTACHMENTS_BUCKET)
      .upload(storagePath, buffer, { contentType: mimeType, cacheControl: '0' });
    if (error) throw error;
    await sql`
      INSERT INTO public.diary_attachment_uploads (school_id, storage_path, uploaded_by)
      VALUES (${schoolId}, ${storagePath}, ${uploadedBy})
    `;
    return { url: canonicalDiaryMediaReference(storagePath, config.supabase.url), storagePath, id };
  }

  if (imageProvider() !== 'r2' || !String(mimeType).startsWith('image/')) await ensureDiaryAttachmentsBucket();
  const uploaded = await imageStorage.upload({ bucket: DIARY_ATTACHMENTS_BUCKET, path: storagePath, schoolId,
    bytes: buffer, mimeType: mimeType || 'application/octet-stream', cacheControl: '31536000' });
  return { url: uploaded.url, storagePath, id };
}

/** Resolve submitted references as data, even when their previous read URL expired. */
export async function ownedDiaryAttachments(req, references, currentAttachments = []) {
  if (!privateDiaryAttachmentsEnabled() || references == null || references.length === 0) return references;
  const schoolId = req.schoolId;
  const actorId = req.user?.internal_id;
  const paths = references.map(ref => schoolDiaryMediaPath(ref, schoolId, config.supabase.url));
  if (!actorId || paths.some(path => !path)) return null;
  const canonical = paths.map(path => canonicalDiaryMediaReference(path, config.supabase.url));
  const [registered, known] = await Promise.all([
    sql`
      SELECT storage_path FROM public.diary_attachment_uploads
      WHERE school_id = ${schoolId} AND uploaded_by = ${actorId} AND storage_path = ANY(${paths}::text[])
    `,
    sql`
      SELECT attachment.url FROM diary_entries d
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(d.attachments) = 'array' THEN d.attachments ELSE '[]'::jsonb END
      ) AS attachment(url)
      WHERE d.school_id = ${schoolId} AND d.created_by = ${actorId} AND d.deleted_at IS NULL
        AND attachment.url = ANY(${[...references, ...canonical]}::text[])
      UNION
      SELECT media.url FROM class_diary_uploads u
      CROSS JOIN LATERAL (VALUES (u.image_url), (u.source_image_url)) AS media(url)
      WHERE u.school_id = ${schoolId} AND u.created_by = ${actorId}
        AND media.url = ANY(${[...references, ...canonical]}::text[])
    `,
  ]);
  const allowed = new Set(registered.map(row => row.storage_path));
  for (const ref of Array.isArray(currentAttachments) ? currentAttachments : []) {
    allowed.add(schoolDiaryMediaPath(typeof ref === 'string' ? ref : ref?.url, schoolId, config.supabase.url));
  }
  for (const row of known) allowed.add(schoolDiaryMediaPath(row.url, schoolId, config.supabase.url));
  return paths.every(path => allowed.has(path)) ? canonical : null;
}

const MEDIA_KEYS = new Set(['attachments', 'image_url', 'source_image_url', 'audio_url']);
const CONTAINER_KEYS = new Set(['entry', 'entries', 'results', 'preview', 'upload', 'recent_entries', 'existing_entries', 'recent']);

function visitDiaryMedia(data, replace) {
  if (Array.isArray(data)) return data.map(item => visitDiaryMedia(item, replace));
  if (!data || typeof data !== 'object' || data instanceof Date) return data;

  return Object.fromEntries(Object.entries(data).map(([key, value]) => {
    if (CONTAINER_KEYS.has(key)) return [key, visitDiaryMedia(value, replace)];
    if (!MEDIA_KEYS.has(key) || value == null || value === '') return [key, value];
    if (key === 'attachments' && Array.isArray(value)) {
      return [key, value.map(item => typeof item === 'string'
        ? replace(item) : { ...item, url: replace(item?.url) })
        .filter(item => typeof item === 'string' ? item : item.url)];
    }
    if (key === 'attachments' && typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
          return [key, JSON.stringify(visitDiaryMedia({ attachments: parsed }, replace).attachments)];
        }
      } catch {}
    }
    return [key, replace(value)];
  }));
}

/** Call after the handler has enforced the item's current class or author scope. */
export async function sendDiarySuccess(req, res, data, status = 200) {
  if (!privateDiaryAttachmentsEnabled()) return sendSuccess(res, req.schoolId, data, status);
  const paths = new Set();
  const resolve = ref => schoolDiaryMediaPath(ref, req.schoolId, config.supabase.url);
  visitDiaryMedia(data, ref => {
    const path = resolve(ref);
    if (path) paths.add(path);
    return ref;
  });
  if (!paths.size) return sendSuccess(res, req.schoolId, visitDiaryMedia(data, () => null), status);

  await ensureDiaryAttachmentsBucket();
  const bucket = supabaseAdmin.storage.from(DIARY_ATTACHMENTS_BUCKET);
  const urls = new Map();
  const refs = [...paths];
  for (let offset = 0; offset < refs.length; offset += 100) {
    const { data: signed, error } = await bucket.createSignedUrls(refs.slice(offset, offset + 100), 15 * 60);
    if (error) throw error;
    for (const item of signed || []) {
      if (!item.error && resolve(item.signedUrl) === item.path && paths.has(item.path)) {
        urls.set(item.path, item.signedUrl);
      }
    }
  }
  if (urls.size !== paths.size) throw Object.assign(new Error('A private diary attachment is unavailable'), { status: 503 });
  res.set('Cache-Control', 'private, no-store');
  return sendSuccess(res, req.schoolId, visitDiaryMedia(data, ref => urls.get(resolve(ref)) || null), status);
}

export async function readDiaryAttachment(schoolId, url) {
  const path = schoolDiaryMediaPath(url, schoolId, config.supabase.url);
  if (!path) throw new Error('Invalid diary attachment');
  if (privateDiaryAttachmentsEnabled()) {
    await ensureDiaryAttachmentsBucket();
    const { data, error } = await supabaseAdmin.storage.from(DIARY_ATTACHMENTS_BUCKET).download(path);
    if (error || !data) throw new Error('Diary download failed');
    return Buffer.from(await data.arrayBuffer());
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Diary download failed');
  return Buffer.from(await response.arrayBuffer());
}

export async function supabaseRemovePaths(paths) {
  const list = (paths || []).filter((item) => typeof item === 'string' && item.trim());
  if (list.length === 0) return { removed: 0 };
  const images = list.filter(path => /\.(?:jpe?g|png|webp|gif|avif|svg|heic|heif|bmp|tiff?|ico)$/i.test(path));
  for (const path of images) await imageStorage.remove({ bucket: DIARY_ATTACHMENTS_BUCKET, paths: [path], schoolId: path.split('/')[0] });
  const other = list.filter(path => !images.includes(path));
  if (other.length) {
    await ensureDiaryAttachmentsBucket();
    const { error } = await supabaseAdmin.storage.from(DIARY_ATTACHMENTS_BUCKET).remove(other);
    if (error) throw error;
  }
  return { removed: other.length, retained: images.length };
}

function extensionForMime(mimeType) {
  const mime = String(mimeType || '').toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
  return 'jpg';
}
