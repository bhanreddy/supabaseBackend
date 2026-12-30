import { createSmartQrService } from './smartQrService.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { CreateMediaSchema, ReplaceSourceSchema, CreateQrSchema, QrChangeSchema, ResolveSchema, ProgressSchema, ListSchema, assertPolicy, fail } from './contracts.js';
import { createMediaProviders, encryptSource, decryptSource, sourceIdentity } from './providers.js';
import { newQrToken, createQrArtifact, artifactChecksum, brandLegacyArtifact } from './qrArtifact.js';
import { writeAudit } from '../curriculum/curriculumAuthoringService.js';
import { reserveReceipt } from '../curriculum/authoringReceipt.js';
const publicResource = r => ({ id: r.id, title: r.title, description: r.description, language: r.language_code, status: r.status, internalName: r.internal_name, durationSeconds: r.duration_seconds, tags: r.tags });
export function createMediaService(sql, { env = process.env, providers = createMediaProviders({ env }), artifactFactory = (token, style) => createQrArtifact(token, style, env) } = {}) {
    async function authority(tx, actorId) { const [actor] = await tx `SELECT id,role,status FROM public.internal_users WHERE id=${actorId}`; if (!actor || actor.status !== 'ACTIVE' || !['FOUNDER', 'SUPER_ADMIN'].includes(actor.role))
        throw fail(403, 'MEDIA_ADMIN_REQUIRED', 'Only SuperAdmin can manage canonical media.'); }
    async function mutation(actorId, key, operation, body, fn) { return sql.begin(async (tx) => { await authority(tx, actorId); const receipt = await reserveReceipt(tx, actorId, operation, key, body); if (receipt.replay)
        return receipt.replay; return receipt.finish(await fn(tx)); }); }
    async function audit(tx, actorId, action, id, before, after, reason) { return writeAudit(tx, { internalUserId: actorId, action, entityType: 'MEDIA_QR', entityId: id, beforeState: before, afterState: after, reason }); }
    async function activeResource(tx, id, lock = false) { const rows = lock ? await tx `SELECT r.id,r.title,r.description,r.language_code,m.status,m.internal_name,m.duration_seconds,m.tags FROM public.curriculum_resources r JOIN public.media_resources m ON m.resource_id=r.id AND m.access_policy IS NULL WHERE r.id=${id} FOR UPDATE OF m` : await tx `SELECT r.id,r.title,r.description,r.language_code,m.status,m.internal_name,m.duration_seconds,m.tags FROM public.curriculum_resources r JOIN public.media_resources m ON m.resource_id=r.id AND m.access_policy IS NULL WHERE r.id=${id}`; if (!rows[0])
        throw fail(404, 'RESOURCE_NOT_FOUND', 'Media resource was not found.'); return rows[0]; }
    async function sourceInsert(tx, id, source, version, reason, actorId,duration=null) { const [row] = await tx `INSERT INTO public.media_sources(resource_id,version,provider,playback_mode,source_identity,encrypted_source_reference,reason,created_by_internal_user_id,duration_seconds) VALUES(${id},${version},${source.provider},${source.provider === 'youtube' ? 'youtube' : source.playbackMode},${sourceIdentity(source)},${encryptSource(source, env)},${reason},${actorId},${duration}) RETURNING id,version,provider,playback_mode`; return row; }
    async function duplicate(tx, source, id = null) {
        // Serialize identical source creations, including on different instances.
        await tx `SELECT pg_advisory_xact_lock(hashtext(${sourceIdentity(source)}))`;
        const [protectedSource] = await tx `SELECT 1 FROM public.media_sources s JOIN public.media_resources m USING(resource_id)
          WHERE m.access_policy IS NOT NULL AND NOT EXISTS(SELECT 1 FROM smartqr_assets a WHERE a.source_id=s.id AND a.delivery='linked') AND s.source_identity=${sourceIdentity(source)} LIMIT 1`;
        if(protectedSource) throw fail(403,'SCANNER_ONLY','Open Scan in SchoolIMS.');
        const [existing] = await tx `SELECT resource_id FROM public.media_sources s WHERE NOT EXISTS(SELECT 1 FROM smartqr_assets a WHERE a.source_id=s.id AND a.delivery='linked') AND source_identity=${sourceIdentity(source)} AND (${id}::uuid IS NULL OR resource_id<>${id}) LIMIT 1`;
        if (existing)
            throw Object.assign(fail(409, 'SOURCE_ALREADY_EXISTS', 'This video already exists. Use its existing resource and add a curriculum mapping.'), { resourceId: existing.resource_id });
    }
    async function userContext(tx, user) {
        const schoolId = Number(user.schoolId);
        if (!user.internal_id || !Number.isSafeInteger(schoolId) || schoolId <= 0)
            throw fail(401, 'AUTH_REQUIRED', 'Sign in to SIMS to open this resource.');
        const enrollments = await tx `SELECT DISTINCT cs.class_id,c.code,e.academic_year_id FROM public.student_enrollments e
      JOIN public.students s ON s.id=e.student_id AND s.school_id=e.school_id AND s.deleted_at IS NULL
      JOIN public.class_sections cs ON cs.id=e.class_section_id AND cs.school_id=e.school_id AND cs.deleted_at IS NULL
      JOIN public.classes c ON c.id=cs.class_id AND c.school_id=cs.school_id AND c.deleted_at IS NULL
      WHERE e.school_id=${schoolId} AND e.deleted_at IS NULL AND e.status='active' AND e.start_date<=CURRENT_DATE AND (e.end_date IS NULL OR e.end_date>=CURRENT_DATE)
      AND (s.person_id=${user.person_id} OR EXISTS(SELECT 1 FROM public.student_parents sp JOIN public.parents p ON p.id=sp.parent_id AND p.school_id=sp.school_id AND p.deleted_at IS NULL WHERE sp.student_id=s.id AND sp.school_id=${schoolId} AND sp.deleted_at IS NULL AND p.person_id=${user.person_id} AND (sp.valid_from IS NULL OR sp.valid_from<=CURRENT_DATE) AND (sp.valid_to IS NULL OR sp.valid_to>=CURRENT_DATE)))`;
        const versions = await tx `SELECT curriculum_version_id FROM public.school_curriculum_assignments WHERE school_id=${schoolId} AND status='ACTIVE' AND effective_from<=CURRENT_DATE AND (effective_until IS NULL OR effective_until>=CURRENT_DATE)`;
        return { enrollments, userId: user.internal_id, schoolId, roles: user.roles || [], classIds: enrollments.map(e => e.class_id), gradeLevels: enrollments.map(e => e.code).filter(c => /^(NURSERY|LKG|UKG|GRADE_(?:[1-9]|1[0-2]))$/.test(c || '')), academicYearIds: enrollments.map(e => e.academic_year_id), curriculumVersionIds: versions.map(v => v.curriculum_version_id) };
    }
    function qrAvailable(qr) { if (!qr)
        throw fail(404, 'INVALID_QR', "This isn't a NEX MAXX learning code."); if (qr.status === 'REVOKED')
        throw fail(410, 'RESOURCE_REVOKED', 'This learning resource is no longer available.'); if (qr.status !== 'ACTIVE' || qr.resource_status !== 'ACTIVE')
        throw fail(409, 'RESOURCE_UNAVAILABLE', 'This learning resource is temporarily unavailable.'); }
    async function scan(tx, qrId, context, input, result, sessionId = null) { await tx `INSERT INTO public.media_qr_scan_events(qr_id,user_id,school_id,session_id,platform,app_version,result,scan_context) VALUES(${qrId},${context.userId},${context.schoolId},${sessionId},${input.platform},${input.appVersion},${result},${input.scanContext})`; }
    async function authorizedSession(user, id, transaction = null) {
        const work = async (tx) => {
            const context = await userContext(tx, user), [row] = await tx `SELECT p.*,q.status,q.access_policy,m.status AS resource_status,b.source_id AS current_source_id,s.encrypted_source_reference,r.title,r.description,r.language_code,s.duration_seconds FROM public.media_playback_sessions p JOIN public.media_qr_codes q ON q.id=p.qr_id JOIN public.media_resources m ON m.resource_id=p.resource_id AND m.access_policy IS NULL JOIN public.curriculum_resources r ON r.id=m.resource_id JOIN public.media_sources s ON s.id=p.source_id LEFT JOIN public.media_qr_bindings b ON b.qr_id=q.id AND b.ends_at IS NULL WHERE p.id=${id} AND p.user_id=${context.userId} AND p.school_id=${context.schoolId} FOR SHARE OF q,m`;
            if (!row)
                throw fail(404, 'SESSION_NOT_FOUND', 'Playback session was not found.');
            qrAvailable(row);
            assertPolicy(row.access_policy, context);
            if (new Date(row.expires_at) <= new Date())
                throw fail(401, 'SESSION_EXPIRED', 'Reopen this learning code to continue.');
            if (row.current_source_id !== row.source_id)
                throw fail(409, 'RESOURCE_REPLACED', 'The video has been updated. Reopen this learning code.');
            return { row, context };
        };
        return transaction ? work(transaction) : sql.begin(work);
    }
    async function playbackDescriptor(row, context) {
        const auth = await providers.resolvePlayback(decryptSource(row.encrypted_source_reference, env), { ...context, resourceId: row.resource_id, sessionId: row.id });
        const curriculum = await sql `SELECT l.title AS lesson,c.title AS chapter,o.standard_grade_level AS grade,o.canonical_subject_name AS subject FROM public.curriculum_lesson_resources lr JOIN public.curriculum_master_lessons l ON l.id=lr.lesson_id JOIN public.curriculum_master_chapters c ON c.id=l.chapter_id JOIN public.curriculum_master_units u ON u.id=c.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE lr.resource_id=${row.resource_id} LIMIT 10`;
        return { resourceId: row.resource_id, sourceVersionId: row.source_id, qrId: row.qr_id, sessionId: row.id, title: row.title, subtitle: row.description, duration: row.duration_seconds, provider: auth.provider, playbackMode: auth.playbackMode, playbackAuthorization: auth, progress: { positionSeconds: Number(row.last_position_seconds), watchedSeconds: Number(row.watched_seconds), completionPercentage: Number(row.completion_percentage) }, metadata: { origin: 'NEX MAXX Book', language: row.language_code, curriculum } };
    }
    return {
        smart: createSmartQrService(sql,{env,providers,mutation,authority,audit,sourceInsert,playbackDescriptor,persistProgress}),
        async create(input, { actorId, key }) {
            const body = CreateMediaSchema.parse(input);
            await providers.validateSource(body.source);
            return mutation(actorId, key, 'media.create', body, async (tx) => {
                await duplicate(tx, body.source);
                const [r] = await tx `INSERT INTO public.curriculum_resources(title,description,resource_type,storage_provider,language_code) VALUES(${body.title},${body.description},'VIDEO','SECURE_MEDIA',${body.language}) RETURNING id`;
                await tx `INSERT INTO public.media_resources(resource_id,internal_name,duration_seconds,tags,created_by_internal_user_id) VALUES(${r.id},${body.internalName},${body.durationSeconds || null},${body.tags},${actorId})`;
                for (const lesson of body.lessonIds)
                    await tx `INSERT INTO public.curriculum_lesson_resources(lesson_id,resource_id) VALUES(${lesson},${r.id})`;
                const source = await sourceInsert(tx, r.id, body.source, 1, 'Initial source', actorId,body.durationSeconds||null);
                await audit(tx, actorId, 'MEDIA_CREATED', r.id, null, { resourceId: r.id, sourceId: source.id }, 'Initial source');
                return { ...publicResource(await activeResource(tx, r.id)), source };
            });
        },
        async update(id, input, { actorId, key }) { const b = z.object({ title: z.string().trim().min(1).max(250).optional(), description: z.string().trim().max(2000).optional(), language: z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/).optional(), status:z.enum(['ACTIVE','PAUSED','ARCHIVED']).optional(), reason: z.string().trim().min(1).max(2000) }).strict().parse(input); return mutation(actorId, key, 'media.update', { id, ...b }, async (tx) => { const before = await activeResource(tx, id, true); await tx `UPDATE public.curriculum_resources SET title=COALESCE(${b.title || null},title),description=COALESCE(${b.description ?? null},description),language_code=COALESCE(${b.language || null},language_code) WHERE id=${id}`; await tx `UPDATE public.media_resources SET status=COALESCE(${b.status||null},status),updated_at=now() WHERE resource_id=${id}`; const after = publicResource(await activeResource(tx, id)); await audit(tx, actorId, 'MEDIA_METADATA_CHANGED', id, publicResource(before), after, b.reason); return after; }); },
        async addMapping(id, input, { actorId, key }) { const b = z.object({ lessonIds: z.array(z.uuid()).min(1).max(100), reason: z.string().trim().min(1).max(2000) }).strict().parse(input); return mutation(actorId, key, 'media.mapping', { id, ...b }, async (tx) => { await activeResource(tx, id, true); for (const lessonId of b.lessonIds)
            await tx `INSERT INTO public.curriculum_lesson_resources(lesson_id,resource_id) VALUES(${lessonId},${id}) ON CONFLICT DO NOTHING`; await audit(tx, actorId, 'MEDIA_MAPPING_ADDED', id, null, { lessonIds: b.lessonIds }, b.reason); return { id, lessonIds: b.lessonIds }; }); },
        async list(query) {
            const q = ListSchema.parse(query);
            const rows = await sql `SELECT r.id,r.title,r.description,r.language_code,m.status,m.internal_name,m.duration_seconds,m.tags,
      (SELECT max(version) FROM public.media_sources WHERE resource_id=r.id) AS source_version,
      (SELECT jsonb_agg(jsonb_build_object('id',q.id,'displayCode',q.display_code,'status',q.status) ORDER BY q.created_at) FROM public.media_qr_codes q WHERE q.resource_id=r.id) AS qrs
      FROM public.curriculum_resources r JOIN public.media_resources m ON m.resource_id=r.id AND m.access_policy IS NULL WHERE (${q.after || null}::uuid IS NULL OR r.id>${q.after || null}) AND (r.title ILIKE ${'%' + q.search + '%'} OR EXISTS(SELECT 1 FROM public.media_qr_codes q WHERE q.resource_id=r.id AND q.display_code ILIKE ${'%' + q.search + '%'})) ORDER BY r.id LIMIT ${q.limit + 1}`;
            const items = rows.slice(0, q.limit);
            return { items: items.map(r => ({ ...publicResource(r), sourceVersion: Number(r.source_version), qrs: r.qrs || [] })), nextCursor: rows.length > q.limit ? items.at(-1).id : null };
        },
        async detail(id) { const resource = await activeResource(sql, id); const sources = await sql `SELECT id,version,provider,playback_mode,duration_seconds,reason,created_at FROM public.media_sources WHERE resource_id=${id} ORDER BY version DESC LIMIT 100`; const qrs = await sql `SELECT q.id,q.display_code AS "displayCode",q.status,q.access_policy,q.style_config,q.validated_at,b.source_id,s.version AS source_version FROM public.media_qr_codes q LEFT JOIN public.media_qr_bindings b ON b.qr_id=q.id AND b.ends_at IS NULL LEFT JOIN public.media_sources s ON s.id=b.source_id WHERE q.resource_id=${id} ORDER BY q.created_at DESC LIMIT 100`; const mapping = await sql `SELECT l.id AS lesson_id,l.title AS lesson,c.title AS chapter,o.standard_grade_level,o.canonical_subject_name,o.curriculum_version_id FROM public.curriculum_lesson_resources lr JOIN public.curriculum_master_lessons l ON l.id=lr.lesson_id JOIN public.curriculum_master_chapters c ON c.id=l.chapter_id JOIN public.curriculum_master_units u ON u.id=c.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE lr.resource_id=${id} LIMIT 100`; const auditLog = await sql `SELECT action,before_state,after_state,reason,created_at,actor_internal_user_id FROM public.curriculum_audit_logs WHERE entity_type='MEDIA_QR' AND (entity_id=${id} OR entity_id IN(SELECT id FROM public.media_qr_codes WHERE resource_id=${id})) ORDER BY created_at DESC LIMIT 50`; return { ...publicResource(resource), sources, qrs, mapping, auditLog }; },
        async replace(id, input, { actorId, key }) {
            const b = ReplaceSourceSchema.parse(input);
            await providers.validateSource(b.source);
            return mutation(actorId, key, 'media.replace', { id, ...b }, async (tx) => {
                await activeResource(tx, id, true);
                await duplicate(tx, b.source, id);
                const [latest] = await tx `SELECT max(version)::int AS version FROM public.media_sources WHERE resource_id=${id}`;
                if (latest.version !== b.expectedVersion)
                    throw fail(409, 'SOURCE_VERSION_CONFLICT', 'Reload the current source revision before replacing it.');
                const next = await sourceInsert(tx, id, b.source, latest.version + 1, b.reason, actorId,b.durationSeconds||null);
                const bindings = await tx `UPDATE public.media_qr_bindings SET ends_at=now() WHERE resource_id=${id} AND ends_at IS NULL RETURNING qr_id,source_id`;
                for (const binding of bindings) {
                    await tx `INSERT INTO public.media_qr_bindings(resource_id,qr_id,source_id,changed_by_internal_user_id,reason) VALUES(${id},${binding.qr_id},${next.id},${actorId},${b.reason})`;
                    await audit(tx, actorId, 'QR_DESTINATION_CHANGED', binding.qr_id, { sourceId: binding.source_id }, { sourceId: next.id }, b.reason);
                }
                await tx `UPDATE public.media_resources SET duration_seconds=${b.durationSeconds||null},updated_at=now() WHERE resource_id=${id}`;
                await audit(tx, actorId, 'MEDIA_SOURCE_CHANGED', id, { version: latest.version }, { sourceId: next.id, version: next.version }, b.reason);
                return next;
            });
        },
        async restore(qrId, sourceId, reason, { actorId, key }) { if (!reason?.trim())
            throw fail(422, 'REASON_REQUIRED', 'Explain why this version is being restored.'); return mutation(actorId, key, 'media.restore', { qrId, sourceId, reason }, async (tx) => { const [q] = await tx `SELECT resource_id,status FROM public.media_qr_codes WHERE id=${qrId}`; if (!q)
            throw fail(404, 'QR_NOT_FOUND', 'Learning code was not found.'); await activeResource(tx, q.resource_id, true); if (q.status === 'REVOKED')
            throw fail(410, 'RESOURCE_REVOKED', 'Revoked codes cannot be restored.'); const [s] = await tx `SELECT id FROM public.media_sources WHERE id=${sourceId} AND resource_id=${q.resource_id}`; if (!s)
            throw fail(422, 'SOURCE_MISMATCH', 'Choose a source revision from this resource.'); const old = await tx `UPDATE public.media_qr_bindings SET ends_at=now() WHERE qr_id=${qrId} AND ends_at IS NULL RETURNING source_id`; await tx `INSERT INTO public.media_qr_bindings(resource_id,qr_id,source_id,changed_by_internal_user_id,reason) VALUES(${q.resource_id},${qrId},${sourceId},${actorId},${reason})`; await audit(tx, actorId, 'QR_DESTINATION_RESTORED', qrId, { sourceId: old[0]?.source_id }, { sourceId }, reason); return { qrId, sourceId }; }); },
        async createQr(id, input, { actorId, key }) {
            const b = CreateQrSchema.parse(input), token = newQrToken(), verified = await artifactFactory(token, b.style);
            return mutation(actorId, key, 'media.qr.create', { id, ...b }, async (tx) => {
                await activeResource(tx, id, true);
                const [source] = await tx `SELECT id FROM public.media_sources WHERE resource_id=${id} ORDER BY version DESC LIMIT 1`;
                if (!source)
                    throw fail(409, 'SOURCE_REQUIRED', 'Add a validated video source first.');
                const [qr] = await tx `INSERT INTO public.media_qr_codes(resource_id,public_token,display_code,access_policy,style_config,artifact,validation_checksum,validated_at,created_by_internal_user_id) VALUES(${id},${token},${b.displayCode},${tx.json(b.policy)},${tx.json(b.style)},${tx.json(verified.artifact)},${verified.checksum},now(),${actorId}) RETURNING id,display_code,status`;
                await tx `INSERT INTO public.media_qr_bindings(resource_id,qr_id,source_id,changed_by_internal_user_id,reason) VALUES(${id},${qr.id},${source.id},${actorId},'Initial binding')`;
                await audit(tx, actorId, 'QR_GENERATED', qr.id, null, { status: 'DRAFT', resourceId: id }, 'Decoder verified');
                return qr;
            });
        },
        async changeQr(id, action, input, { actorId, key }) { const b = QrChangeSchema.parse(input); if (!['activate', 'pause', 'archive', 'revoke', 'policy'].includes(action))
            throw fail(422, 'INVALID_ACTION', 'Choose a valid QR action.'); return mutation(actorId, key, 'media.qr.' + action, { id, ...b }, async (tx) => { const [pre] = await tx `SELECT resource_id FROM public.media_qr_codes WHERE id=${id}`; if (!pre)
            throw fail(404, 'QR_NOT_FOUND', 'Learning code was not found.'); await activeResource(tx, pre.resource_id, true); const [q] = await tx `SELECT * FROM public.media_qr_codes WHERE id=${id} FOR UPDATE`; if (q.status === 'REVOKED')
            throw fail(410, 'RESOURCE_REVOKED', 'Revoked learning codes cannot be reactivated.'); if (action === 'activate' && artifactChecksum(q.artifact) !== q.validation_checksum)
            throw fail(422, 'QR_VALIDATION_FAILED', 'QR verification failed. Publishing is blocked.'); const status = { activate: 'ACTIVE', pause: 'PAUSED', archive: 'ARCHIVED', revoke: 'REVOKED' }[action] || q.status; const policy = action === 'policy' ? b.policy : q.access_policy; if (!policy)
            throw fail(422, 'POLICY_REQUIRED', 'Provide an access policy.'); await tx `UPDATE public.media_qr_codes SET status=${status},access_policy=${tx.json(policy)},updated_at=now(),revoked_at=CASE WHEN ${status}='REVOKED' THEN now() ELSE revoked_at END WHERE id=${id}`; await audit(tx, actorId, 'QR_' + action.toUpperCase(), id, { status: q.status, policy: q.access_policy }, { status, policy }, b.reason); return { id, status }; }); },
        async artifact(qrId) { const [q] = await sql `SELECT q.id,q.resource_id,q.status,q.artifact,q.validation_checksum,m.status AS resource_status,s.duration_seconds FROM public.media_qr_codes q JOIN public.media_resources m ON m.resource_id=q.resource_id AND m.access_policy IS NULL LEFT JOIN public.media_qr_bindings b ON b.qr_id=q.id AND b.ends_at IS NULL LEFT JOIN public.media_sources s ON s.id=b.source_id WHERE q.id=${qrId}`; if (!q)
            throw fail(404, 'QR_NOT_FOUND', 'Learning code was not found.'); if (artifactChecksum(q.artifact) !== q.validation_checksum)
            throw fail(422, 'QR_VALIDATION_FAILED', 'Stored QR failed its integrity check.'); const branded=await brandLegacyArtifact(q.artifact); return { qrId: q.id, resourceId: q.resource_id, status: q.status, resourceStatus:q.resource_status,durationSeconds:q.duration_seconds, artifact: branded.artifact, checksum: branded.checksum, validation: 'VALID' }; },
        async resolve(input, user) {
            const b = ResolveSchema.parse(input);
            const session = await sql.begin(async (tx) => {
                const context = await userContext(tx, user), [qr] = await tx `SELECT q.id,q.resource_id,q.status,q.access_policy,m.status AS resource_status FROM public.media_qr_codes q JOIN public.media_resources m ON m.resource_id=q.resource_id AND m.access_policy IS NULL WHERE q.public_token=${b.token} FOR SHARE OF q,m`;
                try {
                    qrAvailable(qr);
                    assertPolicy(qr.access_policy, context);
                }
                catch (e) {
                    await scan(tx, qr?.id || null, context, b, e.code);
                    return { error: e };
                }
                const [binding] = await tx `SELECT source_id FROM public.media_qr_bindings WHERE qr_id=${qr.id} AND ends_at IS NULL`;
                if (!binding) {
                    await scan(tx, qr.id, context, b, 'SOURCE_UNAVAILABLE');
                    return { error: fail(409, 'SOURCE_UNAVAILABLE', 'This learning resource is unavailable.') };
                }
                const [previous] = await tx `SELECT last_position_seconds,watched_seconds,completion_percentage FROM public.media_playback_sessions WHERE user_id=${context.userId} AND school_id=${context.schoolId} AND source_id=${binding.source_id} AND qr_id IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1`;
                const [created] = await tx `INSERT INTO public.media_playback_sessions(qr_id,resource_id,source_id,user_id,school_id,last_position_seconds,watched_seconds,completion_percentage) VALUES(${qr.id},${qr.resource_id},${binding.source_id},${context.userId},${context.schoolId},${previous?.last_position_seconds || 0},${previous?.watched_seconds || 0},${previous?.completion_percentage || 0}) RETURNING id`;
                await scan(tx, qr.id, context, b, 'RESOLVED', created.id);
                return created;
            });
            if (session.error)
                throw session.error;
            try {
                return await this.playback(user, session.id);
            }
            catch (e) {
                await sql `INSERT INTO public.media_playback_events(id,session_id,event,position_seconds) VALUES(${crypto.randomUUID()},${session.id},'playback_failed',0)`;
                throw e;
            }
        },
        async playback(user, id) { const { row, context } = await authorizedSession(user, id); const descriptor = await playbackDescriptor(row, context); await authorizedSession(user, id); return descriptor; },
        async progress(user, id, input) {
            const b = ProgressSchema.parse(input);
            return sql.begin(async (tx) => {
                await authorizedSession(user, id, tx);
                const [session] = await tx `SELECT p.*,s.duration_seconds FROM public.media_playback_sessions p JOIN public.media_sources s ON s.id=p.source_id WHERE p.id=${id} AND p.user_id=${user.internal_id} AND p.school_id=${Number(user.schoolId)} FOR UPDATE OF p`;
                if (!session)
                    throw fail(404, 'SESSION_NOT_FOUND', 'Playback session was not found.');
                return persistProgress(tx,user,id,b,session);
            });
        },
        async usage() { const [scans] = await sql `SELECT count(*)::int AS total_scans,count(DISTINCT user_id)::int AS unique_learners,count(*) FILTER(WHERE result<>'RESOLVED')::int AS failed_scans FROM public.media_qr_scan_events WHERE created_at>=now()-interval '30 days'`; const [plays] = await sql `SELECT count(*) FILTER(WHERE playback_started_at IS NOT NULL)::int AS video_starts,count(*) FILTER(WHERE completed_at IS NOT NULL)::int AS completions,COALESCE(avg(completion_percentage) FILTER(WHERE playback_started_at IS NOT NULL),0) AS average_watch_percentage FROM public.media_playback_sessions WHERE started_at>=now()-interval '30 days'`; const top = await sql `SELECT q.id,q.display_code,r.title,count(*)::int AS scans FROM public.media_qr_scan_events e JOIN public.media_qr_codes q ON q.id=e.qr_id JOIN public.curriculum_resources r ON r.id=q.resource_id WHERE e.created_at>=now()-interval '30 days' GROUP BY q.id,q.display_code,r.title ORDER BY scans DESC LIMIT 10`; return { rangeDays: 30, ...scans, ...plays, top }; },
    };
}

export async function persistProgress(tx,user,id,b,session) {
        const [event] = await tx `INSERT INTO public.media_playback_events(id,session_id,event,position_seconds) VALUES(${b.eventId},${id},${b.event},${b.positionSeconds}) ON CONFLICT DO NOTHING RETURNING id`;
        if (!event)
            return { accepted: true, replay: true };
        const duration = session.duration_seconds || 86400, position = Math.min(duration, b.positionSeconds), elapsed = Math.max(0, (Date.now() - new Date(session.last_seen_at).getTime()) / 1000);
        // Telemetry is not proof of learning. Bound increments by elapsed wall time to reject obvious inflation.
        const lessonLength = duration - (session.start_seconds || 0);
        const watched = Math.min(lessonLength, Number(session.watched_seconds) + Math.min(Math.max(0, b.watchedSeconds - Number(session.watched_seconds)), elapsed * 2 + 2));
        const pct = session.duration_seconds ? Math.min(100, watched / lessonLength * 100) : 0;
        await tx `UPDATE public.media_playback_sessions SET last_position_seconds=${position},watched_seconds=${watched},completion_percentage=${pct},last_seen_at=now(),playback_started_at=CASE WHEN ${b.event}='playback_started' THEN COALESCE(playback_started_at,now()) ELSE playback_started_at END,completed_at=CASE WHEN ${pct}::numeric>=95 AND ${b.event}='playback_completed' THEN COALESCE(completed_at,now()) ELSE completed_at END WHERE id=${id} AND user_id=${user.internal_id} AND school_id=${Number(user.schoolId)}`;
        return { accepted: true, completionPercentage: pct };
    }
