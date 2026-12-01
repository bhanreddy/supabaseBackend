import sql from '../../db.js';
import ContentAuthorizationService from './contentAuthorizationService.js';
import ContentVariantService from './contentVariantService.js';
import ContentStorageService from './contentStorageService.js';
import CurriculumAnalyticsEventService from '../analytics/curriculumAnalyticsEventService.js';

/**
 * Content Delivery Service (CONTENT-011, CONTENT-012, Section 24, 25, 28)
 * Issues secure CDN tokens, attaches immutable caching headers, and records download telemetry.
 */
class ContentDeliveryService {
  /**
   * Request authorized access URL / token for an asset variant.
   */
  static async requestAssetAccess({
    schoolId = null,
    assetId,
    user = null,
    intent = 'mobile',
    network = 'standard',
    clientType = 'MOBILE_APP',
    ipAddress = null
  }) {
    // 1. Authorize user access
    const authCheck = await ContentAuthorizationService.canAccessAsset({
      schoolId,
      assetId,
      user,
      action: 'view'
    });

    if (!authCheck.allowed) {
      const err = new Error(authCheck.reason);
      err.code = authCheck.code || 'ACCESS_DENIED';
      err.statusCode = 403;
      throw err;
    }

    const asset = authCheck.asset;

    // 2. Resolve best variant
    const variant = await ContentVariantService.resolveVariant({
      assetId,
      intent,
      network
    });

    if (!variant) {
      const err = new Error('No ready variants found for this asset');
      err.code = 'VARIANT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    // 3. Generate CDN delivery URL
    const isPublic = asset.visibility === 'PUBLIC';
    const deliveryUrl = ContentStorageService.generateDeliveryUrl({
      assetId: asset.id,
      version: asset.version,
      variantType: variant.variant_type,
      filename: asset.original_filename,
      isPublic
    });

    // 4. Determine Cache-Control headers (Section 25 & 28)
    let cacheControl = 'public, max-age=31536000, immutable';
    if (asset.asset_type === 'ANSWER_KEY' || asset.visibility === 'ASSIGNED_STUDENT') {
      // Sensitive/single-student assets must not be cached by shared CDN proxies
      cacheControl = 'private, no-cache, no-store';
    }

    // 5. Record telemetry in content_download_events (Section 36)
    try {
      await sql`
        INSERT INTO public.content_download_events (
          school_id, asset_id, variant_type, user_id, student_id,
          client_type, bytes_downloaded, ip_address, created_at
        ) VALUES (
          ${asset.school_id || Number(schoolId) || 1}, ${asset.id}, ${variant.variant_type},
          ${user?.id || null}, ${user?.student_id || null},
          ${clientType}, ${variant.file_size_bytes}, ${ipAddress}, now()
        )
      `;

      // Instrument analytics backbone event: curriculum.resource_used
      await CurriculumAnalyticsEventService.trackResourceUsed({
        schoolId: asset.school_id || Number(schoolId) || 1,
        resourceId: String(asset.id),
        resourceType: asset.asset_type.toLowerCase(),
        usageAction: 'opened',
        actorId: user?.id || null,
        actorRole: user?.role || 'student',
        durationSeconds: 0,
        completionPercent: 0,
        sourceApp: clientType || 'mobile_app',
        useOutbox: false
      });
    } catch (telemetryErr) {
      console.error('[TELEMETRY NOTICE] Failed to record download/resource_used event:', telemetryErr.message);
    }

    return {
      asset_id: asset.id,
      title: asset.title,
      asset_type: asset.asset_type,
      variant_type: variant.variant_type,
      mime_type: variant.mime_type,
      file_size_bytes: Number(variant.file_size_bytes),
      checksum_sha256: variant.checksum_sha256,
      storage_key: variant.storage_key,
      delivery_url: deliveryUrl,
      cache_control: cacheControl,
      offline_allowed: asset.offline_allowed,
      version: asset.version
    };
  }
}

export default ContentDeliveryService;
