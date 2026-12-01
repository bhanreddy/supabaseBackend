import { AVATAR_BUCKET, ensureAvatarBucket } from './avatarStorage.js';
import { imageStorage } from '../services/images/imageStorageService.js';
import { imageProvider } from '../services/images/imagePolicy.js';

export function principalSignatureObjectPath(schoolId) {
  return `school-assets/${schoolId}/principal-signature.jpg`;
}

export async function uploadPrincipalSignature(schoolId, jpegBuffer) {
  if (imageProvider() !== 'r2') await ensureAvatarBucket();
  const path = principalSignatureObjectPath(schoolId);
  const uploaded = await imageStorage.upload({ bucket: AVATAR_BUCKET, path, schoolId, bytes: jpegBuffer,
    mimeType: 'image/jpeg', upsert: true, cacheControl: '3600' });
  return imageProvider() === 'r2' ? uploaded.url : `${uploaded.url}?v=${Date.now()}`;
}

export async function removePrincipalSignature(schoolId) {
  const path = principalSignatureObjectPath(schoolId);
  return imageStorage.remove({ bucket: AVATAR_BUCKET, paths: [path], schoolId });
}
