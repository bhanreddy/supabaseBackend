import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
const require = createRequire(import.meta.url), request = require('../../../node_modules/supertest');
test('HTTP media boundary rejects anonymous, non-SuperAdmin, invalid schemas and rate-limits authenticated callers', async (t) => {
    t.mock.module('../db.js', { defaultExport: async () => [] });
    t.mock.module('../utils/logger.js', { defaultExport: { warn() { } } });
    t.mock.module('../middleware/auth.js', { namedExports: { requirePermission: () => (req,res,next) => req.user.allowed ? next() : res.sendStatus(403), requireAuth: (req, res, next) => req.user ? next() : res.status(401).json({ code: 'AUTH_REQUIRED' }) } });
    t.mock.module('../services/curriculum/platformAuthorAuth.js', { namedExports: { CURRICULUM_PERMISSIONS: { read: 'curriculum.read', author: 'curriculum.author' }, requireCurriculumPermission: permission => (req, res, next) => !req.platformAuthor ? res.status(401).json({ code: 'AUTH_REQUIRED' }) : permission === 'curriculum.author' && req.get('X-Test-DenyAuthor') ? res.status(403).json({ code: 'PERMISSION_DENIED' }) : next() } });
    const { adminMediaRouter, mediaRouter, smartLanding } = await import('../routes/mediaRoutes.js');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { if (req.get('X-Test-User')) {
        req.user = { internal_id: '11111111-1111-4111-8111-111111111111', schoolId: 1 };
        req.schoolId = 1;
    } if (req.get('X-Test-Role'))
        req.platformAuthor = { id: '22222222-2222-4222-8222-222222222222', role: req.get('X-Test-Role'), permissions: ['curriculum.read','curriculum.author'] }; next(); });
    app.get('/q/:code',smartLanding);
    app.use('/media', mediaRouter);
    app.use('/admin', adminMediaRouter);
    assert.equal((await request(app).post('/media/qr/resolve').send({})).status, 401);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'STAFF').send({})).status, 403);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'SUPER_ADMIN').send({ title: 'fake' })).status, 422);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'SUPER_ADMIN').set('X-Test-DenyAuthor', 'yes').send({})).status, 403);
    const blockedOp = '/admin/smartqr/v2/pools/11111111-1111-4111-8111-111111111111/';
    for (const op of ['provision','workbooks','lookup']) {
        const path='/admin/smartqr/v2/pools/'+op;
        assert.equal((await request(app).post(path).send({edition:'v1'})).status,401);
        assert.equal((await request(app).post(path).set('X-Test-Role','EDITOR').send({edition:'v1'})).status,403);
        assert.equal((await request(app).post(path).set('X-Test-Role','SUPER_ADMIN').send({target:200})).status,422);
        assert.equal((await request(app).post(blockedOp+op).set('X-Test-Role','SUPER_ADMIN').send({})).status,404);
    }
    for (const op of ['workbook','assignExcel','importExcel','readingDraft','readingRestore','lessonBind','lessonDraft','lessonApply','lessonRestore','lessonCancelExpansion','lessonSavePublish']) {
        const denied = await request(app).post(blockedOp + op).set('X-Test-Role','EDITOR').send({revision:1});
        assert.equal(denied.status,403);
        assert.equal(denied.headers['cache-control'],'private, no-store');
    }
    for (const op of ['readingApprove','readingPublish','lessonPublish','lessonSavePublish'])
        assert.equal((await request(app).post(blockedOp+op).set('X-Test-Role','SUPER_ADMIN').send({})).status,403);
    assert.equal((await request(app).post(blockedOp + 'publish').set('X-Test-Role','SUPER_ADMIN').send({})).status,403);
    assert.equal((await request(app).post(blockedOp + 'create').set('X-Test-Role','SUPER_ADMIN').send({})).status,404);
    const landing=await request(app).get('/q/NX-T-ABCDEFGH23');
    assert.equal(landing.status,200);
    assert.match(landing.text,/Open Scan in SchoolIMS/);
    assert.doesNotMatch(landing.text,/schoolims:|NX-|youtube|https:|href/);
    assert.equal((await request(app).get('/q/NX-T-ABCDEFGH23?redirect=x')).status,404);
    assert.equal((await request(app).get('/admin/smartqr').set('X-Test-Role','STAFF')).status,403);
    assert.equal((await request(app).post('/admin/smartqr/draft').set('X-Test-Role','SUPER_ADMIN').set('X-Test-DenyAuthor','yes')).status,403);
    assert.equal((await request(app).post('/media/smartqr/resolve').set('X-Test-User','yes')).status,403);
    const invalid = await request(app).post('/media/qr/resolve').set('X-Test-User', 'yes').send({ token: 'qr_bad', platform: 'android', appVersion: '1' });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.code, 'INVALID_REQUEST');
    assert.equal(invalid.headers['cache-control'], 'private, no-store');
    const spoofed = await request(app).post('/media/qr/resolve').set('X-Test-User', 'yes').send({ token: 'qr_' + 'a'.repeat(43), platform: 'android', appVersion: '1', school_id: 2 });
    assert.equal(spoofed.status, 422);
    let limited;
    for (let i = 0; i < 62; i++)
        limited = await request(app).post('/media/qr/resolve').set('X-Test-User', 'yes').send({});
    assert.equal(limited.status, 429);
    assert(limited.headers['retry-after']);
});
