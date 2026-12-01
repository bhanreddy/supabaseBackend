import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { ensureSchoolWebsiteBucket, SCHOOL_WEBSITE_BUCKET } from '../../utils/websiteGalleryStorage.js';
import logger from '../../utils/logger.js';
import { imageStorage } from '../images/imageStorageService.js';
import { imageProvider } from '../images/imagePolicy.js';

export const MAX_CONTENT_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
export const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Optimize an uploaded image buffer and create a compressed JPEG + a lightweight thumbnail.
 */
export async function processContentImage(buffer, mimeType) {
  if (!buffer || buffer.length === 0) {
    throw new Error('Image buffer is empty.');
  }
  if (buffer.length > MAX_CONTENT_IMAGE_BYTES) {
    throw new Error(`Image exceeds maximum allowed size of ${MAX_CONTENT_IMAGE_BYTES / (1024 * 1024)}MB.`);
  }

  // Full image: max width 1600, quality 82 JPEG
  const fullJpegBuffer = await sharp(buffer)
    .rotate() // auto-orient from EXIF
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, progressive: true })
    .toBuffer();

  // Thumbnail: max width 400, quality 75 JPEG
  const thumbJpegBuffer = await sharp(buffer)
    .rotate()
    .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 75, progressive: true })
    .toBuffer();

  return { fullJpegBuffer, thumbJpegBuffer };
}

/**
 * Upload an image and its thumbnail to Supabase Storage under the school's tenant directory.
 */
export async function uploadContentMedia({ schoolId, buffer, mimeType, caption = null }) {
  if (imageProvider() !== 'r2') await ensureSchoolWebsiteBucket();
  const mediaId = randomUUID();
  const { fullJpegBuffer, thumbJpegBuffer } = await processContentImage(buffer, mimeType);

  const fullStoragePath = `${schoolId}/content/${mediaId}.jpg`;
  const thumbStoragePath = `${schoolId}/content/${mediaId}_thumb.jpg`;

  // Upload full image
  const full = await imageStorage.upload({ bucket: SCHOOL_WEBSITE_BUCKET, path: fullStoragePath, schoolId,
    bytes: fullJpegBuffer, mimeType: 'image/jpeg', cacheControl: '31536000' });

  // Upload thumbnail
  let thumbnailUrl = full.url;
  try {
    const thumb = await imageStorage.upload({ bucket: SCHOOL_WEBSITE_BUCKET, path: thumbStoragePath, schoolId,
      bytes: thumbJpegBuffer, mimeType: 'image/jpeg', cacheControl: '31536000' });
    thumbnailUrl = thumb.url;
  } catch (err) { logger.warn({ code: err.code, schoolId }, 'Thumbnail unavailable; returning full image'); }

  return {
    mediaId,
    url: full.url,
    storagePath: fullStoragePath,
    thumbnailUrl,
    caption,
  };
}

/**
 * Delete a media file and its thumbnail from Supabase Storage.
 */
export async function deleteContentMedia(storagePath) {
  if (!storagePath) return;
  try {
    await ensureSchoolWebsiteBucket();
    const thumbPath = storagePath.replace(/\.jpg$/, '_thumb.jpg');
    await imageStorage.remove({ bucket: SCHOOL_WEBSITE_BUCKET, paths: [storagePath, thumbPath], schoolId: storagePath.split('/')[0] });
  } catch (err) {
    logger.warn({ err: err.message, storagePath }, 'Error removing content media from storage');
  }
}
