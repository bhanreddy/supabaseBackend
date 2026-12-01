import sharp from 'sharp';
import ContentStorageService from '../contentStorageService.js';

/**
 * Image Processor (CONTENT-006, Section 11)
 * Validates real image file signatures, extracts dimensions,
 * and generates high-efficiency WebP/AVIF variants for mobile, tablet, and thumbnails.
 */
class ImageProcessor {
  /**
   * Verify file magic bytes.
   */
  static validateImageSignature(buffer) {
    if (!buffer || buffer.length < 4) return { valid: false, reason: 'FILE_TOO_SMALL' };

    // JPEG: FF D8 FF
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
      return { valid: true, mime: 'image/jpeg', format: 'jpeg' };
    }
    // PNG: 89 50 4E 47
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
      return { valid: true, mime: 'image/png', format: 'png' };
    }
    // WebP: RIFF ... WEBP
    if (buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP') {
      return { valid: true, mime: 'image/webp', format: 'webp' };
    }
    // GIF: GIF8
    if (buffer.toString('ascii', 0, 4) === 'GIF8') {
      return { valid: true, mime: 'image/gif', format: 'gif' };
    }

    return { valid: false, reason: 'INVALID_IMAGE_SIGNATURE' };
  }

  /**
   * Process source image buffer and generate optimized variants.
   */
  static async processImage({ assetId, version = 1, buffer, originalFilename }) {
    const sigCheck = this.validateImageSignature(buffer);
    if (!sigCheck.valid) {
      const err = new Error(`Image signature validation failed: ${sigCheck.reason}`);
      err.code = 'INVALID_MIME_TYPE';
      err.statusCode = 400;
      throw err;
    }

    const image = sharp(buffer);
    const metadata = await image.metadata();

    const variants = [];

    // 1. ORIGINAL Variant
    const originalChecksum = ContentStorageService.calculateBufferChecksum(buffer);
    const originalStorageKey = ContentStorageService.buildStorageKey({
      assetId,
      version,
      variantType: 'ORIGINAL',
      filename: originalFilename
    });

    await ContentStorageService.putObject({
      storageKey: originalStorageKey,
      data: buffer,
      contentType: sigCheck.mime
    });

    variants.push({
      variant_type: 'ORIGINAL',
      mime_type: sigCheck.mime,
      format: sigCheck.format,
      storage_key: originalStorageKey,
      file_size_bytes: buffer.length,
      width: metadata.width,
      height: metadata.height,
      checksum_sha256: originalChecksum
    });

    // Variant specs: [type, maxWidth, quality, format]
    const variantConfigs = [
      { type: 'THUMBNAIL', width: 240, quality: 75 },
      { type: 'MOBILE', width: 640, quality: 80 },
      { type: 'TABLET', width: 1024, quality: 85 },
      { type: 'DESKTOP', width: 1600, quality: 85 }
    ];

    for (const cfg of variantConfigs) {
      // Only scale down, never upscale
      const targetWidth = metadata.width ? Math.min(metadata.width, cfg.width) : cfg.width;

      const webpBuffer = await sharp(buffer)
        .resize({ width: targetWidth, withoutEnlargement: true })
        .webp({ quality: cfg.quality })
        .toBuffer();

      const variantMeta = await sharp(webpBuffer).metadata();
      const variantChecksum = ContentStorageService.calculateBufferChecksum(webpBuffer);
      const filenameBase = originalFilename.replace(/\.[^/.]+$/, '');
      const variantStorageKey = ContentStorageService.buildStorageKey({
        assetId,
        version,
        variantType: cfg.type,
        filename: `${filenameBase}_${cfg.type.toLowerCase()}.webp`
      });

      await ContentStorageService.putObject({
        storageKey: variantStorageKey,
        data: webpBuffer,
        contentType: 'image/webp'
      });

      variants.push({
        variant_type: cfg.type,
        mime_type: 'image/webp',
        format: 'webp',
        storage_key: variantStorageKey,
        file_size_bytes: webpBuffer.length,
        width: variantMeta.width,
        height: variantMeta.height,
        quality: cfg.quality,
        checksum_sha256: variantChecksum
      });
    }

    return {
      metadata: {
        width: metadata.width,
        height: metadata.height,
        format: sigCheck.format,
        originalMime: sigCheck.mime
      },
      variants
    };
  }
}

export default ImageProcessor;
