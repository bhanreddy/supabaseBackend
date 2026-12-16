import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import sql from '../db.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import logger from '../utils/logger.js';
import {
  applyWhatsAppStatus, estimateWhatsAppDelivery, getWhatsAppLedgerPage, getWhatsAppOverview,
  getWhatsAppPortability, saveWhatsAppSettings,
} from '../services/whatsappService.js';
import {
  WhatsAppInputError, metaWebhookStatuses, pilotMode, verifyMetaChallenge, verifyMetaWebhook,
} from '../services/whatsappProvider.js';

const router = express.Router();
router.use(requireAuth, asyncHandler(async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.staffPortalAccess || (req.activeContext && req.activeContext.portal_type !== 'admin')) {
    return sendError(res, 403, 'Switch to your school administrator context');
  }
  const [authorized] = await sql`
    SELECT 1 FROM public.users account
    JOIN public.schools school ON school.id = account.school_id AND school.is_active
    JOIN public.user_roles assignment ON assignment.school_id = account.school_id AND assignment.user_id = account.id
    JOIN public.roles role ON role.school_id = assignment.school_id AND role.id = assignment.role_id
    WHERE account.school_id = ${req.schoolId} AND account.id = ${req.user.internal_id || req.user.id}
      AND account.deleted_at IS NULL AND account.account_status = 'active'
      AND assignment.deleted_at IS NULL AND role.deleted_at IS NULL AND role.code IN ('admin', 'principal')
    LIMIT 1
  `;
  if (!authorized) return sendError(res, 403, 'School administrator access required');
  next();
}));

router.get('/', asyncHandler(async (req, res) => (
  sendSuccess(res, req.schoolId, await getWhatsAppOverview(req.schoolId))
)));

router.get('/portability', (req, res) => sendSuccess(res, req.schoolId, getWhatsAppPortability(req.schoolId)));

router.put('/settings', asyncHandler(async (req, res) => {
  try {
    const result = await saveWhatsAppSettings(req.schoolId, req.user.internal_id || req.user.id, req.body);
    return sendSuccess(res, req.schoolId, result);
  } catch (error) {
    if (error instanceof WhatsAppInputError) return sendError(res, 400, error.message);
    throw error;
  }
}));

router.post('/estimate', asyncHandler(async (req, res) => {
  try {
    return sendSuccess(res, req.schoolId, await estimateWhatsAppDelivery(req.schoolId, req.body));
  } catch (error) {
    if (error instanceof WhatsAppInputError) return sendError(res, 400, error.message);
    throw error;
  }
}));

router.get('/ledger', asyncHandler(async (req, res) => {
  const { cursorId, cursorAt } = req.query;
  if ((cursorId || cursorAt) && (
    typeof cursorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(cursorId)
    || typeof cursorAt !== 'string' || cursorAt.length > 50 || !Number.isFinite(Date.parse(cursorAt))
  )) return sendError(res, 400, 'Invalid ledger cursor');
  const before = cursorId ? { id: cursorId, createdAt: cursorAt } : null;
  const rows = await getWhatsAppLedgerPage(req.schoolId, before);
  const last = rows.at(-1);
  return sendSuccess(res, req.schoolId, {
    rows, next: rows.length === 250 ? { cursorId: last.id, cursorAt: last.createdAt } : null,
  });
}));

// The provider has no SchoolIMS session. Mount before body parsing and HTTP
// request logging so signature verification uses exact bytes and verification
// tokens never appear in request URL logs.
export const whatsappWebhookRouter = express.Router();
whatsappWebhookRouter.get('/', (req, res) => {
  if (pilotMode() !== 'meta' || req.query['hub.mode'] !== 'subscribe'
      || !verifyMetaChallenge(req.query['hub.verify_token'], process.env.WHATSAPP_META_VERIFY_TOKEN)
      || typeof req.query['hub.challenge'] !== 'string') return res.sendStatus(403);
  return res.type('text/plain').send(req.query['hub.challenge']);
});

whatsappWebhookRouter.post('/', express.raw({ type: 'application/json', limit: '512kb' }), async (req, res) => {
  if (pilotMode() !== 'meta' || !verifyMetaWebhook(req.body, req.get('X-Hub-Signature-256'), process.env.WHATSAPP_META_APP_SECRET)) {
    return res.sendStatus(401);
  }
  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  try {
    for (const status of metaWebhookStatuses(body)) await applyWhatsAppStatus(status);
    return res.sendStatus(200);
  } catch (error) {
    logger.error({ code: error?.code }, 'WhatsApp status could not be persisted');
    return res.sendStatus(503);
  }
});

export default router;
