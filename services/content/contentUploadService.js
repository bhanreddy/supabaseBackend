import ContentAssetService from './contentAssetService.js';
import ContentStorageService from './contentStorageService.js';

/**
 * Content Upload Service (CONTENT-004, Section 17)
 * Generates secure temporary presigned upload authorizations for direct client-to-R2 uploads.
 * Client never receives raw R2 / cloud credentials.
 */
class ContentUploadService {
  /**
   * Request a new upload session for an asset.
   */
  static async initiateUploadSession({
    schoolId = null,
    title,
    description = null,
    assetType,
    originalFilename,
    mimeType = 'application/octet-stream',
    visibility = 'SCHOOL',
    offlineAllowed = true,
    language = 'en',
    academicYearId = null,
    createdBy = null,
    maxSizeBytes = 100 * 1024 * 1024 // 100MB default
  }) {
    // Fail before creating an orphan UPLOADING row when storage/signing is unavailable.
    ContentStorageService.assertStorageAvailable();
    void ContentStorageService.SIGNING_SECRET;
    // 1. Create initial content asset record in Postgres
    const asset = await ContentAssetService.createAsset({
      schoolId,
      title,
      description,
      assetType,
      originalFilename,
      mimeType,
      visibility,
      offlineAllowed,
      language,
      academicYearId,
      createdBy
    });

    // 2. Generate temporary upload authorization
    const uploadAuth = ContentStorageService.generateUploadAuthorization({
      assetId: asset.id,
      version: asset.version,
      filename: originalFilename,
      contentType: mimeType,
      maxSizeBytes,
      ttlSeconds: 900 // 15 mins
    });

    return {
      asset_id: asset.id,
      version: asset.version,
      status: asset.status,
      storage_key: uploadAuth.storage_key,
      upload_url: uploadAuth.upload_url,
      upload_token: uploadAuth.upload_token,
      expires_at: uploadAuth.expires_at,
      max_size_bytes: uploadAuth.max_size_bytes
    };
  }
}

export default ContentUploadService;
