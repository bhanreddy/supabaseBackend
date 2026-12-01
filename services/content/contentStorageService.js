import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Local fallback storage directory for testing / offline development
const LOCAL_STORAGE_ROOT = path.join(__dirname, '../../public/storage');

/**
 * Content Storage Service (CONTENT-002, CONTENT-003)
 * Cloudflare R2 / S3-compatible object storage abstraction.
 * Implements immutable object key paths, presigned upload/access tokens,
 * and byte-range read support.
 */
class ContentStorageService {
  static BUCKETS = {
    PRIVATE: 'nexsyrus-content-private',
    PUBLIC: 'nexsyrus-content-public',
    PROCESSING: 'nexsyrus-content-processing'
  };

  static CDN_BASE_URL = process.env.R2_CDN_BASE_URL || 'https://assets.nexsyrus.com';
  static get SIGNING_SECRET() {
    const secret=process.env.CONTENT_SIGNING_SECRET;
    if (!secret || Buffer.byteLength(secret)<32) {
      throw Object.assign(new Error('Content signing requires a configured secret of at least 32 bytes'),{ code:'CONTENT_SIGNING_UNCONFIGURED',statusCode:503 });
    }
    return secret;
  }
  static assertStorageAvailable() {
    if (process.env.NODE_ENV==='production') {
      throw Object.assign(new Error('Durable content object storage is not implemented in this adapter. Configure the verified cloud adapter before enabling uploads.'),
        { code:'CONTENT_STORAGE_NOT_DURABLE',statusCode:503 });
    }
  }
  static localPath(bucket,storageKey) {
    if (!Object.values(this.BUCKETS).includes(bucket) || typeof storageKey!=='string'
      || storageKey.includes('\\') || storageKey.split('/').some(part=>!part || part==='.' || part==='..')) {
      throw Object.assign(new Error('Invalid content storage location'),{ code:'INVALID_STORAGE_KEY',statusCode:400 });
    }
    const root=path.resolve(LOCAL_STORAGE_ROOT,bucket);
    const full=path.resolve(root,storageKey);
    if (!full.startsWith(root+path.sep)) throw Object.assign(new Error('Invalid content storage location'),{ code:'INVALID_STORAGE_KEY',statusCode:400 });
    return full;
  }

  /**
   * Build immutable storage key:
   * assets/{asset_id}/v{version}/{variant_type}/{filename}
   */
  static buildStorageKey({ assetId, version = 1, variantType = 'ORIGINAL', filename }) {
    const cleanFilename = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
    return `assets/${assetId}/v${version}/${variantType.toLowerCase()}/${cleanFilename}`;
  }

  /**
   * Generate temporary presigned upload session token & URL (15 mins expiry).
   */
  static generateUploadAuthorization({
    assetId,
    version = 1,
    filename,
    contentType,
    maxSizeBytes = 100 * 1024 * 1024, // 100MB default
    ttlSeconds = 900 // 15 mins
  }) {
    this.assertStorageAvailable();
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    const storageKey = this.buildStorageKey({
      assetId,
      version,
      variantType: 'ORIGINAL',
      filename
    });

    const payload = `${assetId}:${storageKey}:${expiresAt}:${contentType}:${maxSizeBytes}`;
    const signature = crypto
      .createHmac('sha256', this.SIGNING_SECRET)
      .update(payload)
      .digest('hex');

    const uploadToken = Buffer.from(
      JSON.stringify({
        assetId,
        storageKey,
        expiresAt,
        contentType,
        maxSizeBytes,
        sig: signature
      })
    ).toString('base64url');

    return {
      bucket: this.BUCKETS.PROCESSING,
      storage_key: storageKey,
      upload_url: `${this.CDN_BASE_URL}/upload/${uploadToken}`,
      upload_token: uploadToken,
      expires_at: new Date(expiresAt * 1000).toISOString(),
      max_size_bytes: maxSizeBytes
    };
  }

  /**
   * Validate upload authorization token.
   */
  static verifyUploadToken(token) {
    try {
      const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      const now = Math.floor(Date.now() / 1000);
      if (decoded.expiresAt < now) {
        return { valid: false, reason: 'TOKEN_EXPIRED' };
      }

      const payload = `${decoded.assetId}:${decoded.storageKey}:${decoded.expiresAt}:${decoded.contentType}:${decoded.maxSizeBytes}`;
      const expectedSig = crypto
        .createHmac('sha256', this.SIGNING_SECRET)
        .update(payload)
        .digest('hex');

      if (typeof decoded.sig!=='string' || !/^[a-f0-9]{64}$/.test(decoded.sig)
        || !crypto.timingSafeEqual(Buffer.from(decoded.sig,'hex'),Buffer.from(expectedSig,'hex'))) {
        return { valid: false, reason: 'INVALID_SIGNATURE' };
      }

      return { valid: true, payload: decoded };
    } catch {
      return { valid: false, reason: 'MALFORMED_TOKEN' };
    }
  }

  /**
   * Generate secure, time-limited CDN delivery URL / token for protected assets.
   */
  static generateDeliveryUrl({
    assetId,
    version,
    variantType,
    filename,
    isPublic = false,
    ttlSeconds = 3600 // 1 hour default
  }) {
    this.assertStorageAvailable();
    const storageKey = this.buildStorageKey({ assetId, version, variantType, filename });

    if (isPublic) {
      // Public assets route directly through edge cache
      return `${this.CDN_BASE_URL}/public/${storageKey}`;
    }

    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    const payload = `${storageKey}:${expiresAt}`;
    const signature = crypto
      .createHmac('sha256', this.SIGNING_SECRET)
      .update(payload)
      .digest('hex');

    return `${this.CDN_BASE_URL}/${storageKey}?exp=${expiresAt}&sig=${signature}`;
  }

  /**
   * Save buffer/stream to storage (local fallback or cloud R2).
   */
  static async putObject({ bucket = this.BUCKETS.PRIVATE, storageKey, data, contentType }) {
    this.assertStorageAvailable();
    const fullPath = this.localPath(bucket,storageKey);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (Buffer.isBuffer(data)) {
      await fs.promises.writeFile(fullPath, data,{ flag:'wx' });
    } else if (typeof data === 'string') {
      await fs.promises.writeFile(fullPath, data, { encoding:'utf8',flag:'wx' });
    } else if (data && typeof data.pipe === 'function') {
      // Stream
      const writeStream = fs.createWriteStream(fullPath,{ flags:'wx' });
      await new Promise((resolve, reject) => {
        data.pipe(writeStream);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        data.on('error',reject);
      });
    } else {
      throw Object.assign(new Error('An asset requires bytes or a readable stream'),{ code:'INVALID_ASSET_BYTES',statusCode:400 });
    }

    const stats = await fs.promises.stat(fullPath);
    const checksum = await this.calculateChecksum(fullPath);

    return {
      bucket,
      storage_key: storageKey,
      file_size_bytes: stats.size,
      checksum_sha256: checksum,
      content_type: contentType
    };
  }

  /**
   * Read object from storage with optional byte-range support (Section 10).
   */
  static async getObject({ bucket = this.BUCKETS.PRIVATE, storageKey, range = null }) {
    this.assertStorageAvailable();
    const fullPath = this.localPath(bucket,storageKey);
    if (!fs.existsSync(fullPath)) {
      const err = new Error(`Object not found in storage: ${storageKey}`);
      err.code = 'OBJECT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const stats = await fs.promises.stat(fullPath);
    const totalSize = stats.size;

    if (range) {
      // Parse Range: bytes=start-end
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

      if (start >= totalSize || end >= totalSize || start > end) {
        const err = new Error('Requested Range Not Satisfiable');
        err.code = 'RANGE_NOT_SATISFIABLE';
        err.statusCode = 416;
        err.totalSize = totalSize;
        throw err;
      }

      const stream = fs.createReadStream(fullPath, { start, end });
      return {
        stream,
        contentLength: end - start + 1,
        contentRange: `bytes ${start}-${end}/${totalSize}`,
        isPartial: true,
        totalSize
      };
    }

    const stream = fs.createReadStream(fullPath);
    return {
      stream,
      contentLength: totalSize,
      isPartial: false,
      totalSize
    };
  }

  /**
   * Delete object from storage.
   */
  static async deleteObject({ bucket = this.BUCKETS.PRIVATE, storageKey }) {
    this.assertStorageAvailable();
    const fullPath = this.localPath(bucket,storageKey);
    if (fs.existsSync(fullPath)) {
      await fs.promises.unlink(fullPath);
      return true;
    }
    return false;
  }

  /**
   * Calculate SHA-256 checksum of a file.
   */
  static async calculateChecksum(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', chunk => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  /**
   * Calculate SHA-256 checksum of a buffer.
   */
  static calculateBufferChecksum(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }
}

export default ContentStorageService;
