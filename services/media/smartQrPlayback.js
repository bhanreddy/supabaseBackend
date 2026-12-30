import { entitlement } from './videoEntitlement.js';
import { LESSON } from './lessonSchema.js';
import { command, commandInput, lessonCommand, startLesson, lessonVideo } from './lessonSession.js';
import { READING } from '../fluency/readingContent.js';
import { openReading, readingAccess, readingSummary, submitReading } from '../fluency/readingSession.js';
import { z } from 'zod';
import { decryptSource, sourceIdentity } from './providers.js';
import { ProgressSchema, fail } from './contracts.js';
import { printHash, validPayload, smartCode } from './smartQrPrint.js';
import { release, verifyApp } from './smartQrIntegrity.js';
const deny = () => fail(403, 'SCAN_DENIED', 'Open Scan in SchoolIMS with an eligible account.');
const unavailable = () =>
  fail(503, 'DRM_UNAVAILABLE', 'Protected playback is unavailable on this installation.');
export const device = z.strictObject({
  installation: z.string().regex(/^[a-f0-9]{64}$|^[A-Za-z0-9+/]{43}=$/),
  platform: z.enum(['android', 'ios']),
  action: z.enum(['enrol', 'scan', 'licence', 'renew', 'progress', 'review', 'summary', 'lesson']),
});
const proof = z.strictObject({
  challenge_id: z.uuid(),
  request_id: z.uuid(),
  evidence: z.record(z.string(), z.string()),
});
const drm = z.strictObject({
  context: z
    .string()
    .length(64)
    .regex(/^[0-9a-f]+$/),
  challenge: z.base64().min(4).max(50000),
});
export const actions = {
  lesson: proof.extend({ command: lessonCommand }),
  scan: proof.extend({
    lesson: z.literal(1).optional(),
    payload: z.string().max(512),
    reader: z.strictObject({ version: z.literal(1), child: z.uuid() }).optional(),
  }),
  summary: proof.extend({ summary: readingSummary }),
  enrol: proof,
  licence: proof.extend({ drm }),
  renew: proof.extend({ drm }),
  progress: proof.extend({
    event: ProgressSchema.extend({ durationSeconds: z.number().int().positive().max(86400).optional() }),
  }),
  review: proof,
};
// Production has no provider adapter yet. No environment flag, request or signed URL enables one.
export const providerReady = (deps) => !!deps.drm?.issue && deps.env?.SMARTQR_PLAYBACK === 'enabled';
export const linkReady = (env) =>
  env.SMARTQR_PLAYBACK === 'enabled' && /^[a-f0-9]{64}$/i.test(env.MEDIA_SOURCE_ENCRYPTION_KEY || '');
export function checkDelivery(a, deps) {
  if (a.delivery === 'linked') {
    if (!linkReady(deps.env || process.env))
      throw fail(503, 'VIDEO_UNAVAILABLE', 'Video link playback is disabled.');
  } else if (!providerReady(deps)) throw unavailable();
}
const context = (u) =>
  printHash(
    JSON.stringify([u.authHash, u.internal_id, Number(u.schoolId), u.learnerId || null, u.classId || null]),
  );
export function canonical(c, b, id) {
  const input = b.command
    ? commandInput(b.command)
    : b.lesson
      ? JSON.stringify([b.payload, b.reader?.version || 0, b.reader?.child || '', 1])
      : b.reader
        ? JSON.stringify([b.payload, b.reader.version, b.reader.child])
        : b.summary
          ? JSON.stringify(b.summary)
          : (b.payload ??
            (b.drm
              ? JSON.stringify([b.drm.context, b.drm.challenge])
              : b.event
                ? JSON.stringify(b.event)
                : ''));
  return JSON.stringify([
    'SIMS1',
    c.action,
    c.id,
    c.context,
    c.platform,
    c.installation,
    b.request_id,
    id || '',
    printHash(input),
  ]);
}
export async function asset(tx, source, p, env = process.env) {
  const [a] =
    await tx`SELECT a.asset_id,a.delivery,s.id,s.resource_id,s.provider,s.playback_mode,s.source_identity,
 s.encrypted_source_reference,s.duration_seconds FROM smartqr_assets a
 JOIN media_sources s ON s.id=a.source_id JOIN media_resources r ON r.resource_id=s.resource_id
 WHERE s.id=${source} AND a.pool_id=${p.pool_id} AND a.book_id=${p.book_id} AND a.state='ready'
 AND r.status='ACTIVE' AND r.access_policy='schoolims_scanner_only' AND a.access_policy=r.access_policy
 AND ((a.delivery='private_drm' AND a.private_origin AND a.widevine AND a.fairplay AND NOT a.public_copy
 AND a.rights_until>clock_timestamp()+interval '60 seconds' AND a.rights_evidence ~ '^[0-9a-f]{64}$'
 AND s.provider='private_drm' AND s.playback_mode='drm' AND s.duration_seconds BETWEEN 1 AND 86400)
 OR (a.delivery='linked' AND s.provider IN ('youtube','direct_url'))) FOR SHARE OF a,r`;
  if (!a) throw fail(409, 'INELIGIBLE_ASSET', 'Choose an available video for this book.');
  if (a.delivery === 'linked') {
    const link = decryptSource(a.encrypted_source_reference, env);
    const mode = link.provider === 'youtube' ? 'youtube' : link.playbackMode;
    if (
      link.provider !== a.provider ||
      mode !== a.playback_mode ||
      sourceIdentity(link) !== a.source_identity
    )
      throw deny();
    a.link = link;
  }
  return a;
}
async function reviewer(tx, u, digest, consume) {
  if (
    !u.roles?.some((r) => ['teacher', 'staff', 'admin', 'principal'].includes(r)) ||
    u.roles.includes('student')
  )
    throw deny();
  const [r] =
    await tx`SELECT r.* FROM smartqr_reviews r JOIN smartqr_reviewers v ON v.user_id=r.reviewer AND v.school_id=r.school_id AND v.enabled
 WHERE r.digest=${digest} AND reviewer=${u.internal_id} AND r.school_id=${Number(u.schoolId)}
 AND (NOT ${consume} OR (r.used_at IS NULL AND r.expires_at>clock_timestamp())) FOR UPDATE OF r`;
  if (!r) throw deny();
  if (consume) await tx`UPDATE smartqr_reviews SET used_at=now() WHERE digest=${digest}`;
  return r;
}
async function lookup(tx, u, env, { payload, session }) {
  let review, code, alias;
  const digest =
    session?.review_digest ||
    (payload?.length === 39 && /^SIMS1R-[0-9A-F]{32}$/.test(payload) ? printHash(payload) : null);
  if (digest) review = await reviewer(tx, u, digest, !session);
  else if (!session) {
    if (validPayload(payload, env.SMARTQR_ENV)) code = payload;
    else {
      const suffix = payload.slice(-15);
      if (
        !smartCode.safeParse(suffix).success ||
        !payload.startsWith('https://') ||
        !payload.endsWith('/q/' + suffix) ||
        (suffix[3] === 'P') !== (env.SMARTQR_ENV === 'production')
      )
        throw deny();
      alias = payload;
    }
  }
  const [p] = await tx`SELECT p.* FROM smartqr_placements p JOIN smartqr_pools pool ON pool.id=p.pool_id
 WHERE pool.environment=${env.SMARTQR_ENV} AND p.access_policy IN ('schoolims_scanner_only','schoolims_scan_and_library')
 AND (p.id=${session?.placement_id || review?.placement_id || null} OR p.code=${code || null} OR (p.slot IS NULL AND p.origin||'/q/'||p.code=${alias || null}))
 FOR SHARE OF p`;
  if (!p || p.status === 'ARCHIVED') throw deny();
  if (review) {
    if (p.draft?.version !== review.version || p.revision !== review.revision || p.id !== review.placement_id)
      throw deny();
  } else {
    if (p.destination === LESSON) {
      if (session || !code) throw deny();
      if (!p.published_version) await readingAccess(tx, u, p, false);
    } else if (p.destination === READING) {
      if (session || !code) throw deny();
      await readingAccess(tx, u, p);
    } else await entitlement(tx, u, p);
    if (p.status === 'DRAFT' && !session && !p.published_version) return { pending: true };
    if (p.status !== 'ACTIVE' || !p.published_version) throw deny();
  }
  const version = review?.version || p.published_version;
  const [v] =
    await tx`SELECT source_id,target FROM smartqr_versions WHERE placement_id=${p.id} AND version=${version}`;
  // Only the single-use reviewer route may open a lesson before conversion.
  if (review && p.draft?.kind === LESSON && p.destination !== LESSON) {
    if (
      !p.slot ||
      p.access_policy !== 'schoolims_scanner_only' ||
      !['VIDEO_LESSON', 'ENGLISH_FLUENCY'].includes(p.destination)
    )
      throw deny();
    p.scanner_origin = p.destination;
    p.destination = LESSON;
  }
  if (p.destination === LESSON) {
    if (!v || v.target.kind !== LESSON || v.source_id) throw deny();
    return { p, lesson: v.target, digest };
  }
  if (p.destination === READING) {
    if (!code || v?.target.kind !== READING || v.source_id) throw deny();
    return { p, reading: v.target };
  }
  if (
    (v?.target.kind !== undefined && v.target.kind !== 'VIDEO_LESSON') ||
    !v?.source_id ||
    v.target.source_id !== v.source_id ||
    (session && (session.source_id !== v.source_id || session.placement_version !== version))
  )
    throw deny();
  const a = await asset(tx, v.source_id, p, env);
  if (v.target.provider !== a.provider) throw deny();
  return { p, version, digest, a, start: v.target.start };
}
export function createSmartPlayback(sql, deps) {
  const { env = process.env, persistProgress } = deps;
  // Test doubles are only accepted by explicitly constructed, isolated test services.
  const test =
    env !== process.env && env.SMARTQR_ENV === 'proof' && process.env.NODE_TEST_CONTEXT && deps.testVerify;
  async function challenge(input, u) {
    const b = device.parse(input);
    if (!u.authHash || !u.internal_id || !u.schoolId) throw deny();
    if (!test) release(env, u.schoolId, b.platform);
    const [c] =
      await sql`INSERT INTO smartqr_challenges(context,auth_hash,user_id,school_id,installation,platform,action)
 SELECT ${context(u)},${u.authHash},${u.internal_id},${Number(u.schoolId)},${b.installation},${b.platform},${b.action} WHERE NOT EXISTS(SELECT 1 FROM smartqr_signouts WHERE auth_hash=${u.authHash}) RETURNING id,context,expires_at`;
    if (!c) throw deny();
    return c;
  }
  async function act(action, input, u, id) {
    if (!Object.hasOwn(actions, action) || !u.authHash) throw deny();
    const b = actions[action].parse(input);
    return sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout='2s'`;
      const [c] =
        await tx`SELECT * FROM smartqr_challenges WHERE id=${b.challenge_id} AND context=${context(u)}
 AND NOT EXISTS(SELECT 1 FROM smartqr_signouts WHERE auth_hash=${u.authHash})
 AND action=${action} AND used_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`;
      if (!c) throw deny();
      await (test || verifyApp)(tx, c, canonical(c, b, id), b.evidence, env);
      const [spent] = await tx`UPDATE smartqr_challenges SET used_at=clock_timestamp() WHERE id=${c.id}
 AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING id`;
      if (!spent) throw deny();
      if (action === 'enrol') return { registered: true };
      if (action === 'lesson') return command(tx, u, c, b.command, env, { asset, reviewer });
      if (action === 'summary') return submitReading(tx, u, c, id, b.summary, env);
      if (action === 'scan') {
        const { pending, p, version, digest, a, start, reading, lesson } = await lookup(tx, u, env, b);
        if (pending) return { state: 'pending' };
        if (lesson) {
          if (!b.lesson) throw fail(426, 'UPDATE_REQUIRED', 'Update SchoolIMS to open this lesson.');
          return startLesson(tx, u, c, p, lesson, digest, env, b.reader?.child);
        }
        if (reading) return openReading(tx, u, c, p, reading, env, b.reader);
        checkDelivery(a, deps);
        if (a.playback_mode === 'dash' && c.platform !== 'android')
          throw fail(409, 'UNSUPPORTED_VIDEO', 'This video requires an Android device.');
        const [previous] =
          await tx`SELECT last_position_seconds,watched_seconds,completion_percentage,completed_at FROM media_playback_sessions
 WHERE school_id=${c.school_id} AND user_id=${c.user_id} AND placement_id=${p.id}
 AND learner_id IS NOT DISTINCT FROM ${digest ? null : u.learnerId}::uuid
 AND (review_digest IS NOT NULL)=${!!digest}
 AND placement_version=${version} AND source_id=${a.id} AND playback_started_at IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1`;
        // A reviewer can resume a long draft with another one-time ticket.
        // Completed sessions reopen at the configured start instead of the last frame.
        const prior = previous?.completed_at ? null : previous;
        const [s] =
          await tx`INSERT INTO media_playback_sessions(challenge_id,placement_id,placement_version,learner_id,review_digest,
 resource_id,source_id,user_id,school_id,expires_at,last_position_seconds,watched_seconds,completion_percentage)
 VALUES(${c.id},${p.id},${version},${digest ? null : u.learnerId},${digest},${a.resource_id},${a.id},${c.user_id},${c.school_id},
 now()+interval '15 minutes',${prior?.last_position_seconds ?? start},${prior?.watched_seconds ?? 0},${prior?.completion_percentage ?? 0}) RETURNING id,expires_at`;
        return {
          state: 'ready',
          ...(a.link ? { link: a.link, start } : {}),
          sessionId: s.id,
          expires_at: s.expires_at,
          placement: p.id,
          title: p.topic,
          source: a.id,
          version,
          review: !!digest,
          position: Number(prior?.last_position_seconds ?? start),
          watched: Number(prior?.watched_seconds ?? 0),
        };
      }
      const [s] =
        await tx`SELECT s.*,s.licensed_until>clock_timestamp() AS licensed FROM media_playback_sessions s
 JOIN smartqr_challenges origin ON origin.id=s.challenge_id WHERE s.id=${id} AND origin.context=${c.context}
 AND origin.installation=${c.installation} AND origin.platform=${c.platform} AND s.closed_at IS NULL
 AND s.expires_at>clock_timestamp() AND s.user_id=${u.internal_id} AND s.school_id=${c.school_id} FOR UPDATE OF s`;
      if (!s) throw deny();
      if (s.lesson_session && action !== 'progress') throw deny();
      const { a, version, start, finish } = s.lesson_session
        ? await lessonVideo(tx, u, c, s, env, reviewer, asset)
        : await lookup(tx, u, env, { session: s });
      checkDelivery(a, deps);
      // Only the original scan returns a link. Never issue a licence or allow a
      // client to substitute a URL for an existing DRM session.
      const linked = a.delivery === 'linked';
      if (linked && action !== 'progress' && action !== 'review') throw deny();
      if (action === 'progress') {
        if (!linked && (!s.licensed || b.event.durationSeconds !== undefined)) throw deny();
        let duration = a.duration_seconds;
        if (linked) {
          const measured = b.event.durationSeconds;
          if (
            measured &&
            (measured <= start || (s.observed_duration && Math.abs(s.observed_duration - measured) > 1))
          )
            throw deny();
          if (!s.observed_duration && measured)
            await tx`UPDATE media_playback_sessions SET observed_duration=${measured} WHERE id=${id}`;
          duration = s.observed_duration || measured || null;
          if (
            b.event.event === 'playback_completed' &&
            (!s.playback_started_at || !duration || b.event.positionSeconds < duration * 0.95)
          )
            throw deny();
        }
        const saved = await persistProgress(tx, u, id, b.event, {
          ...s,
          duration_seconds: duration,
          start_seconds: linked ? start : 0,
        });
        if (finish && b.event.event === 'playback_completed' && saved.completionPercentage >= 95)
          await finish();
        return saved;
      }
      if (action === 'review') {
        if (!s.review_digest || (!linked && !s.licensed) || !s.completed_at) throw deny();
        await tx`UPDATE smartqr_reviews SET reviewed_at=now() WHERE digest=${s.review_digest}`;
        return { reviewed: true };
      }
      if (action === 'renew' ? !s.licensed || s.drm_context !== b.drm.context : s.drm_context !== null)
        throw deny();
      // Only opaque CDM replies. The adapter must validate the request against the attested installation,
      // content KID and CDM context, and enforce the deadline itself.
      const deadline = Math.min(Date.now() + 30000, +new Date(s.expires_at));
      const result = await deps.drm.issue({
        system: c.platform === 'android' ? 'widevine' : 'fairplay',
        sessionId: id,
        version,
        asset: a.asset_id,
        installation: c.installation,
        school: c.school_id,
        user: c.user_id,
        deadline,
        persistent: false,
        ...b.drm,
        signal: AbortSignal.timeout(5000),
      });
      if (!Buffer.isBuffer(result) || !result.length || Date.now() >= deadline) throw unavailable();
      await tx`UPDATE media_playback_sessions SET drm_context=${b.drm.context},licensed_until=${new Date(deadline).toISOString()} WHERE id=${id}`;
      return { licence: result.toString('base64'), deadline };
    });
  }
  async function close(id, u) {
    if (!u.authHash) throw deny();
    await sql`UPDATE smartqr_lesson_sessions l SET closed_at=clock_timestamp() FROM smartqr_challenges c
      WHERE l.id=${id} AND l.challenge_id=c.id AND c.context=${context(u)} AND l.closed_at IS NULL`;
    await sql`UPDATE smartqr_readings r SET closed_at=clock_timestamp() FROM smartqr_challenges c
 WHERE r.id=${id} AND r.challenge_id=c.id AND c.context=${context(u)} AND r.closed_at IS NULL`;
    await sql`UPDATE media_playback_sessions s SET closed_at=clock_timestamp() FROM smartqr_challenges c
 WHERE s.id=${id} AND s.challenge_id=c.id AND c.context=${context(u)} AND s.closed_at IS NULL`;
    return { closed: true };
  }
  return { challenge, act, close };
}
