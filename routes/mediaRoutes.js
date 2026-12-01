import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import sql from '../db.js';
import logger from '../utils/logger.js';
import { requireAuth } from '../middleware/auth.js';
import { requireCurriculumPermission, CURRICULUM_PERMISSIONS } from '../services/curriculum/platformAuthorAuth.js';
import { createMediaService } from '../services/media/mediaService.js';
import { qrSvg, qrPng } from '../services/media/qrArtifact.js';
const service = createMediaService(sql);
const wrap = fn => async (req, res) => { res.setHeader('Cache-Control', 'private, no-store'); try {
    const data = await fn(req, res);
    if (!res.headersSent)
        res.json({ success: true, data });
}
catch (e) {
    const status = e.statusCode || (e instanceof z.ZodError ? 422 : e.code === '23505' ? 409 : e.code === '23503' ? 422 : 500);
    logger.warn({ event: 'media.request.failed', request_id: req.id, code: e.code || 'MEDIA_FAILED', status }, 'Media request failed');
    res.status(status).json({ success: false, code: e instanceof z.ZodError ? 'INVALID_REQUEST' : e.code === '23505' ? 'MEDIA_CONFLICT' : e.code === '23503' ? 'MAPPING_INVALID' : e.code || 'MEDIA_FAILED', error: status >= 500 ? 'The learning resource is temporarily unavailable. Try again.' : e instanceof z.ZodError ? 'Correct the request fields.' : e.code === '23503' ? 'Choose an existing curriculum lesson.' : e.code === '23505' ? 'This learning code already exists.' : e.message, ...(e.resourceId ? { resourceId: e.resourceId } : {}) });
} };
const id = value => z.uuid().parse(value);
const actor = req => ({ actorId: req.platformAuthor.id, key: req.get('Idempotency-Key') });
const exclusive = (req, res, next) => ['FOUNDER', 'SUPER_ADMIN'].includes(req.platformAuthor?.role) ? next() : res.status(403).json({ success: false, code: 'MEDIA_ADMIN_REQUIRED', error: 'Only SuperAdmin can manage canonical media.' });
export const adminMediaRouter = express.Router();
adminMediaRouter.use((req,res,next)=>{res.setHeader('Cache-Control','private, no-store');next();});
adminMediaRouter.use(requireCurriculumPermission(CURRICULUM_PERMISSIONS.read));
adminMediaRouter.get('/', wrap(req => service.list(req.query)));
adminMediaRouter.get('/qr/:qrId/artifact', wrap(async (req, res) => { const a = await service.artifact(id(req.params.qrId)); if (req.query.format === 'svg') {
    res.type('image/svg+xml').send(qrSvg(a.artifact));
    return;
} if (req.query.format === 'png') {
    res.type('image/png').send(await qrPng(a.artifact));
    return;
} return a; }));
adminMediaRouter.use(exclusive);
const requireAuthor = requireCurriculumPermission(CURRICULUM_PERMISSIONS.author);
adminMediaRouter.use((req, res, next) => req.method === 'GET' ? next() : requireAuthor(req, res, next));
adminMediaRouter.use(rateLimit({ windowMs: 60000, limit: 30, keyGenerator: req => req.platformAuthor.id, standardHeaders: 'draft-8', legacyHeaders: false }));
adminMediaRouter.get('/usage', wrap(() => service.usage()));
adminMediaRouter.get('/:id', wrap(req => service.detail(id(req.params.id))));
adminMediaRouter.post('/', wrap(req => service.create(req.body, actor(req))));
adminMediaRouter.patch('/:id', wrap(req => service.update(id(req.params.id), req.body, actor(req))));
adminMediaRouter.post('/:id/mapping', wrap(req => service.addMapping(id(req.params.id), req.body, actor(req))));
adminMediaRouter.post('/:id/source', wrap(req => service.replace(id(req.params.id), req.body, actor(req))));
adminMediaRouter.post('/:id/qr', wrap(req => service.createQr(id(req.params.id), req.body, actor(req))));
adminMediaRouter.post('/qr/:qrId/restore', wrap(req => { const body = z.object({ sourceId: z.uuid(), reason: z.string().trim().min(1).max(2000) }).strict().parse(req.body); return service.restore(id(req.params.qrId), body.sourceId, body.reason, actor(req)); }));
for (const action of ['activate', 'pause', 'archive', 'revoke', 'policy'])
    adminMediaRouter.post(`/qr/:qrId/${action}`, wrap(req => service.changeQr(id(req.params.qrId), action, req.body, actor(req))));
export const mediaRouter = express.Router();
mediaRouter.use((req,res,next)=>{res.setHeader('Cache-Control','private, no-store');next();});
mediaRouter.use(requireAuth);
mediaRouter.use((req, res, next) => { if (!req.user?.internal_id || Number(req.user.schoolId) !== Number(req.schoolId))
    return res.status(403).json({ success: false, code: 'TENANT_REQUIRED', error: 'Sign in with your school account.' }); next(); });
mediaRouter.use(rateLimit({ windowMs: 60000, limit: 60, keyGenerator: req => req.user.internal_id, standardHeaders: 'draft-8', legacyHeaders: false }));
mediaRouter.post('/qr/resolve', wrap(req => service.resolve(req.body, req.user)));
mediaRouter.get('/playback/session/:id', wrap(req => service.playback(req.user, id(req.params.id))));
mediaRouter.patch('/playback/session/:id', wrap(req => service.progress(req.user, id(req.params.id), req.body)));
