import sql from '../../db.js';

/**
 * Content Variant Service (Section 12)
 * Resolves the optimal binary representation based on client intent and device/network profile.
 */
class ContentVariantService {
  /**
   * Resolve best variant for an asset based on client intent.
   */
  static async resolveVariant({ assetId, intent = 'mobile', network = 'standard' }) {
    const variants = await sql`
      SELECT * FROM public.content_asset_variants
      WHERE asset_id = ${assetId}
    `;

    if (!variants || variants.length === 0) {
      return null;
    }

    const variantMap = new Map(variants.map(v => [v.variant_type, v]));

    // Intent-based fallback resolution chain
    let selectedType = 'ORIGINAL';

    switch (intent.toLowerCase()) {
      case 'thumbnail':
      case 'thumb':
        selectedType = variantMap.has('THUMBNAIL') ? 'THUMBNAIL'
          : (variantMap.has('PREVIEW') ? 'PREVIEW' : 'ORIGINAL');
        break;

      case 'mobile':
        if (network === 'poor') {
          selectedType = variantMap.has('LOW_BANDWIDTH') ? 'LOW_BANDWIDTH'
            : (variantMap.has('VIDEO_360P') ? 'VIDEO_360P'
              : (variantMap.has('MOBILE') ? 'MOBILE' : 'ORIGINAL'));
        } else {
          selectedType = variantMap.has('MOBILE') ? 'MOBILE'
            : (variantMap.has('VIDEO_480P') ? 'VIDEO_480P' : 'ORIGINAL');
        }
        break;

      case 'tablet':
      case 'desktop':
        selectedType = variantMap.has('DESKTOP') ? 'DESKTOP'
          : (variantMap.has('TABLET') ? 'TABLET'
            : (variantMap.has('VIDEO_720P') ? 'VIDEO_720P' : 'ORIGINAL'));
        break;

      case 'print':
        selectedType = variantMap.has('PRINT') ? 'PRINT' : 'ORIGINAL';
        break;

      case 'low_bandwidth':
        selectedType = variantMap.has('LOW_BANDWIDTH') ? 'LOW_BANDWIDTH'
          : (variantMap.has('VIDEO_360P') ? 'VIDEO_360P'
            : (variantMap.has('MOBILE') ? 'MOBILE' : 'ORIGINAL'));
        break;

      case 'original':
      default:
        selectedType = 'ORIGINAL';
    }

    return variantMap.get(selectedType) || variantMap.get('ORIGINAL') || variants[0];
  }
}

export default ContentVariantService;
