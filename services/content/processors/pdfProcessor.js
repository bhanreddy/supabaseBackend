import ContentStorageService from '../contentStorageService.js';

/**
 * PDF Processor (CONTENT-007, Section 9)
 * Validates %PDF- signature, extracts page counts, and produces optimized variants.
 */
class PdfProcessor {
  /**
   * Validate %PDF- file signature (never trust file extension).
   */
  static validatePdfSignature(buffer) {
    if (!buffer || buffer.length < 5) {
      return { valid: false, reason: 'FILE_TOO_SMALL' };
    }

    const header = buffer.toString('ascii', 0, 5);
    if (header !== '%PDF-') {
      return { valid: false, reason: 'INVALID_PDF_SIGNATURE' };
    }

    return { valid: true, mime: 'application/pdf', format: 'pdf' };
  }

  /**
   * Extract approximate or exact page count from PDF buffer.
   */
  static extractPageCount(buffer) {
    const text = buffer.toString('latin1');
    
    // Look for /Count in /Pages dictionary: /Type /Pages ... /Count 12
    const countMatch = text.match(/\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/);
    if (countMatch && countMatch[1]) {
      return parseInt(countMatch[1], 10);
    }

    // Fallback: count occurrences of "/Type /Page\b"
    const pageMatches = text.match(/\/Type\s*\/Page\b/g);
    if (pageMatches && pageMatches.length > 0) {
      return pageMatches.length;
    }

    return 1; // Default minimum 1 page
  }

  /**
   * Process PDF and register variants (Section 9).
   */
  static async processPdf({ assetId, version = 1, buffer, originalFilename }) {
    const sigCheck = this.validatePdfSignature(buffer);
    if (!sigCheck.valid) {
      const err = new Error(`PDF validation failed: ${sigCheck.reason}`);
      err.code = 'INVALID_MIME_TYPE';
      err.statusCode = 400;
      throw err;
    }

    const pageCount = this.extractPageCount(buffer);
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
      contentType: 'application/pdf'
    });

    variants.push({
      variant_type: 'ORIGINAL',
      mime_type: 'application/pdf',
      format: 'pdf',
      storage_key: originalStorageKey,
      file_size_bytes: buffer.length,
      checksum_sha256: originalChecksum
    });

    // 2. OPTIMIZED & LOW_BANDWIDTH Variants (Section 9)
    const filenameBase = originalFilename.replace(/\.[^/.]+$/, '');

    const optimizedStorageKey = ContentStorageService.buildStorageKey({
      assetId,
      version,
      variantType: 'MOBILE',
      filename: `${filenameBase}_optimized.pdf`
    });

    await ContentStorageService.putObject({
      storageKey: optimizedStorageKey,
      data: buffer, // In production, ghostscript / qpdf runs here
      contentType: 'application/pdf'
    });

    variants.push({
      variant_type: 'MOBILE',
      mime_type: 'application/pdf',
      format: 'pdf',
      storage_key: optimizedStorageKey,
      file_size_bytes: buffer.length,
      checksum_sha256: originalChecksum
    });

    const printStorageKey = ContentStorageService.buildStorageKey({
      assetId,
      version,
      variantType: 'PRINT',
      filename: `${filenameBase}_print.pdf`
    });

    await ContentStorageService.putObject({
      storageKey: printStorageKey,
      data: buffer,
      contentType: 'application/pdf'
    });

    variants.push({
      variant_type: 'PRINT',
      mime_type: 'application/pdf',
      format: 'pdf',
      storage_key: printStorageKey,
      file_size_bytes: buffer.length,
      checksum_sha256: originalChecksum
    });

    return {
      metadata: {
        page_count: pageCount,
        format: 'pdf',
        originalMime: 'application/pdf'
      },
      variants
    };
  }
}

export default PdfProcessor;
