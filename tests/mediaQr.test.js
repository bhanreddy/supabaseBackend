import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite, createFixture, createSql, authorId, legacySchoolUserId } from './support/authoringFixture.js';
import { newQrToken, createQrArtifact, qrSvg, decodeArtifact } from '../services/media/qrArtifact.js';
import { assertPolicy, ResolveSchema } from '../services/media/contracts.js';
import { encryptSource, decryptSource, createMediaProviders } from '../services/media/providers.js';
import { createMediaService } from '../services/media/mediaService.js';
const env = { MEDIA_LEARNING_ORIGIN: 'https://learn.nexsyrus.com', MEDIA_SOURCE_ENCRYPTION_KEY: 'c'.repeat(64) };
const source = { provider: 'youtube', videoId: 'AbCdEfGhI_1' };
const key = () => crypto.randomUUID();
const user = { internal_id: legacySchoolUserId, person_id: '22222222-2222-4222-8222-222222222222', schoolId: 1, roles: ['student'] };
test('tokens are opaque, high entropy, bounded and reject malformed inputs', () => { const tokens = new Set(Array.from({ length: 1000 }, newQrToken)); assert.equal(tokens.size, 1000); for (const token of tokens)
    assert.match(token, /^qr_[A-Za-z0-9_-]{43}$/); for (const token of ['1', 'qr_fake', newQrToken() + 'x', 'https://youtube.com/watch?v=AbCdEfGhI_1'])
    assert.equal(ResolveSchema.safeParse({ token, platform: 'android', appVersion: '1' }).success, false); });
test('every QR color/variant decodes; protected center and quiet zone survive print-like rendering', async () => { for (const accent of ['graphite', 'burgundy', 'blue', 'violet'])
    for (const variant of ['square', 'soft-rounded', 'premium-frame', 'minimal']) {
        const token = newQrToken(), a = await createQrArtifact(token, { accent, variant }, env);
        assert.equal(a.validation, 'VALID');
        assert.equal(a.artifact.quietZone, 4);
        assert.equal(await decodeArtifact(qrSvg(a.artifact), 420, .5), `${env.MEDIA_LEARNING_ORIGIN}/q/${token}`);
        assert(!JSON.stringify(a.artifact).includes(source.videoId));
    } });
test('source encryption detects modification; no silent default key', () => { const encrypted = encryptSource(source, env); assert(!encrypted.includes(source.videoId)); assert.deepEqual(decryptSource(encrypted, env), source); assert.throws(() => encryptSource(source, {}), { code: 'MEDIA_UNCONFIGURED' }); const parts = encrypted.split('.'); parts[3] = 'AAAA' + parts[3].slice(4); assert.throws(() => decryptSource(parts.join('.'), env), { code: 'SOURCE_UNAVAILABLE' }); });
test('audience policy denies each mismatched server context', () => { const context = { userId: 'learner', schoolId: 1, roles: ['student'], classIds: ['11111111-1111-4111-8111-111111111111'], gradeLevels: ['GRADE_4'], academicYearIds: [], curriculumVersionIds: [] }; assertPolicy({}, context); assertPolicy({ schoolIds: [1], roles: ['student'], gradeLevels: ['GRADE_4'] }, context); for (const policy of [{ schoolIds: [2] }, { roles: ['parent'] }, { gradeLevels: ['GRADE_5'] }, { academicYearIds: ['11111111-1111-4111-8111-111111111111'] }, { curriculumVersionIds: ['11111111-1111-4111-8111-111111111111'] }])
    assert.throws(() => assertPolicy(policy, context), { code: 'NO_ACCESS' }); assert.throws(() => assertPolicy({}, {}), { code: 'AUTH_REQUIRED' }); });
test('private adapter uses actual signer and bounded expiry; HLS without segment authorization fails closed', async () => { const calls = [], providers = createMediaProviders({ env, objectStoreFactory: () => ({ head: async () => ({ ContentType: 'video/mp4' }), downloadUrl: async (...args) => { calls.push(args); return 'https://private.test/signed?expires=600'; } }) }); const s = { provider: 'nexsyrus_cdn', storageKey: 'staging/assets/video.mp4', playbackMode: 'mp4' }; await providers.validateSource(s); const auth = await providers.resolvePlayback(s, {}); assert.equal(calls[0][2], 600); assert(Date.parse(auth.expiresAt) <= Date.now() + 600000); await assert.rejects(providers.resolvePlayback({ provider: 'hls', assetId: 'lesson', playbackMode: 'hls' }, {}), { code: 'CDN_UNCONFIGURED' }); const hls = createMediaProviders({ env: { ...env, MEDIA_AUTH_SERVICE_URL: 'https://signer.test', MEDIA_AUTH_SERVICE_SECRET: 'secret', MEDIA_PLAYBACK_HOSTS: 'cdn.test' }, fetcher: async () => new Response(JSON.stringify({ url: 'https://cdn.test/video.m3u8', expiresAt: new Date(Date.now() + 600000).toISOString() })) }); await assert.rejects(hls.resolvePlayback({ provider: 'hls', assetId: 'lesson', playbackMode: 'hls' }, {}), { code: 'SOURCE_UNAVAILABLE' }); });
test('real SQL golden path: create, verify, activate, resolve, progress, replacement, rollback, policy, revoke', async () => {
    const db = await createFixture();
    try {
        await db.exec(fs.readFileSync(new URL('./support/supabasePlatform.sql', import.meta.url), 'utf8'));
        await db.exec(`CREATE TABLE curriculum_resources(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),title varchar(250),description text,resource_type text,storage_provider text,language_code text);
    CREATE TABLE curriculum_lesson_resources(lesson_id uuid,resource_id uuid REFERENCES curriculum_resources(id),PRIMARY KEY(lesson_id,resource_id));
    CREATE TABLE students(id uuid PRIMARY KEY,person_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE parents(id uuid PRIMARY KEY,person_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE student_parents(student_id uuid,parent_id uuid,school_id int,deleted_at timestamptz,valid_from date,valid_to date);
    CREATE TABLE classes(id uuid PRIMARY KEY,code text,school_id int,deleted_at timestamptz);
    CREATE TABLE class_sections(id uuid PRIMARY KEY,class_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE student_enrollments(student_id uuid,class_section_id uuid,academic_year_id uuid,school_id int,deleted_at timestamptz,status text,start_date date,end_date date);
    CREATE FUNCTION pg_advisory_xact_lock(integer) RETURNS void LANGUAGE SQL AS 'SELECT';`);
        await db.exec(fs.readFileSync(new URL('../migrations/20261001_nexmaxx_secure_media_qr.sql', import.meta.url), 'utf8'));
        await db.exec('CREATE TABLE lms_materials(id uuid PRIMARY KEY,content_url text);');
        for(const file of ['20261221_nexmaxx_smartqr.sql','20261222_smartqr_scanner_only.sql','20261223_smartqr_video_links.sql','20261224_smartqr_excel.sql','20261225_nexy_read_aloud.sql','20261226_smartqr_lessons.sql','20261227_smartqr_subjects.sql','20261228_smartqr_expand.sql'])
            await db.exec(fs.readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
        const sql = createSql(db), service = createMediaService(sql, { env,providers:createMediaProviders({env,fetcher:async()=>new Response(JSON.stringify({title:'Test video',type:'video'}))}) }), actor = { actorId: authorId, key: key() };
        const created = await service.create({ title: 'Understanding 5-Digit Numbers', internalName: 'g4-numbers', description: 'See how 5-digit numbers are formed.', durationSeconds: 100, source: { provider: 'youtube', url: 'https://youtu.be/AbCdEfGhI_1?si=tracking' } }, actor);
        assert.equal((await service.create({ title: 'Understanding 5-Digit Numbers', internalName: 'g4-numbers', description: 'See how 5-digit numbers are formed.', durationSeconds: 100, source: { provider: 'youtube', url: 'https://youtu.be/AbCdEfGhI_1?si=tracking' } }, actor)).id, created.id);
        await assert.rejects(service.create({ title: 'Duplicate', internalName: 'dup', source }, { actorId: authorId, key: key() }), { code: 'SOURCE_ALREADY_EXISTS' });
        const qr = await service.createQr(created.id, { displayCode: 'NEX-MATH-04-CH01-001' }, { actorId: authorId, key: key() });
        const artifact = await service.artifact(qr.id), token = new URL(artifact.artifact.payload).pathname.split('/').at(-1);
        assert.equal((await service.detail(created.id)).qrs[0].displayCode,'NEX-MATH-04-CH01-001');
        const request = { token, platform: 'android', appVersion: '1' };
        await assert.rejects(service.resolve(request, user), { code: 'RESOURCE_UNAVAILABLE' });
        await service.changeQr(qr.id, 'activate', { reason: 'Verified for print' }, { actorId: authorId, key: key() });
        const d = await service.resolve(request, user);
        assert.equal(d.playbackAuthorization.videoId, source.videoId);
        assert(!JSON.stringify(await service.detail(created.id)).includes(source.videoId));
        await assert.rejects(service.playback({ ...user, schoolId: 2 }, d.sessionId), { code: 'SESSION_NOT_FOUND' });
        await db.exec(`UPDATE media_playback_sessions SET last_seen_at=now()-interval '42 seconds' WHERE id='${d.sessionId}'`);
        const eventId = key();
        await service.progress(user, d.sessionId, { eventId, event: 'playback_started', positionSeconds: 42, watchedSeconds: 42 });
        assert.equal((await service.progress(user, d.sessionId, { eventId, event: 'playback_started', positionSeconds: 42, watchedSeconds: 42 })).replay, true);
        const resumed = await service.resolve(request, user);
        assert.equal(resumed.progress.positionSeconds, 42);
        await service.update(created.id,{status:'PAUSED',reason:'Editorial review'},{actorId:authorId,key:key()});assert.equal((await service.artifact(qr.id)).resourceStatus,'PAUSED');await assert.rejects(service.playback(user,d.sessionId),{code:'RESOURCE_UNAVAILABLE'});await service.update(created.id,{status:'ACTIVE',reason:'Review complete'},{actorId:authorId,key:key()});
        await service.update(created.id, { description: 'Updated curriculum description', reason: 'Editorial correction' }, { actorId: authorId, key: key() });
        assert.equal((await service.detail(created.id)).description, 'Updated curriculum description');
        const next = await service.replace(created.id, { source: { provider: 'youtube', url: 'https://youtube.com/shorts/ZbCdEfGhI_2' }, expectedVersion: 1,durationSeconds:120, reason: 'Updated explanation' }, { actorId: authorId, key: key() });
        assert.equal(next.version, 2);
        await assert.rejects(service.playback(user, d.sessionId), { code: 'RESOURCE_REPLACED' });
        await assert.rejects(service.progress(user, d.sessionId, { eventId: key(), event: 'progress', positionSeconds: 45, watchedSeconds: 45 }), { code: 'RESOURCE_REPLACED' });
        const v2 = await service.resolve(request, user);
        assert.equal(v2.sourceVersionId, next.id);
        assert.equal(v2.progress.positionSeconds, 0);assert.equal(v2.duration,120);
        assert.equal((await service.artifact(qr.id)).artifact.payload, artifact.artifact.payload);
        await service.restore(qr.id, d.sourceVersionId, 'Restore original', { actorId: authorId, key: key() });
        const restored=await service.resolve(request,user);assert.equal(restored.sourceVersionId,d.sourceVersionId);assert.equal(restored.duration,100);
        await service.changeQr(qr.id, 'policy', { reason: 'School restriction', policy: { schoolIds: [2] } }, { actorId: authorId, key: key() });
        await assert.rejects(service.resolve(request, user), { code: 'NO_ACCESS' });
        await service.changeQr(qr.id, 'revoke', { reason: 'Retired' }, { actorId: authorId, key: key() });
        await assert.rejects(service.resolve(request, user), { code: 'RESOURCE_REVOKED' });
        await assert.rejects(service.changeQr(qr.id, 'activate', { reason: 'Try reactivation' }, { actorId: authorId, key: key() }), { code: 'RESOURCE_REVOKED' });
        await assert.rejects(db.exec(`UPDATE media_qr_codes SET status='ACTIVE' WHERE id='${qr.id}'`),/cannot be reactivated/);
        await assert.rejects(db.exec(`UPDATE media_qr_codes SET public_token='${newQrToken()}' WHERE id='${qr.id}'`),/immutable/);
        const auditLog = (await service.detail(created.id)).auditLog;
        assert(auditLog.some(e => e.action === 'QR_REVOKE'));
        assert(auditLog.some(e => e.action === 'QR_DESTINATION_CHANGED'));
        await assert.rejects(db.exec(`DELETE FROM curriculum_audit_logs WHERE entity_type='MEDIA_QR'`), /append-only/);
        const counts = await service.usage();
        assert(counts.total_scans >= 6);
        assert.equal(counts.video_starts, 1);
        assert(counts.failed_scans >= 3);
        await assert.rejects(db.exec(`UPDATE media_sources SET reason='tamper' WHERE id='${next.id}'`), /immutable/);
        await db.exec(`UPDATE internal_users SET role='STUDENT' WHERE id='${authorId}'`);
        await assert.rejects(service.createQr(created.id, { displayCode: 'NOT-ALLOWED' }, { actorId: authorId, key: key() }), { code: 'MEDIA_ADMIN_REQUIRED' });
        await db.exec('SET ROLE authenticated');
        await assert.rejects(db.exec('SELECT * FROM media_sources'), /permission denied/);
        await db.exec('RESET ROLE');
    }
    finally {
        await db.close();
    }
});
test('parent policy cannot mix class from one child and grade from another', () => { const c1 = '11111111-1111-4111-8111-111111111111', c2 = '22222222-2222-4222-8222-222222222222'; const context = { userId: 'parent', schoolId: 1, roles: ['parent'], classIds: [c1, c2], gradeLevels: ['GRADE_4', 'GRADE_5'], academicYearIds: [], curriculumVersionIds: [], enrollments: [{ class_id: c1, code: 'GRADE_4' }, { class_id: c2, code: 'GRADE_5' }] }; assertPolicy({ classIds: [c1], gradeLevels: ['GRADE_4'] }, context); assert.throws(() => assertPolicy({ classIds: [c1], gradeLevels: ['GRADE_5'] }, context), { code: 'NO_ACCESS' }); });

test('YouTube creation validates provider availability without exposing its reference',async()=>{let requested;const p=createMediaProviders({env,fetcher:async url=>{requested=url;return new Response(JSON.stringify({title:'Place value',type:'video'}));}});await p.validateSource(source);assert.equal(new URL(requested).hostname,'www.youtube.com');assert.equal((await p.getMetadata(source)).title,'Place value');const unavailable=createMediaProviders({env,fetcher:async()=>new Response('Unavailable',{status:404})});await assert.rejects(unavailable.validateSource(source),{code:'SOURCE_UNAVAILABLE',statusCode:422});});
