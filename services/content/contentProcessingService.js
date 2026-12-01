import sql from '../../db.js';
import ImageProcessor from './processors/imageProcessor.js';
import PdfProcessor from './processors/pdfProcessor.js';
import VideoProcessor from './processors/videoProcessor.js';

/**
 * Content Processing Service (CONTENT-005, CONTENT-008, Section 18)
 * Orchestrates file validation, metadata extraction, and variant generation.
 */
class ContentProcessingService {
  /**
   * Process an uploaded binary buffer and persist variants.
   */
  static async processUploadedAsset({ schoolId = null, assetId, buffer }) {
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

    // 1. Transition to PROCESSING
    await sql`
      UPDATE public.content_assets
      SET status = 'PROCESSING', updated_at = now()
      WHERE id = ${assetId}
    `;

    const jobType = asset.asset_type === 'IMAGE' || asset.asset_type === 'THUMBNAIL'
      ? 'IMAGE_COMPRESS'
      : (asset.asset_type === 'PDF' || asset.asset_type === 'WORKSHEET' || asset.asset_type === 'ANSWER_KEY'
        ? 'PDF_OPTIMIZE'
        : 'VIDEO_TRANSCODE');

    // 2. Record processing job
    const [job] = await sql`
      INSERT INTO public.content_processing_jobs (
        asset_id, job_type, status, started_at
      ) VALUES (
        ${assetId}, ${jobType}, 'RUNNING', now()
      )
      RETURNING *
    `;

    try {
      let result = null;

      if (asset.asset_type === 'IMAGE' || asset.asset_type === 'THUMBNAIL') {
        result = await ImageProcessor.processImage({
          assetId: asset.id,
          version: asset.version,
          buffer,
          originalFilename: asset.original_filename
        });
      } else if (asset.asset_type === 'PDF' || asset.asset_type === 'WORKSHEET' || asset.asset_type === 'ANSWER_KEY' || asset.asset_type === 'DOCUMENT') {
        result = await PdfProcessor.processPdf({
          assetId: asset.id,
          version: asset.version,
          buffer,
          originalFilename: asset.original_filename
        });
      } else if (asset.asset_type === 'VIDEO') {
        result = await VideoProcessor.processVideo({
          assetId: asset.id,
          version: asset.version,
          buffer,
          originalFilename: asset.original_filename
        });
      } else {
        // Fallback generic processor
        result = await PdfProcessor.processPdf({
          assetId: asset.id,
          version: asset.version,
          buffer,
          originalFilename: asset.original_filename
        });
      }

      // 3. Persist variants in content_asset_variants
      for (const v of result.variants) {
        await sql`
          INSERT INTO public.content_asset_variants (
            asset_id, variant_type, mime_type, format, storage_key,
            file_size_bytes, width, height, bitrate, quality, checksum_sha256
          ) VALUES (
            ${assetId}, ${v.variant_type}, ${v.mime_type}, ${v.format}, ${v.storage_key},
            ${v.file_size_bytes}, ${v.width || null}, ${v.height || null},
            ${v.bitrate || null}, ${v.quality || null}, ${v.checksum_sha256}
          )
          ON CONFLICT (asset_id, variant_type) DO UPDATE SET
            mime_type = EXCLUDED.mime_type,
            format = EXCLUDED.format,
            storage_key = EXCLUDED.storage_key,
            file_size_bytes = EXCLUDED.file_size_bytes,
            width = EXCLUDED.width,
            height = EXCLUDED.height,
            checksum_sha256 = EXCLUDED.checksum_sha256
        `;
      }

      // 4. Update asset to READY with extracted metadata
      const origVariant = result.variants.find(v => v.variant_type === 'ORIGINAL') || result.variants[0];

      const [updatedAsset] = await sql`
        UPDATE public.content_assets
        SET status = 'READY',
            file_size_bytes = ${origVariant.file_size_bytes},
            checksum_sha256 = ${origVariant.checksum_sha256},
            mime_type = ${origVariant.mime_type},
            width = ${result.metadata.width || null},
            height = ${result.metadata.height || null},
            page_count = ${result.metadata.page_count || null},
            duration_seconds = ${result.metadata.duration_seconds || null},
            updated_at = now()
        WHERE id = ${assetId}
        RETURNING *
      `;

      // 5. Complete job
      await sql`
        UPDATE public.content_processing_jobs
        SET status = 'COMPLETED', completed_at = now()
        WHERE id = ${job.id}
      `;

      return {
        asset: updatedAsset,
        variants: result.variants
      };

    } catch (procErr) {
      // Mark job and asset as failed
      await sql`
        UPDATE public.content_processing_jobs
        SET status = 'FAILED',
            error_code = ${procErr.code || 'PROCESSING_ERROR'},
            error_message = ${procErr.message},
            completed_at = now()
        WHERE id = ${job.id}
      `;

      await sql`
        UPDATE public.content_assets
        SET status = 'PROCESSING_FAILED', updated_at = now()
        WHERE id = ${assetId}
      `;

      throw procErr;
    }
  }
}

export default ContentProcessingService;
