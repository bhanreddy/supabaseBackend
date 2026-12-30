import { subjectLabel, subjectCode } from '../curriculum/primaryCatalog.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fail } from './contracts.js';
import { LESSON, visible, lessonReading } from './lessonSchema.js';
import { entitlement } from './videoEntitlement.js';
import { readingAccess } from '../fluency/readingSession.js';

const denied = () => fail(403, 'LESSON_DENIED', 'Check this child’s access and open the lesson again.');
const step = z.strictObject({ sessionId: z.uuid(), element: z.string().min(1).max(64) });
export const lessonCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), child: z.uuid() }),
  z.strictObject({ op: z.literal('open'), child: z.uuid(), placement: z.uuid() }),
  step.extend({ op: z.literal('select') }),
  step.extend({
    op: z.literal('complete'),
    answer: z.union([z.int().min(0).max(5), z.array(z.int().min(0).max(7)).min(2).max(8)]).optional(),
  }),
  z.strictObject({ op: z.literal('approve'), sessionId: z.uuid() }),
]);
export function commandInput(q) {
  return JSON.stringify([
    q.op,
    q.child ?? null,
    q.placement ?? null,
    q.sessionId ?? null,
    q.element ?? null,
    q.answer ?? null,
  ]);
}
// Keep the same shuffled choices on retry. The indexed answer key stays on the server.
function choicesFor(session, e) {
  const values = e.type === 'match' ? e.answers : e.steps;
  const bytes = createHash('sha256')
    .update(session.id + '/' + e.id)
    .digest();
  const options = values.slice();
  for (let i = options.length - 1; i > 0; i--) {
    const j = bytes[i] % (i + 1);
    [options[i], options[j]] = [options[j], options[i]];
  }
  if (options.every((v, i) => v === values[i])) options.push(options.shift());
  return { options, values };
}
async function permitted(tx, u, p, target) {
  const withReading = visible(target).some((e) => e.type === 'reading');
  if (p.scanner_origin === 'VIDEO_LESSON') {
    await entitlement(tx, u, p);
    if (!withReading) return;
  }
  await readingAccess(tx, u, p, withReading || p.scanner_origin === 'ENGLISH_FLUENCY');
}
function menu(p, target, s, completed) {
  const { title, instruction, layout, first, accent, background, typography } = target;
  return {
    state: 'lesson',
    subject: subjectCode(p.subject),
    subjectLabel: subjectLabel(p.subject),
    kind: LESSON,
    sessionId: s.id,
    expires_at: s.expires_at,
    child: s.learner_id,
    review: !!s.review_digest,
    placement: p.id,
    version: s.version,
    title,
    instruction,
    layout,
    first,
    accent,
    background,
    typography,
    elements: visible(target).map(({ id, type, title, icon }) => ({
      id,
      type,
      title,
      icon,
      done: completed.includes(id),
    })),
  };
}
async function progress(tx, u, s) {
  if (s.review_digest) return s.checked;
  const rows =
    await tx`SELECT element FROM smartqr_lesson_progress WHERE school_id=${Number(u.schoolId)} AND learner_id=${u.learnerId}
    AND placement_id=${s.placement_id} AND version=${s.version} AND completed_at>now()-interval '90 days'`;
  return rows.map((r) => r.element);
}
export async function startLesson(tx, u, c, p, target, review, env, child) {
  if (
    env.SMARTQR_PLAYBACK !== 'enabled' ||
    p.destination !== LESSON ||
    p.access_policy !== (p.scanner_origin ? 'schoolims_scanner_only' : 'schoolims_scan_and_library') ||
    target?.kind !== LESSON ||
    (p.school_id && p.school_id !== Number(u.schoolId)) ||
    (!review && (!child || child !== u.learnerId || p.status !== 'ACTIVE'))
  )
    throw denied();
  if (!review) await permitted(tx, u, p, target);
  const [s] =
    await tx`INSERT INTO smartqr_lesson_sessions(challenge_id,learner_id,placement_id,version,review_digest)
    VALUES(${c.id},${review ? null : u.learnerId},${p.id},${review ? p.draft.version : p.published_version},${review || null}) RETURNING *`;
  return menu(p, target, s, await progress(tx, u, s));
}
async function resolve(tx, u, c, id, env, reviewer) {
  if (env.SMARTQR_PLAYBACK !== 'enabled') throw denied();
  const [s] =
    await tx`SELECT l.* FROM smartqr_lesson_sessions l JOIN smartqr_challenges o ON l.challenge_id=o.id
    WHERE l.id=${id} AND l.closed_at IS NULL AND l.expires_at>clock_timestamp()
    AND o.context=${c.context} AND o.installation=${c.installation} AND o.platform=${c.platform}
    AND (l.learner_id=${u.learnerId || null} OR l.review_digest IS NOT NULL) FOR UPDATE OF l`;
  if (!s) throw denied();
  const [p] =
    await tx`SELECT p.*,v.target FROM smartqr_placements p JOIN smartqr_pools pool ON pool.id=p.pool_id
    JOIN smartqr_versions v ON v.placement_id=p.id AND v.version=${s.version}
    WHERE p.id=${s.placement_id} AND (
      p.destination='LEARNING_ACTIVITY' OR
      (${!!s.review_digest} AND p.slot IS NOT NULL AND p.destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY')
       AND p.access_policy='schoolims_scanner_only' AND p.draft->>'kind'='LEARNING_ACTIVITY')
    )
    AND pool.environment=${env.SMARTQR_ENV} AND p.status<>'ARCHIVED' FOR SHARE OF p`;
  if (!p || p.target.kind !== LESSON || (p.school_id && p.school_id !== Number(u.schoolId))) throw denied();
  if (s.review_digest) {
    const r = await reviewer(tx, u, s.review_digest, false);
    // Use the lesson source checks during review, without changing the live destination.
    p.destination = LESSON;
    if (
      p.revision !== r.revision ||
      r.placement_id !== p.id ||
      p.draft?.version !== s.version ||
      r.version !== s.version
    )
      throw denied();
  } else {
    if (p.status !== 'ACTIVE' || p.published_version !== s.version) throw denied();
    await permitted(tx, u, p, p.target);
  }
  return { s, p };
}
async function mark(tx, u, s, element) {
  if (s.review_digest) {
    if (!s.checked.includes(element)) {
      await tx`UPDATE smartqr_lesson_sessions SET checked=array_append(checked,${element}::text) WHERE id=${s.id}`;
      s.checked.push(element);
    }
  } else
    await tx`INSERT INTO smartqr_lesson_progress(school_id,learner_id,placement_id,version,element)
    VALUES(${Number(u.schoolId)},${u.learnerId},${s.placement_id},${s.version},${element})
    ON CONFLICT(school_id,learner_id,placement_id,version,element) DO UPDATE SET completed_at=now()
    WHERE smartqr_lesson_progress.completed_at<=now()-interval '90 days'`;
}
export async function lessonVideo(tx, u, c, video, env, reviewer, asset) {
  const { s, p } = await resolve(tx, u, c, video.lesson_session, env, reviewer);
  const e = visible(p.target).find((item) => item.id === video.lesson_element);
  if (!e || e.type !== 'video' || e.media.source_id !== video.source_id || s.selected !== e.id)
    throw denied();
  return {
    a: await asset(tx, video.source_id, p, env),
    version: s.version,
    start: e.start,
    finish: () => mark(tx, u, s, e.id),
  };
}
export async function command(tx, u, c, q, env, { asset, reviewer }) {
  if (env.SMARTQR_PLAYBACK !== 'enabled') throw denied();
  if (q.op === 'list' || q.op === 'open') {
    if (!u.learnerId || u.learnerId !== q.child || !u.classId) throw denied();
    const pages = await tx`SELECT p.*,v.target FROM smartqr_placements p
      JOIN smartqr_pools pool ON p.pool_id=pool.id
      JOIN smartqr_entitlements g ON p.pool_id=g.pool_id AND g.book_id=p.book_id
      JOIN smartqr_versions v ON v.placement_id=p.id AND v.version=p.published_version
      WHERE pool.environment=${env.SMARTQR_ENV} AND p.status='ACTIVE' AND p.destination='LEARNING_ACTIVITY'
      AND p.access_policy='schoolims_scan_and_library' AND g.school_id=${Number(u.schoolId)} AND g.class_id=${u.classId}
      AND (${q.placement || null}::uuid IS NULL OR p.id=${q.placement || null}::uuid)
      AND (p.school_id IS NULL OR p.school_id=g.school_id) ORDER BY p.subject,p.book_id,p.slot FOR SHARE OF p`;
    if (q.op === 'open') {
      const p = pages[0];
      if (!p) throw denied();
      return startLesson(tx, u, c, p, p.target, null, env, q.child);
    }
    const checks = new Set(),
      items = [];
    const done =
      await tx`SELECT placement_id,version,element FROM smartqr_lesson_progress WHERE school_id=${Number(u.schoolId)}
      AND learner_id=${u.learnerId} AND completed_at>now()-interval '90 days'`;
    const keys = new Set(done.map((r) => [r.placement_id, r.version, r.element].join('/')));
    const [flag] =
      await tx`SELECT enabled FROM school_feature_flags WHERE school_id=${Number(u.schoolId)} AND role='student' AND feature_key='fluency_improver'`;
    for (const p of pages) {
      const elements = visible(p.target);
      if (p.target.kind !== LESSON || (!flag?.enabled && elements.some((e) => e.type === 'reading')))
        continue;
      const key = [p.pool_id, p.book_id].join('/');
      if (!checks.has(key)) {
        await readingAccess(tx, u, p, false);
        checks.add(key);
      }
      items.push({
        subject: subjectCode(p.subject),
        subjectLabel: subjectLabel(p.subject),
        slot: p.slot,
        placement: p.id,
        title: p.target.title,
        book: p.book_id,
        chapter: p.chapter_id,
        page: Number(p.page) || null,
        total: elements.length,
        done: elements.filter((e) => keys.has([p.id, p.published_version, e.id].join('/'))).length,
      });
    }
    return { items };
  }
  const { s, p } = await resolve(tx, u, c, q.sessionId, env, reviewer);
  const list = visible(p.target),
    done = await progress(tx, u, s);
  if (q.op === 'approve') {
    if (!s.review_digest || !list.every((e) => done.includes(e.id))) throw denied();
    await tx`UPDATE smartqr_reviews SET reviewed_at=COALESCE(reviewed_at,now()) WHERE digest=${s.review_digest}`;
    return { reviewed: true };
  }
  const i = list.findIndex((e) => e.id === q.element),
    e = list[i];
  if (!e || (p.target.layout === 'steps' && list.slice(0, i).some((item) => !done.includes(item.id))))
    throw denied();
  if (q.op === 'complete') {
    if (s.selected !== e.id || e.type === 'video') throw denied();
    if (e.type === 'quiz' && q.answer !== e.answer) {
      const hint = Number.isInteger(q.answer) && e.hints?.[q.answer];
      return hint ? { correct: false, explanation: hint } : { correct: false };
    }
    if (e.type === 'match' || e.type === 'sequence') {
      const { values, options } = choicesFor(s, e);
      if (
        !Array.isArray(q.answer) ||
        q.answer.length !== values.length ||
        values.some((v, i) => options[q.answer[i]] !== v)
      )
        return { correct: false };
    }
    await mark(tx, u, s, e.id);
    return {
      correct: true,
      explanation: ['quiz', 'match', 'sequence'].includes(e.type) ? e.explanation : undefined,
    };
  }
  await tx`UPDATE smartqr_lesson_sessions SET selected=${e.id} WHERE id=${s.id}`;
  if (e.type === 'video') {
    const a = await asset(tx, e.media.source_id, p, env);
    if (a.delivery !== 'linked' || (a.playback_mode === 'dash' && c.platform !== 'android')) throw denied();
    const [previous] = s.review_digest
      ? []
      : await tx`SELECT last_position_seconds,watched_seconds,completed_at FROM media_playback_sessions
      WHERE school_id=${c.school_id} AND user_id=${c.user_id} AND learner_id=${u.learnerId} AND placement_id=${p.id}
      AND placement_version=${s.version} AND lesson_element=${e.id} AND source_id=${a.id}
      AND playback_started_at IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1`;
    const prior = previous?.completed_at ? null : previous;
    const [v] =
      await tx`INSERT INTO media_playback_sessions(challenge_id,placement_id,placement_version,learner_id,review_digest,
      resource_id,source_id,user_id,school_id,expires_at,last_position_seconds,watched_seconds,lesson_session,lesson_element)
      VALUES(${c.id},${p.id},${s.version},${s.learner_id},${s.review_digest},${a.resource_id},${a.id},${c.user_id},${c.school_id},
      ${s.expires_at},${prior?.last_position_seconds ?? e.start},${prior?.watched_seconds ?? 0},${s.id},${e.id}) RETURNING *`;
    return {
      state: 'ready',
      link: a.link,
      start: e.start,
      sessionId: v.id,
      expires_at: s.expires_at,
      placement: p.id,
      title: e.title,
      source: a.id,
      version: s.version,
      review: false,
      position: Number(prior?.last_position_seconds ?? e.start),
      watched: Number(prior?.watched_seconds ?? 0),
    };
  }
  if (e.type === 'reading') {
    const [r] = s.review_digest
      ? [{ id: s.id }]
      : await tx`INSERT INTO smartqr_readings(challenge_id,learner_id,placement_id,version,expires_at,lesson_element)
      VALUES(${c.id},${u.learnerId},${p.id},${s.version},${s.expires_at},${e.id}) RETURNING id`;
    return {
      state: 'reading',
      kind: 'ENGLISH_FLUENCY',
      sessionId: r.id,
      expires_at: s.expires_at,
      child: s.learner_id || u.internal_id,
      placement: p.id,
      version: s.version,
      chapter: e.title,
      goal: e.goal,
      units: e.units,
      ...(await lessonReading(e, p, env)),
    };
  }
  if (e.type === 'match' || e.type === 'sequence') {
    const { options } = choicesFor(s, e);
    const { id, type, text, title, icon } = e;
    return {
      state: 'content',
      data: { id, type, title, icon, text, options, ...(e.type === 'match' ? { prompts: e.prompts } : {}) },
    };
  }
  const { hidden, answer, explanation, hints, ...data } = e;
  if (e.type === 'practice') data.explanation = explanation;
  return { state: 'content', data };
}
