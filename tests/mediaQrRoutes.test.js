import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
const require = createRequire(import.meta.url), request = require('../../../node_modules/supertest');
test('HTTP media boundary rejects anonymous, non-SuperAdmin, invalid schemas and rate-limits authenticated callers', async (t) => {
    t.mock.module('../db.js', { defaultExport: async () => [] });
    t.mock.module('../utils/logger.js', { defaultExport: { warn() { } } });
    t.mock.module('../middleware/auth.js', { namedExports: { requireAuth: (req, res, next) => req.user ? next() : res.status(401).json({ code: 'AUTH_REQUIRED' }) } });
    t.mock.module('../services/curriculum/platformAuthorAuth.js', { namedExports: { CURRICULUM_PERMISSIONS: { read: 'curriculum.read', author: 'curriculum.author' }, requireCurriculumPermission: permission => (req, res, next) => !req.platformAuthor ? res.status(401).json({ code: 'AUTH_REQUIRED' }) : permission === 'curriculum.author' && req.get('X-Test-DenyAuthor') ? res.status(403).json({ code: 'PERMISSION_DENIED' }) : next() } });
    const { adminMediaRouter, mediaRouter } = await import('../routes/mediaRoutes.js');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { if (req.get('X-Test-User')) {
        req.user = { internal_id: '11111111-1111-4111-8111-111111111111', schoolId: 1 };
        req.schoolId = 1;
    } if (req.get('X-Test-Role'))
        req.platformAuthor = { id: '22222222-2222-4222-8222-222222222222', role: req.get('X-Test-Role') }; next(); });
    app.use('/media', mediaRouter);
    app.use('/admin', adminMediaRouter);
    assert.equal((await request(app).post('/media/qr/resolve').send({})).status, 401);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'STAFF').send({})).status, 403);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'SUPER_ADMIN').send({ title: 'fake' })).status, 422);
    assert.equal((await request(app).post('/admin').set('X-Test-Role', 'SUPER_ADMIN').set('X-Test-DenyAuthor', 'yes').send({})).status, 403);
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
