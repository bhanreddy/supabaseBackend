import sql from '../../db.js';
import ContentDeliveryService from './contentDeliveryService.js';

/**
 * Content Cache Service (CONTENT-013, CONTENT-014, Section 29, 31, 32, 33)
 * Generates intelligent prefetch manifests for mobile offline access.
 * Categorizes resources by priority (P0: today/remediation, P1: tomorrow, P2: upcoming week)
 * and enforces strict storage limits.
 */
class ContentCacheService {
  static MAX_CACHE_SIZE_BYTES = 1024 * 1024 * 1024; // 1 GB total
  static MAX_DOCUMENT_CACHE_BYTES = 250 * 1024 * 1024; // 250 MB for PDFs & Images
  static MAX_VIDEO_CACHE_BYTES = 750 * 1024 * 1024; // 750 MB for Videos

  /**
   * Generate an intelligent prefetch manifest for a student device.
   */
  static async generatePrefetchManifest({
    schoolId,
    studentId,
    classId = null,
    userRole = 'student'
  }) {
    const numericSchoolId = Number(schoolId);
    const user = { school_id: numericSchoolId, student_id: studentId, class_id: classId, role: userRole };

    // 1. P0: Active Remediation Resources for this student
    const activeRemediations = await sql`
      SELECT ra.id AS assignment_id, ra.competency_id
      FROM public.remediation_assignments ra
      WHERE ra.school_id = ${numericSchoolId}
        AND ra.student_id = ${studentId}
        AND ra.status IN ('ASSIGNED', 'IN_PROGRESS')
    `;

    const candidateAssets = [];

    for (const rem of activeRemediations) {
      const boundAssets = await sql`
        SELECT b.asset_id, b.purpose, 'P0' AS priority, true AS pinned
        FROM public.content_asset_bindings b
        JOIN public.content_assets a ON a.id = b.asset_id
        WHERE b.entity_type IN ('REMEDIATION', 'COMPETENCY')
          AND b.entity_id IN (${rem.assignment_id}, ${rem.competency_id})
          AND a.status = 'PUBLISHED'
          AND a.offline_allowed = true
      `;
      candidateAssets.push(...boundAssets);
    }

    // 2. P1: Class Lesson & Worksheet Resources
    if (classId) {
      const classAssets = await sql`
        SELECT b.asset_id, b.purpose, 'P1' AS priority, false AS pinned
        FROM public.content_asset_bindings b
        JOIN public.content_assets a ON a.id = b.asset_id
        WHERE b.school_id = ${numericSchoolId}
          AND b.purpose <> 'ANSWER_KEY'
          AND a.status = 'PUBLISHED'
          AND a.offline_allowed = true
        LIMIT 10
      `;
      candidateAssets.push(...classAssets);
    }

    // Deduplicate candidate assets
    const uniqueAssetMap = new Map();
    for (const item of candidateAssets) {
      if (!uniqueAssetMap.has(item.asset_id)) {
        uniqueAssetMap.set(item.asset_id, item);
      }
    }

    // 3. Resolve delivery descriptors and compute size budget
    const prefetchItems = [];
    let currentDocBytes = 0;
    let currentVideoBytes = 0;

    for (const [assetId, meta] of uniqueAssetMap.entries()) {
      try {
        const delivery = await ContentDeliveryService.requestAssetAccess({
          schoolId: numericSchoolId,
          assetId,
          user,
          intent: 'mobile',
          network: 'standard'
        });

        const isVideo = delivery.asset_type === 'VIDEO';
        const itemSize = delivery.file_size_bytes;

        // Quota check
        if (isVideo) {
          if (currentVideoBytes + itemSize > this.MAX_VIDEO_CACHE_BYTES) continue;
          currentVideoBytes += itemSize;
        } else {
          if (currentDocBytes + itemSize > this.MAX_DOCUMENT_CACHE_BYTES) continue;
          currentDocBytes += itemSize;
        }

        prefetchItems.push({
          asset_id: delivery.asset_id,
          title: delivery.title,
          asset_type: delivery.asset_type,
          variant_type: delivery.variant_type,
          version: delivery.version,
          priority: meta.priority,
          purpose: meta.purpose,
          pinned: meta.pinned,
          delivery_url: delivery.delivery_url,
          checksum_sha256: delivery.checksum_sha256,
          file_size_bytes: delivery.file_size_bytes,
          mime_type: delivery.mime_type
        });
      } catch (err) {
        // Skip inaccessible assets
        continue;
      }
    }

    return {
      student_id: studentId,
      school_id: numericSchoolId,
      generated_at: new Date().toISOString(),
      total_items: prefetchItems.length,
      total_bytes: currentDocBytes + currentVideoBytes,
      quota_bytes: this.MAX_CACHE_SIZE_BYTES,
      items: prefetchItems
    };
  }
}

export default ContentCacheService;
