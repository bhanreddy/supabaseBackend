import { supabaseAdmin } from '../db.js';
import { MAX_GALLERY_IMAGE_BYTES } from './websiteGalleryImage.js';
import { imageStorage } from '../services/images/imageStorageService.js';
import { imageProvider } from '../services/images/imagePolicy.js';

export const SCHOOL_WEBSITE_BUCKET = 'school-website-assets';

let ensureBucketPromise = null;

export async function ensureSchoolWebsiteBucket() {
  if (ensureBucketPromise) return ensureBucketPromise;

  ensureBucketPromise = (async () => {
    const { data: existing } = await supabaseAdmin.storage.getBucket(SCHOOL_WEBSITE_BUCKET);
    if (existing) return;

    const { error } = await supabaseAdmin.storage.createBucket(SCHOOL_WEBSITE_BUCKET, {
      public: true,
      fileSizeLimit: `${MAX_GALLERY_IMAGE_BYTES}`,
      allowedMimeTypes: ['image/jpeg'],
    });
    if (error && !/already exists/i.test(error.message || '')) throw error;
  })().catch((error) => {
    ensureBucketPromise = null;
    throw error;
  });

  return ensureBucketPromise;
}

export function websiteGalleryObjectPath(schoolId, imageId) {
  return `${schoolId}/gallery/${imageId}.jpg`;
}

export async function uploadWebsiteGalleryImage(schoolId, imageId, jpegBuffer) {
  if (imageProvider() !== 'r2') await ensureSchoolWebsiteBucket();
  const storagePath = websiteGalleryObjectPath(schoolId, imageId);
  const uploaded = await imageStorage.upload({ bucket: SCHOOL_WEBSITE_BUCKET, path: storagePath, schoolId,
    bytes: jpegBuffer, mimeType: 'image/jpeg', cacheControl: '31536000' });
  return { imageUrl: uploaded.url, storagePath };
}

export async function removeWebsiteGalleryImage(storagePath) {
  if (!storagePath) return;
  return imageStorage.remove({ bucket: SCHOOL_WEBSITE_BUCKET, paths: [storagePath], schoolId: storagePath.split('/')[0] });
}
