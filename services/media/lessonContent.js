import { LESSON, lessonSchema, lessonReading } from './lessonSchema.js';
export { LESSON } from './lessonSchema.js';
import { fail } from './contracts.js';
import { ingestLink, saveDrafts } from './smartQrIngest.js';

const invalid = () => fail(409, 'LESSON_INVALID', 'Check the placement, lesson revision and media.');
// This is an editor preview, never a write or an authorisation grant. Do not
// expose decrypted links or move a scanner-only video into a library template.
export function expansionSeed(p) {
  if (
    !p.slot ||
    p.status === 'ARCHIVED' ||
    !['VIDEO_LESSON', 'ENGLISH_FLUENCY'].includes(p.destination) ||
    p.access_policy !== 'schoolims_scanner_only' ||
    p.draft?.kind === LESSON
  )
    return;
  const current = p.draft || p.published_target;
  const title = p.topic.slice(0, 120);
  const base = { id: 'original', title, hidden: false };
  let original;
  if (current) {
    if (p.destination === 'VIDEO_LESSON') {
      if (!current.source_id || !['youtube', 'direct_url'].includes(current.provider)) return;
      original = {
        ...base,
        type: 'video',
        icon: 'play',
        start: current.start ?? 0,
        media: { source_id: current.source_id },
      };
    } else {
      if (current.kind !== 'ENGLISH_FLUENCY' || !current.selection) return;
      const { selection, goal, units } = current;
      original = {
        ...base,
        type: 'reading',
        icon: 'mic',
        selection,
        goal,
        units,
        anchor: selection.anchor,
        printed: selection.excerpt,
      };
    }
  }
  return {
    schema: 1,
    title,
    instruction: 'Choose an activity.',
    first: null,
    layout: 'cards',
    accent: 'ink',
    background: 'sky',
    typography: 'rounded',
    print: { style: 'compact', caption: title, cue: 'Scan in SchoolIMS' },
    elements: original ? [original] : [],
  };
}
export async function validateLesson(tx, p, target, env, asset) {
  if (target?.kind !== LESSON || !p.slot) throw invalid();
  const { kind, ...doc } = target;
  const lesson = lessonSchema.parse(doc);
  for (const e of lesson.elements) if (e.type === 'reading') await lessonReading(e, p, env);
  for (const e of lesson.elements)
    if (e.type === 'video') {
      if (!e.media.source_id) throw invalid();
      const a = await asset(tx, e.media.source_id, p, env);
      if (a.delivery !== 'linked') throw invalid();
    }
  return lesson;
}
async function prepare(tx, p, lesson, actor, env, asset) {
  const target = { kind: LESSON, ...lessonSchema.parse(lesson) };
  for (const e of target.elements)
    if (e.type === 'video') {
      if (e.media.url) {
        if (!/^[a-f0-9]{64}$/i.test(env.MEDIA_SOURCE_ENCRYPTION_KEY || ''))
          throw fail(409, 'MEDIA_UNCONFIGURED', 'Configure video encryption before saving.');
        const v = await ingestLink(tx, env, p, { ...e.media, start: e.start }, actor);
        e.media = { source_id: v.source_id };
      } else {
        // Existing scanner-only videos cannot become library resources by pasting their UUID.
        const [owned] =
          await tx`SELECT 1 FROM smartqr_versions v JOIN smartqr_placements x ON x.id=v.placement_id
        WHERE x.pool_id=${p.pool_id} AND x.book_id=${p.book_id} AND (
          (x.id=${p.id} AND v.source_id=${e.media.source_id})
          OR ((x.id=${p.id} OR x.access_policy='schoolims_scan_and_library')
            AND v.target->'elements' @> ${tx.json([{ type: 'video', media: { source_id: e.media.source_id } }])}::jsonb)
        ) LIMIT 1`;
        if (!owned) throw invalid();
      }
    }
  await validateLesson(tx, p, target, env, asset);
  return target;
}
export async function editLesson({ tx, p, pool, op, b, actor, env, finish, asset }) {
  const usable = (row) =>
    row?.slot && row.status !== 'ARCHIVED' && (!row.destination || row.destination === LESSON);
  if (op === 'lessonApply') {
    const [template] =
      await tx`SELECT * FROM smartqr_lesson_templates WHERE id=${b.template} AND pool_id=${pool.id}`;
    if (!template || new Set(b.ids).size !== b.ids.length) throw invalid();
    const pages =
      await tx`SELECT * FROM smartqr_placements WHERE pool_id=${pool.id} AND id=ANY(${b.ids}::uuid[]) ORDER BY id FOR UPDATE`;
    if (
      pages.length !== b.ids.length ||
      pages.some((x) => !usable(x) || x.scanner_origin || x.book_id !== template.book_id || x.draft)
    )
      throw invalid();
    const target = template.body;
    await validateLesson(tx, pages[0], target, env, asset);
    for (const e of target.elements)
      if (e.type === 'reading' && e.selection)
        for (const page of pages.slice(1)) await lessonReading(e, page, env);
    const drafts = pages.map((x) => ({ id: x.id, version: x.revision + 1, target, reason: b.reason }));
    await saveDrafts(tx, drafts, actor);
    return finish({ count: drafts.length }, { ids: b.ids, template: b.template, reason: b.reason });
  }
  // Explicit publisher confirmation on the displayed revision. Never use this
  // path for standalone conversions, disabled pages or changes of audience.
  if (op === 'lessonSavePublish') {
    if (
      !usable(p) ||
      p.destination !== LESSON ||
      !['ACTIVE', 'DRAFT'].includes(p.status) ||
      env.SMARTQR_PLAYBACK !== 'enabled' ||
      !b.previewed
    )
      throw invalid();
    const target = await prepare(tx, p, b.lesson, actor, env, asset);
    const version = p.revision + 1;
    await saveDrafts(tx, [{ id: p.id, version, target, reason: b.reason }], actor);
    const changed = await tx`UPDATE smartqr_placements SET published_version=${version},draft=NULL,
      status='ACTIVE',revision=revision+1 WHERE id=${p.id} AND destination='LEARNING_ACTIVITY'
      AND revision=${version} AND (draft->>'version')::int=${version} RETURNING id`;
    if (changed.length !== 1) throw invalid();
    return finish(
      { version },
      {
        id: p.id,
        revision: p.revision,
        version,
        previous: p.published_version,
        reason: b.reason,
        source: 'superadmin_preview',
        publisher: actor,
      },
    );
  }
  const upgrading = p?.destination && p.destination !== LESSON;
  const pending = upgrading && p.draft?.kind === LESSON;
  const change = { id: p.id, revision: p.revision, reason: b.reason };
  if (op === 'lessonCancelExpansion') {
    if (!pending) throw invalid();
    // Reinstate the exact standalone draft, if one preceded this expansion.
    // A new placement revision invalidates all earlier reviews.
    const [prior] = await tx`SELECT target,version FROM smartqr_versions
      WHERE placement_id=${p.id} AND version>coalesce(${p.published_version}::int,0)
        AND coalesce(target->>'kind','VIDEO_LESSON')=${p.destination} ORDER BY version DESC LIMIT 1`;
    const draft = prior ? { ...prior.target, version: prior.version } : null;
    await tx`UPDATE smartqr_placements SET draft=${draft ? tx.json(draft) : null},revision=revision+1,
      editor_id=${actor},updated_at=now() WHERE id=${p.id}`;
    return finish({ cancelled: true }, { ...change, cancelled: p.draft.version });
  }
  if (b.expand) {
    if (!upgrading || pending) throw invalid();
    const [live] =
      await tx`SELECT target FROM smartqr_versions WHERE placement_id=${p.id} AND version=${p.published_version}`;
    if (!expansionSeed({ ...p, published_target: live?.target })) throw invalid();
    change.expandedFrom = p.destination;
  } else if (!usable(p) && !pending) throw invalid();
  if (p.status === 'ARCHIVED' || !p.slot) throw invalid();
  // The old access policy stays in force, even when the new lesson has several activities.
  if (op === 'lessonTemplate' && (pending || p.scanner_origin)) throw invalid();
  if (upgrading) p = { ...p, destination: LESSON };
  if (op === 'lessonDraft' || op === 'lessonRestore') {
    let target;
    if (op === 'lessonDraft') target = await prepare(tx, p, b.lesson, actor, env, asset);
    else {
      const [old] =
        await tx`SELECT target FROM smartqr_versions WHERE placement_id=${p.id} AND version=${b.version}`;
      target = old?.target;
      await validateLesson(tx, p, target, env, asset);
    }
    const version = p.revision + 1;
    await saveDrafts(tx, [{ id: p.id, version, target, reason: b.reason }], actor);
    return finish({ version }, { ...change, version, restored: b.version });
  }
  const version = p.draft?.version || (op === 'lessonTemplate' && p.published_version);
  if (!version) throw invalid();
  const [v] =
    await tx`SELECT target,actor_id FROM smartqr_versions WHERE placement_id=${p.id} AND version=${version}`;
  await validateLesson(tx, p, v?.target, env, asset);
  if (op === 'lessonTemplate') {
    const [saved] = await tx`INSERT INTO smartqr_lesson_templates(pool_id,book_id,name,body,actor_id)
      VALUES(${pool.id},${p.book_id},${b.name},${tx.json(v.target)},${actor}) RETURNING id`;
    return finish(saved, { ...change, version, template: saved.id });
  }
  if (op !== 'lessonPublish') throw invalid();
  const [review] =
    await tx`SELECT r.reviewer FROM smartqr_reviews r JOIN smartqr_reviewers rv ON rv.user_id=r.reviewer
    AND rv.school_id=r.school_id AND rv.enabled WHERE r.placement_id=${p.id} AND version=${version}
    AND revision=${p.revision} AND reviewed_at IS NOT NULL LIMIT 1`;
  if (!review) throw fail(409, 'REVIEW_REQUIRED', 'Review every visible activity in SchoolIMS first.');
  await tx`UPDATE smartqr_placements SET destination='LEARNING_ACTIVITY',published_version=${version},draft=NULL,status='ACTIVE',revision=revision+1 WHERE id=${p.id}`;
  return finish({ version }, { ...change, version, reviewer: review.reviewer });
}
