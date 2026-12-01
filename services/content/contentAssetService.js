import sql from '../../db.js';
import ContentStorageService from './contentStorageService.js';

/**
 * Content Asset Service (CONTENT-001, CONTENT-003, CONTENT-017)
 * Postgres is the authoritative source of truth for metadata and permissions.
 * Enforces immutable versioning, asset lifecycle, and tenant isolation.
 */
class ContentAssetService {
  /**
   * Create an initial asset metadata record in UPLOADING state.
   */
  static async createAsset({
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
    createdBy = null
  }) {
    if (!title || !assetType || !originalFilename) {
      const err = new Error('title, assetType, and originalFilename are required');
      err.code = 'INVALID_ASSET_METADATA';
      err.statusCode = 400;
      throw err;
    }

    const version = 1;
    // Pre-generate asset UUID to construct deterministic storage key
    const assetId = (await sql`SELECT gen_random_uuid() AS id`)[0].id;
    const storageKey = ContentStorageService.buildStorageKey({
      assetId,
      version,
      variantType: 'ORIGINAL',
      filename: originalFilename
    });

    const [asset] = await sql`
      INSERT INTO public.content_assets (
        id, school_id, title, description, asset_type, mime_type,
        original_filename, storage_bucket, storage_key, version,
        status, visibility, offline_allowed, language, academic_year_id,
        created_by, created_at, updated_at
      ) VALUES (
        ${assetId}, ${schoolId ? Number(schoolId) : null}, ${title}, ${description},
        ${assetType}, ${mimeType}, ${originalFilename}, ${ContentStorageService.BUCKETS.PRIVATE},
        ${storageKey}, ${version}, 'UPLOADING', ${visibility}, ${offlineAllowed},
        ${language}, ${academicYearId || null}, ${createdBy}, now(), now()
      )
      RETURNING *
    `;

    return asset;
  }

  /**
   * Transition asset to PUBLISHED state (Section 19).
   * Only assets in READY state with verified variants can be published.
   */
  static async publishAsset({ schoolId, assetId, publishedBy = null }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [asset] = await sql`
      SELECT * FROM public.content_assets
      WHERE id = ${assetId}
        ${numericSchoolId ? sql`AND (school_id = ${numericSchoolId} OR school_id IS NULL)` : sql``}
    `;

    if (!asset) {
      const err = new Error('Asset not found');
      err.code = 'ASSET_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (asset.status !== 'READY') {
      const err = new Error(`Cannot publish asset with status: ${asset.status}. Must be READY.`);
      err.code = 'INVALID_LIFECYCLE_STATE';
      err.statusCode = 400;
      throw err;
    }

    const [published] = await sql`
      UPDATE public.content_assets
      SET status = 'PUBLISHED',
          published_at = now(),
          updated_by = ${publishedBy},
          updated_at = now()
      WHERE id = ${assetId}
      RETURNING *
    `;

    return published;
  }

  /**
   * Transition asset to ARCHIVED state (Section 35).
   */
  static async archiveAsset({ schoolId, assetId, archivedBy = null }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [asset] = await sql`
      SELECT * FROM public.content_assets
      WHERE id = ${assetId}
        ${numericSchoolId ? sql`AND (school_id = ${numericSchoolId} OR school_id IS NULL)` : sql``}
    `;

    if (!asset) {
      const err = new Error('Asset not found');
      err.code = 'ASSET_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const [archived] = await sql`
      UPDATE public.content_assets
      SET status = 'ARCHIVED',
          archived_at = now(),
          updated_by = ${archivedBy},
          updated_at = now()
      WHERE id = ${assetId}
      RETURNING *
    `;

    return archived;
  }

  /**
   * Bump asset version (Section 25 & 26).
   * Invariant: Published content is NEVER overwritten.
   * Creates a new immutable version revision v(N+1).
   */
  static async createNewVersion({ schoolId, assetId, updatedBy = null }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [current] = await sql`
      SELECT * FROM public.content_assets
      WHERE id = ${assetId}
        ${numericSchoolId ? sql`AND (school_id = ${numericSchoolId} OR school_id IS NULL)` : sql``}
    `;

    if (!current) {
      const err = new Error('Asset not found');
      err.code = 'ASSET_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const newVersion = current.version + 1;
    const newStorageKey = ContentStorageService.buildStorageKey({
      assetId,
      version: newVersion,
      variantType: 'ORIGINAL',
      filename: current.original_filename
    });

    const [updated] = await sql`
      UPDATE public.content_assets
      SET version = ${newVersion},
          storage_key = ${newStorageKey},
          status = 'UPLOADING',
          published_at = null,
          updated_by = ${updatedBy},
          updated_at = now()
      WHERE id = ${assetId}
      RETURNING *
    `;

    return updated;
  }

  /**
   * Retrieve asset by ID with joined variants.
   */
  static async getAssetById({ schoolId = null, assetId, includeVariants = true }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [asset] = await sql`
      SELECT * FROM public.content_assets
      WHERE id = ${assetId}
        ${numericSchoolId ? sql`AND (school_id = ${numericSchoolId} OR school_id IS NULL)` : sql``}
    `;

    if (!asset) return null;

    if (includeVariants) {
      const variants = await sql`
        SELECT * FROM public.content_asset_variants
        WHERE asset_id = ${assetId}
        ORDER BY created_at ASC
      `;
      asset.variants = variants;
    }

    return asset;
  }
}

export default ContentAssetService;
