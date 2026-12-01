import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { curriculumRequestIdMiddleware, sendCurriculumSuccess, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';

// Services
import ContentAssetService from '../services/content/contentAssetService.js';
import ContentUploadService from '../services/content/contentUploadService.js';
import ContentProcessingService from '../services/content/contentProcessingService.js';
import ContentBindingService from '../services/content/contentBindingService.js';
import ContentDeliveryService from '../services/content/contentDeliveryService.js';
import ContentCacheService from '../services/content/contentCacheService.js';
import ContentStorageService from '../services/content/contentStorageService.js';

const router = express.Router();

router.use(curriculumRequestIdMiddleware);

// Error wrapper helper
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    const statusCode = err.statusCode || 500;
    const code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'CONTENT_ASSET_ERROR');
    return sendCurriculumError(res, statusCode, code, err.message, err.details || null);
  }
};

// ════════════════════════════════════════════════════════════════════
// 1. INITIATE UPLOAD SESSION (POST /uploads)
// ════════════════════════════════════════════════════════════════════
router.post('/uploads', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const {
    title,
    description,
    asset_type,
    original_filename,
    mime_type,
    visibility,
    offline_allowed,
    language,
    max_size_bytes
  } = req.body;

  const session = await ContentUploadService.initiateUploadSession({
    schoolId,
    title,
    description,
    assetType: asset_type,
    originalFilename: original_filename,
    mimeType: mime_type,
    visibility: visibility || 'SCHOOL',
    offlineAllowed: offline_allowed !== undefined ? offline_allowed : true,
    language: language || 'en',
    createdBy: req.user?.id || null,
    maxSizeBytes: max_size_bytes
  });

  return sendCurriculumSuccess(res, session, 201);
}));

// ════════════════════════════════════════════════════════════════════
// 2. COMPLETE UPLOAD & TRIGGER PROCESSING (POST /assets/:id/complete-upload)
// ════════════════════════════════════════════════════════════════════
router.post('/assets/:id/complete-upload', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { file_base64 } = req.body;

  let buffer = null;
  if (file_base64) {
    buffer = Buffer.from(file_base64, 'base64');
  } else {
    // If client uploaded directly via mock storage
    const asset = await ContentAssetService.getAssetById({ schoolId, assetId: id });
    if (!asset) return sendCurriculumError(res, 404, 'ASSET_NOT_FOUND', 'Asset not found');
    const obj = await ContentStorageService.getObject({ storageKey: asset.storage_key });
    const chunks = [];
    for await (const chunk of obj.stream) {
      chunks.push(chunk);
    }
    buffer = Buffer.concat(chunks);
  }

  const result = await ContentProcessingService.processUploadedAsset({
    schoolId,
    assetId: id,
    buffer
  });

  return sendCurriculumSuccess(res, result);
}));

// ════════════════════════════════════════════════════════════════════
// 3. GET ASSET METADATA (GET /assets/:id)
// ════════════════════════════════════════════════════════════════════
router.get('/assets/:id', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;

  const asset = await ContentAssetService.getAssetById({
    schoolId,
    assetId: id,
    includeVariants: true
  });

  if (!asset) {
    return sendCurriculumError(res, 404, 'ASSET_NOT_FOUND', 'Content asset not found');
  }

  return sendCurriculumSuccess(res, asset);
}));

// ════════════════════════════════════════════════════════════════════
// 4. PUBLISH ASSET (POST /assets/:id/publish)
// ════════════════════════════════════════════════════════════════════
router.post('/assets/:id/publish', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;

  const published = await ContentAssetService.publishAsset({
    schoolId,
    assetId: id,
    publishedBy: req.user?.id || null
  });

  return sendCurriculumSuccess(res, published);
}));

// ════════════════════════════════════════════════════════════════════
// 5. ARCHIVE ASSET (POST /assets/:id/archive)
// ════════════════════════════════════════════════════════════════════
router.post('/assets/:id/archive', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;

  const archived = await ContentAssetService.archiveAsset({
    schoolId,
    assetId: id,
    archivedBy: req.user?.id || null
  });

  return sendCurriculumSuccess(res, archived);
}));

// ════════════════════════════════════════════════════════════════════
// 6. REQUEST ACCESS / CDN DELIVERY TOKEN (POST /assets/:id/access)
// ════════════════════════════════════════════════════════════════════
router.post('/assets/:id/access', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { intent, network } = req.body || {};

  const delivery = await ContentDeliveryService.requestAssetAccess({
    schoolId,
    assetId: id,
    user: req.user || { school_id: schoolId, role: 'student' },
    intent: intent || 'mobile',
    network: network || 'standard',
    ipAddress: req.ip
  });

  // Attach cache header recommendation in response
  res.setHeader('X-Content-Cache-Control', delivery.cache_control);
  return sendCurriculumSuccess(res, delivery);
}));

// ════════════════════════════════════════════════════════════════════
// 7. ASSET BINDINGS (POST /assets/:id/bindings, GET /entities/:type/:id/bindings)
// ════════════════════════════════════════════════════════════════════
router.post('/assets/:id/bindings', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { entity_type, entity_id, purpose, sequence, required } = req.body;

  const binding = await ContentBindingService.bindAsset({
    schoolId,
    assetId: id,
    entityType: entity_type,
    entityId: entity_id,
    purpose,
    sequence: sequence || 1,
    required: required || false
  });

  return sendCurriculumSuccess(res, binding, 201);
}));

router.get('/entities/:entityType/:entityId/bindings', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { entityType, entityId } = req.params;

  const bindings = await ContentBindingService.getEntityBindings({
    schoolId,
    entityType: entityType.toUpperCase(),
    entityId,
    userRole: req.user?.role || 'student'
  });

  return sendCurriculumSuccess(res, bindings);
}));

// ════════════════════════════════════════════════════════════════════
// 8. INTELLIGENT PREFETCH MANIFEST (GET /prefetch)
// ════════════════════════════════════════════════════════════════════
router.get('/prefetch', requireAuth, curriculumTenantGuard, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const studentId = req.query.student_id || req.user?.student_id;
  const classId = req.query.class_id || req.user?.class_id;

  if (!studentId) {
    return sendCurriculumError(res, 400, 'MISSING_STUDENT_ID', 'student_id is required for prefetch manifest');
  }

  const manifest = await ContentCacheService.generatePrefetchManifest({
    schoolId,
    studentId,
    classId,
    userRole: req.user?.role || 'student'
  });

  return sendCurriculumSuccess(res, manifest);
}));

// ════════════════════════════════════════════════════════════════════
// 9. DIRECT DELIVERY / STREAMING WITH BYTE RANGE (GET /delivery/:assetId/:variant)
// ════════════════════════════════════════════════════════════════════
router.get('/delivery/:assetId/:variant', handle(async (req, res) => {
  const { assetId, variant } = req.params;
  const range = req.headers.range;

  const asset = await ContentAssetService.getAssetById({ assetId, includeVariants: true });
  if (!asset) {
    return res.status(404).json({ error: 'Asset not found' });
  }

  const variantObj = asset.variants?.find(v => v.variant_type.toLowerCase() === variant.toLowerCase()) || asset.variants?.[0];
  if (!variantObj) {
    return res.status(404).json({ error: 'Variant not found' });
  }

  try {
    const obj = await ContentStorageService.getObject({
      storageKey: variantObj.storage_key,
      range
    });

    res.setHeader('Content-Type', variantObj.mime_type);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${variantObj.checksum_sha256}"`);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    if (obj.isPartial) {
      res.status(206);
      res.setHeader('Content-Range', obj.contentRange);
      res.setHeader('Content-Length', obj.contentLength);
    } else {
      res.status(200);
      res.setHeader('Content-Length', obj.contentLength);
    }

    obj.stream.pipe(res);
  } catch (err) {
    if (err.statusCode === 416) {
      res.setHeader('Content-Range', `bytes */${err.totalSize}`);
      return res.status(416).send('Range Not Satisfiable');
    }
    return res.status(500).json({ error: err.message });
  }
}));

export default router;
