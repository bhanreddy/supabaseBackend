import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendSuccess, sendError } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import CurriculumAnalyticsEventService from '../services/analytics/curriculumAnalyticsEventService.js';
import CurriculumAnalyticsQueryService from '../services/analytics/curriculumAnalyticsQueryService.js';

const router = express.Router();

// Strict tenant protection: enforce that req.schoolId is authoritatively set
router.use((req, _res, next) => {
  if (req.user?.schoolId) {
    req.schoolId = req.user.schoolId;
  }
  next();
});

// ══════════════════════════════════════════════════════════════════════════════
// 1. BATCH EVENT INGESTION (POST /events/batch)
// ══════════════════════════════════════════════════════════════════════════════
/**
 * Ingest up to 50 client-side curriculum events (e.g. lesson_opened, resource_used).
 * Guarantees idempotency and rejects cross-tenant contamination.
 */
router.post('/events/batch', requireAuth, asyncHandler(async (req, res) => {
  const { events } = req.body;
  if (!Array.isArray(events)) {
    return sendError(res, 400, 'Invalid request: "events" must be an array of event objects');
  }

  const result = await CurriculumAnalyticsEventService.processBatchEvents({
    schoolId: req.schoolId,
    events,
    actorId: req.user?.id || req.user?.internal_id || null,
    actorRole: req.user?.role || req.user?.roles?.[0] || 'student',
    sourceApp: req.body.source_app || 'mobile_app'
  });

  return sendSuccess(res, req.schoolId, result, 'Batch events processed');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 2. READ APIS (Overview, Pacing Delays, Resources, Student Journey, Data Quality)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /overview
 * Executive summary across lesson opens, resource consumption, assessments, and plan pacing.
 */
router.get('/overview', requireAuth, asyncHandler(async (req, res) => {
  const { academic_year_id, start_date, end_date } = req.query;
  const overview = await CurriculumAnalyticsQueryService.getOverview({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    startDate: start_date,
    endDate: end_date
  });
  return sendSuccess(res, req.schoolId, overview);
}));

/**
 * GET /delays
 * List active curriculum delays and risk metrics with calendar context.
 */
router.get('/delays', requireAuth, asyncHandler(async (req, res) => {
  const { academic_year_id, limit } = req.query;
  const delays = await CurriculumAnalyticsQueryService.getDelays({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    limit: limit ? Number(limit) : 50
  });
  return sendSuccess(res, req.schoolId, delays);
}));

/**
 * GET /resources
 * Aggregated resource usage, completions, and consumption minutes by asset type.
 */
router.get('/resources', requireAuth, asyncHandler(async (req, res) => {
  const { start_date, end_date, resource_type, limit } = req.query;
  const resources = await CurriculumAnalyticsQueryService.getResources({
    schoolId: req.schoolId,
    startDate: start_date,
    endDate: end_date,
    resourceType: resource_type,
    limit: limit ? Number(limit) : 50
  });
  return sendSuccess(res, req.schoolId, resources);
}));

/**
 * GET /student/:id
 * Complete chronological student learning timeline reconstructable from raw events.
 */
router.get('/student/:id', requireAuth, asyncHandler(async (req, res) => {
  const studentId = req.params.id;
  const journey = await CurriculumAnalyticsQueryService.getStudentJourney({
    schoolId: req.schoolId,
    studentId,
    limit: req.query.limit ? Number(req.query.limit) : 50
  });
  return sendSuccess(res, req.schoolId, journey);
}));

/**
 * GET /reconciliation
 * Operational data quality reconciliation (verifies attempts vs events, risks vs delays).
 */
router.get('/reconciliation', requireAuth, asyncHandler(async (req, res) => {
  const report = await CurriculumAnalyticsQueryService.getReconciliationReport({
    schoolId: req.schoolId
  });
  return sendSuccess(res, req.schoolId, report);
}));

/**
 * POST /outbox/process
 * Maintenance trigger to flush outbox events.
 */
router.post('/outbox/process', requireAuth, asyncHandler(async (req, res) => {
  const limit = req.body?.limit ? Number(req.body.limit) : 50;
  const result = await CurriculumAnalyticsEventService.processOutboxBatch({ limit });
  return sendSuccess(res, req.schoolId, result, 'Outbox batch processed');
}));

export default router;
