import express from 'express';
import QRCode from 'qrcode';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import sql from '../db.js';
import logger from '../utils/logger.js';
import { printHash, smartCode } from '../services/media/smartQrPrint.js';
import { collectionActions } from '../services/media/smartQrInput.js';
import { requireFeature } from '../middleware/requireFeature.js';
import { resolveStudentId, resolveStudentClassId, getPortalRoleCodes } from '../utils/studentPortal.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import {
  requireCurriculumPermission,
  CURRICULUM_PERMISSIONS,
} from '../services/curriculum/platformAuthorAuth.js';
import { createMediaService } from '../services/media/mediaService.js';
import { qrSvg, qrPng } from '../services/media/qrArtifact.js';
const service = createMediaService(sql);
const wrap = (fn) => async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const data = await fn(req, res);
    if (!res.headersSent) res.json({ success: true, data });
  } catch (e) {
    const status =
      e.statusCode ||
      (e instanceof z.ZodError ? 422 : e.code === '23505' ? 409 : e.code === '23503' ? 422 : 500);
    logger.warn(
      { event: 'media.request.failed', request_id: req.id, code: e.code || 'MEDIA_FAILED', status },
      'Media request failed',
    );
    res.status(status).json({
      success: false,
      code:
        e instanceof z.ZodError
          ? 'INVALID_REQUEST'
          : e.code === '23505'
            ? 'MEDIA_CONFLICT'
            : e.code === '23503'
              ? 'MAPPING_INVALID'
              : e.code || 'MEDIA_FAILED',
      error:
        status >= 500
          ? 'The learning resource is temporarily unavailable. Try again.'
          : e instanceof z.ZodError
            ? 'Correct the request fields.'
            : e.code === '23503'
              ? 'Choose an existing curriculum lesson.'
              : e.code === '23505'
                ? 'This learning code already exists.'
                : e.message,
      ...(e.counts ? { counts: e.counts } : {}),
      ...(e.resourceId ? { resourceId: e.resourceId } : {}),
    });
  }
};
const id = (value) => z.uuid().parse(value);
const actor = (req) => ({
  actorId: req.platformAuthor.id,
  key: req.get('Idempotency-Key'),
  canPublish: [CURRICULUM_PERMISSIONS.review, CURRICULUM_PERMISSIONS.publish].every(
    (permission) => !!permission && req.platformAuthor.permissions?.includes(permission),
  ),
});
const exclusive = (req, res, next) =>
  ['FOUNDER', 'SUPER_ADMIN'].includes(req.platformAuthor?.role)
    ? next()
    : res.status(403).json({
        success: false,
        code: 'MEDIA_ADMIN_REQUIRED',
        error: 'Only SuperAdmin can manage canonical media.',
      });
export const adminMediaRouter = express.Router();
adminMediaRouter.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
const smart = service.smart;
const registry = express.Router();
registry.use(requireCurriculumPermission(CURRICULUM_PERMISSIONS.smartqr));
registry.use(
  rateLimit({
    windowMs: 60000,
    limit: 90,
    keyGenerator: (req) => req.platformAuthor.id,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }),
);
registry.use((req, res, next) => {
  if (!['FOUNDER', 'SUPER_ADMIN'].includes(req.platformAuthor.role)) return next();
  const perm = req.method === 'GET' ? CURRICULUM_PERMISSIONS.read : CURRICULUM_PERMISSIONS.author;
  if (!req.platformAuthor.permissions?.includes(perm)) return res.sendStatus(403);
  next();
});
registry.get(
  '/pools',
  exclusive,
  wrap((req) => smart.list(actor(req))),
);
for (const op of collectionActions)
  registry.post(
    op === 'create' ? '/pools' : '/pools/' + op,
    exclusive,
    wrap((req) => smart.run(op, null, req.body, actor(req))),
  );
registry.get(
  '/pools/:pool',
  wrap((req) =>
    smart.list(actor(req), id(req.params.pool), z.string().max(100).optional().parse(req.query.book_id)),
  ),
);
registry.post(
  '/pools/:pool/:operation',
  wrap(async (req, res) => {
    const op = req.params.operation;
    if (collectionActions.has(op)) return res.sendStatus(404);
    if (
      (op.startsWith('lesson') ||
        [
          'workbook',
          'assignExcel',
          'importExcel',
          'readingDraft',
          'readingRestore',
          'readingApprove',
          'readingPublish',
        ].includes(op)) &&
      !['FOUNDER', 'SUPER_ADMIN'].includes(req.platformAuthor.role)
    )
      return res.sendStatus(403);
    if (
      [
        'approveMap',
        'approve',
        'publish',
        'lessonPublish',
        'lessonSavePublish',
        'readingApprove',
        'readingPublish',
      ].includes(op) &&
      !req.platformAuthor.permissions?.includes(CURRICULUM_PERMISSIONS.publish)
    )
      return res.sendStatus(403);
    const output = await smart.run(op, id(req.params.pool), req.body, actor(req));
    if (op === 'review')
      return {
        svg: await QRCode.toString(output.token, { type: 'svg', margin: 4, errorCorrectionLevel: 'H' }),
        expires_at: output.expires_at,
      };
    return output;
  }),
);
registry.use((_req, res) => res.sendStatus(404));
adminMediaRouter.use('/smartqr/v2', registry);
adminMediaRouter.use(requireCurriculumPermission(CURRICULUM_PERMISSIONS.read));
adminMediaRouter.get(
  '/',
  wrap((req) => service.list(req.query)),
);
adminMediaRouter.get(
  '/qr/:qrId/artifact',
  wrap(async (req, res) => {
    const a = await service.artifact(id(req.params.qrId));
    if (req.query.format === 'svg') {
      res.type('image/svg+xml').send(qrSvg(a.artifact));
      return;
    }
    if (req.query.format === 'png') {
      res.type('image/png').send(await qrPng(a.artifact));
      return;
    }
    return a;
  }),
);
adminMediaRouter.use(exclusive);
const requireAuthor = requireCurriculumPermission(CURRICULUM_PERMISSIONS.author);
adminMediaRouter.use((req, res, next) => (req.method === 'GET' ? next() : requireAuthor(req, res, next)));
adminMediaRouter.use(
  rateLimit({
    windowMs: 60000,
    limit: 30,
    keyGenerator: (req) => req.platformAuthor.id,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }),
);
adminMediaRouter.use('/smartqr', (_req, res) =>
  res.status(410).json({ code: 'SCANNER_ONLY', error: 'Use the protected registry.' }),
);
adminMediaRouter.get(
  '/usage',
  wrap(() => service.usage()),
);
adminMediaRouter.get(
  '/:id',
  wrap((req) => service.detail(id(req.params.id))),
);
adminMediaRouter.post(
  '/',
  wrap((req) => service.create(req.body, actor(req))),
);
adminMediaRouter.patch(
  '/:id',
  wrap((req) => service.update(id(req.params.id), req.body, actor(req))),
);
adminMediaRouter.post(
  '/:id/mapping',
  wrap((req) => service.addMapping(id(req.params.id), req.body, actor(req))),
);
adminMediaRouter.post(
  '/:id/source',
  wrap((req) => service.replace(id(req.params.id), req.body, actor(req))),
);
adminMediaRouter.post(
  '/:id/qr',
  wrap((req) => service.createQr(id(req.params.id), req.body, actor(req))),
);
adminMediaRouter.post(
  '/qr/:qrId/restore',
  wrap((req) => {
    const body = z
      .object({ sourceId: z.uuid(), reason: z.string().trim().min(1).max(2000) })
      .strict()
      .parse(req.body);
    return service.restore(id(req.params.qrId), body.sourceId, body.reason, actor(req));
  }),
);
for (const action of ['activate', 'pause', 'archive', 'revoke', 'policy'])
  adminMediaRouter.post(
    `/qr/:qrId/${action}`,
    wrap((req) => service.changeQr(id(req.params.qrId), action, req.body, actor(req))),
  );
export const mediaRouter = express.Router();
mediaRouter.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
mediaRouter.use(requireAuth);
mediaRouter.use((req, res, next) => {
  if (!req.user?.internal_id || Number(req.user.schoolId) !== Number(req.schoolId))
    return res
      .status(403)
      .json({ success: false, code: 'TENANT_REQUIRED', error: 'Sign in with your school account.' });
  next();
});
mediaRouter.use(
  rateLimit({
    windowMs: 60000,
    limit: 60,
    keyGenerator: (req) => req.user.internal_id,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }),
);
mediaRouter.post(
  '/qr/resolve',
  wrap((req) => service.resolve(req.body, req.user)),
);
mediaRouter.get(
  '/playback/session/:id',
  wrap((req) => service.playback(req.user, id(req.params.id))),
);
mediaRouter.patch(
  '/playback/session/:id',
  wrap((req) => service.progress(req.user, id(req.params.id), req.body)),
);

mediaRouter.use(
  '/smartqr',
  requireFeature('topbar.lms'),
  requirePermission('lms.view'),
  async (req, res, next) => {
    const roles = getPortalRoleCodes(req);
    if (req.activeContext?.school_id && Number(req.activeContext.school_id) !== Number(req.user.schoolId))
      return res.status(403).json({ code: 'NO_ACCESS' });
    const learnerId =
      roles.includes('student') || (roles.includes('parent') && req.activeContext?.student_id)
        ? await resolveStudentId(req)
        : null;
    const classId = learnerId ? await resolveStudentClassId(req) : null;
    if (
      !req.get('authorization') ||
      (!classId && !roles.some((r) => ['teacher', 'staff', 'admin', 'principal'].includes(r)))
    )
      return res.status(403).json({ code: 'NO_ACCESS' });
    req.smartLearner = {
      ...req.user,
      roles,
      learnerId,
      classId,
      authHash: printHash(req.get('authorization').split(' ')[1]),
    };
    next();
  },
);
mediaRouter.post(
  '/smartqr/challenges',
  wrap((req) => smart.challenge(req.body, req.smartLearner)),
);
mediaRouter.post(
  '/smartqr/enrol',
  wrap((req) => smart.act('enrol', req.body, req.smartLearner)),
);
mediaRouter.post(
  '/smartqr/scans',
  wrap((req) => smart.act('scan', req.body, req.smartLearner)),
);
mediaRouter.post(
  '/smartqr/lesson',
  wrap((req) => smart.act('lesson', req.body, req.smartLearner)),
);
for (const operation of ['licence', 'renew', 'progress', 'review', 'summary'])
  mediaRouter.post(
    '/smartqr/sessions/:id/' + operation,
    wrap((req) => smart.act(operation, req.body, req.smartLearner, id(req.params.id))),
  );
mediaRouter.delete(
  '/smartqr/sessions/:id',
  wrap((req) => smart.close(id(req.params.id), req.smartLearner)),
);
mediaRouter.use('/smartqr', (_req, res) =>
  res.status(410).json({ code: 'SCANNER_ONLY', error: 'Open Scan in SchoolIMS.' }),
);

export function smartLanding(req, res) {
  res.set('Cache-Control', 'private, no-store');
  const code = req.params.code;
  if (!smartCode.safeParse(code).success || req.originalUrl !== '/q/' + code) return res.sendStatus(404);
  res.type('text').send('Open Scan in SchoolIMS and scan the page again.');
}
