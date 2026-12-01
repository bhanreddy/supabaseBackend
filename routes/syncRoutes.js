import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { SyncChangeLogService } from '../services/syncChangeLogService.js';
import { SyncMutationService } from '../services/syncMutationService.js';

const router = express.Router();

/**
 * GET /api/v1/sync/pull
 * Incremental change pull for a specific domain.
 * Query params: domain, cursor, limit
 */
router.get('/pull', requireAuth, asyncHandler(async (req, res) => {
  const { domain = 'academics', cursor = '0', limit = 250 } = req.query;
  const schoolId = req.schoolId;

  try {
    const result = await SyncChangeLogService.pullChanges({
      schoolId,
      domain,
      cursor,
      limit,
    });

    res.set('Cache-Control', 'no-store');
    return sendSuccess(res, schoolId, result);
  } catch (err) {
    if (err.code === 'CURSOR_EXPIRED') {
      return res.status(410).json({
        success: false,
        school_id: schoolId,
        error: err.message,
        code: 'CURSOR_EXPIRED',
        data: { expired_cursor: cursor },
      });
    }
    throw err;
  }
}));

/**
 * POST /api/v1/sync/push
 * Batched mutation push from offline clients.
 * Body: { device_id, mutations: [...] }
 */
router.post('/push', requireAuth, asyncHandler(async (req, res) => {
  const { device_id: deviceId = 'unknown-device', mutations = [] } = req.body;
  const schoolId = req.schoolId;
  const actorId = req.user.internal_id || req.user.id;

  if (!Array.isArray(mutations)) {
    return res.status(400).json({
      success: false,
      school_id: schoolId,
      error: 'mutations must be an array',
      code: 'INVALID_PAYLOAD',
    });
  }

  const result = await SyncMutationService.processBatch({
    schoolId,
    actorId,
    deviceId,
    mutations,
  });

  return sendSuccess(res, schoolId, result);
}));

/**
 * GET /api/v1/sync/bootstrap
 * Staged bootstrap snapshot for cold starts or expired cursors.
 */
router.get('/bootstrap', requireAuth, asyncHandler(async (req, res) => {
  const { domain = 'academics' } = req.query;
  const schoolId = req.schoolId;

  // Serves bootstrap checkpoint and initial snapshot
  const initialChanges = await SyncChangeLogService.pullChanges({
    schoolId,
    domain,
    cursor: '0',
    limit: 500,
  });

  return sendSuccess(res, schoolId, {
    domain,
    bootstrap_timestamp: Date.now(),
    initial_cursor: initialChanges.cursor,
    changes: initialChanges.changes,
    has_more: initialChanges.has_more,
  });
}));

export default router;
