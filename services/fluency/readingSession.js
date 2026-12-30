import { z } from 'zod';
import { createFluencyService, savePractice } from './service.js';
import { gradeOf } from './contracts.js';
import { checkReading, READING } from './readingContent.js';
import { fail } from '../media/contracts.js';

export const readingSummary = z.strictObject({
  attempt: z.uuid(),
  version: z.int().positive(),
  reached: z.int().positive().max(64),
  practice: z.boolean(),
  durationMs: z.int().nonnegative().max(900000),
  endedAt: z.iso.datetime(),
  rules: z.literal('guided-1'),
});
const deny = () => fail(403, 'READING_DENIED', 'Check access for this child and scan the page again.');
const scopeOf = (u) => ({ schoolId: Number(u.schoolId), ownerId: u.internal_id, studentId: u.learnerId });

export async function readingAccess(tx, u, p, requireFluency = true) {
  if (
    !u.learnerId ||
    !u.classId ||
    !u.roles.some((role) => ['student', 'parent'].includes(role)) ||
    (p.school_id && p.school_id !== Number(u.schoolId))
  )
    throw deny();
  const child = await createFluencyService(tx).access(scopeOf(u), requireFluency);
  if (child.grade !== gradeOf(p.class_code)) throw deny();
  const [ok] = await tx`SELECT 1 FROM smartqr_entitlements g
    JOIN class_sections cs ON cs.class_id=g.class_id AND cs.school_id=g.school_id AND cs.deleted_at IS NULL
    JOIN student_enrollments e ON e.class_section_id=cs.id AND e.school_id=g.school_id
    JOIN students s ON s.id=e.student_id AND s.school_id=g.school_id
    JOIN users u ON u.school_id=s.school_id AND u.id=${u.internal_id} AND u.deleted_at IS NULL
    WHERE g.school_id=${Number(u.schoolId)} AND g.class_id=${u.classId} AND g.book_id=${p.book_id}
    AND g.pool_id=${p.pool_id} AND s.id=${u.learnerId} AND s.status_id=1 AND s.deleted_at IS NULL
    AND e.status='active' AND e.deleted_at IS NULL AND e.start_date<=CURRENT_DATE
    AND (e.end_date IS NULL OR e.end_date>=CURRENT_DATE) AND e.academic_year_id=${child.academic_year_id}
    AND (u.person_id=s.person_id OR EXISTS(SELECT 1 FROM parents parent
      JOIN student_parents sp ON sp.parent_id=parent.id AND sp.school_id=g.school_id
      WHERE parent.person_id=u.person_id AND parent.school_id=g.school_id AND sp.student_id=s.id
      AND sp.deleted_at IS NULL AND parent.deleted_at IS NULL
      AND (sp.valid_from IS NULL OR sp.valid_from<=CURRENT_DATE) AND (sp.valid_to IS NULL OR sp.valid_to>=CURRENT_DATE)))
    LIMIT 1 FOR SHARE`;
  if (!ok) throw deny();
}

export async function openReading(tx, u, c, p, target, env, reader) {
  if (!reader) throw fail(426, 'UPDATE_REQUIRED', 'Update SchoolIMS to open Read with Nexy.');
  if (reader.child !== u.learnerId || target.kind !== READING || env.SMARTQR_PLAYBACK !== 'enabled')
    throw deny();
  const narration = await checkReading(
    { environment: env.SMARTQR_ENV, grade: p.class_code, subject: p.subject, edition: p.edition },
    p,
    target,
  );
  const [session] = await tx`INSERT INTO smartqr_readings(challenge_id,learner_id,placement_id,version)
    VALUES(${c.id},${u.learnerId},${p.id},${p.published_version}) RETURNING id,expires_at`;
  return {
    state: 'reading',
    kind: READING,
    sessionId: session.id,
    expires_at: session.expires_at,
    child: u.learnerId,
    placement: p.id,
    version: p.published_version,
    chapter: target.chapter,
    goal: target.goal,
    mode: target.mode,
    units: target.units,
    narration,
  };
}

// A result receipt can outlive the reader. This path never returns page text or another grant.
export async function submitReading(tx, u, c, id, b, env) {
  const [r] =
    await tx`SELECT r.started_at,r.expires_at,r.closed_at,r.version,r.placement_id,r.lesson_element,p.*,v.target FROM smartqr_readings r
    JOIN smartqr_challenges origin ON origin.id=r.challenge_id
    JOIN smartqr_placements p ON p.id=r.placement_id AND p.published_version=r.version
    JOIN smartqr_versions v ON v.placement_id=p.id AND v.version=r.version
    JOIN smartqr_pools pool ON pool.id=p.pool_id
    WHERE r.id=${id} AND r.learner_id=${u.learnerId} AND r.version=${b.version}
    AND origin.user_id=${c.user_id} AND origin.school_id=${c.school_id} AND origin.installation=${c.installation}
    AND origin.platform=${c.platform} AND pool.environment=${env.SMARTQR_ENV}
    AND NOT EXISTS(SELECT 1 FROM smartqr_signouts WHERE auth_hash=origin.auth_hash)
    AND p.status='ACTIVE' AND ((p.destination='ENGLISH_FLUENCY' AND p.access_policy='schoolims_scanner_only' AND r.lesson_element IS NULL)
      OR (p.destination='LEARNING_ACTIVITY' AND r.lesson_element IS NOT NULL AND
        (p.access_policy='schoolims_scan_and_library' OR (p.access_policy='schoolims_scanner_only' AND p.scanner_origin IS NOT NULL))))
    AND r.started_at>now()-interval '7 days' FOR SHARE OF p,r`;
  if (!r || env.SMARTQR_PLAYBACK !== 'enabled') throw deny();
  await readingAccess(tx, u, r);
  const reading = r.lesson_element
    ? r.target.elements.find((e) => e.id === r.lesson_element && e.type === 'reading' && !e.hidden)
    : r.target;
  if (!reading) throw deny();
  const total = reading.units.filter((unit) => unit.turn === 'child').length;
  const end = Date.parse(b.endedAt);
  if (
    b.reached > total ||
    end > +new Date(r.expires_at) ||
    end > Date.now() + 5000 ||
    (r.closed_at && end > +new Date(r.closed_at) + 5000) ||
    end - b.durationMs < +new Date(r.started_at) - 5000
  )
    throw deny();
  const metric = (value, unit) => ({
    value,
    unit,
    quality: 'tap',
    provenance: 'parent-reported',
    reason: null,
    version: b.rules,
    model: 'none',
  });
  if (r.lesson_element && b.reached === total && !b.practice)
    await tx`INSERT INTO smartqr_lesson_progress(school_id,learner_id,placement_id,version,element)
    VALUES(${Number(u.schoolId)},${u.learnerId},${r.placement_id},${b.version},${r.lesson_element}) ON CONFLICT DO NOTHING`;
  return savePractice(tx, scopeOf(u), {
    clientSessionId: b.attempt,
    mode: 'tap',
    grade: gradeOf(r.class_code),
    contentId: r.lesson_element ? r.placement_id + '.' + r.lesson_element : r.placement_id,
    contentVersion: String(b.version),
    engineVersion: 'parent',
    modelVersion: 'none',
    configVersion: b.rules,
    capabilityProfile: 'nexy-tap',
    consentId: null,
    startedAt: new Date(end - b.durationMs).toISOString(),
    endedAt: b.endedAt,
    ruleId: b.practice ? 'practice' : b.reached === total ? 'complete' : 'continue',
    metrics: {
      parentProgress: metric((100 * b.reached) / total, '%'),
      readingElapsed: metric(b.durationMs, 'ms'),
      reached: metric(b.reached, 'phrases'),
      total: metric(total, 'phrases'),
    },
  });
}
