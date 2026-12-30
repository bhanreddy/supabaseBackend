import { z } from 'zod';
import { authoringError as fail } from './authoringReceipt.js';
import { checksumOf } from './chapterFrameworkSchema.js';

export const pageCode = z.string().regex(/^[A-Z0-9][A-Z0-9-]{3,31}$/);
const skillCode = z.string().regex(/^[A-Z0-9][A-Z0-9_.-]{0,49}$/);
const label = z.string().min(1).max(200).refine(s => s.trim() === s);
const interactive = z.strictObject({
  version: z.literal(1), type: z.literal('subtract-tens-ones'),
  minuend: z.number().int().min(10).max(99), subtrahend: z.number().int().min(10).max(99)
}).refine(a => a.minuend >= a.subtrahend, 'Choose a nonnegative difference');
const mappingSchema = z.strictObject({
  version: z.literal(1),
  skills: z.array(z.strictObject({
    code: skillCode, title: label, prerequisites: z.array(skillCode).max(50)
  })).min(1).max(500),
  activities: z.array(z.strictObject({
    id: z.uuid(), revision: z.number().int().positive(), title: label,
    instructions: z.string().min(1).max(4000).refine(s => s.trim() === s),
    interactive: interactive.optional(),
    skillCodes: z.array(skillCode).min(1).max(50)
  })).min(1).max(2000),
  pages: z.array(z.strictObject({
    pageId: label, displayNumber: label, code: pageCode, lessonId: z.uuid(), lessonTitle: label,
    activities: z.array(z.strictObject({activityId: z.uuid(), blockId: label})).min(1).max(100)
  })).min(1).max(1000)
});

function check(ok, message) {
  if (!ok) throw fail(422, 'INVALID_PAGE_LINKS', message);
}
function by(items, key) {
  const map = new Map(items.map(item => [item[key], item]));
  check(map.size === items.length, `Duplicate ${key}`);
  return map;
}

export function parseLinks(input, releaseCodes = new Set()) {
  const result = mappingSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw fail(422, 'INVALID_PAGE_LINKS', `${issue.path.join('.')} — ${issue.message}`);
  }
  const { pages, activities, skills } = result.data;
  const activityMap = by(activities, 'id'), skillMap = by(skills, 'code');
  by(pages, 'pageId');
  const seen = new Set(), stack = new Set(), used = new Set();
  function visit(code) {
    if (seen.has(code)) return;
    const skill = skillMap.get(code);
    check(skill, `Unknown skill ${code}`);
    check(!stack.has(code), `Circular prerequisites at ${code}`);
    stack.add(code);
    check(new Set(skill.prerequisites).size === skill.prerequisites.length, `Duplicate prerequisite at ${code}`);
    skill.prerequisites.forEach(visit);
    stack.delete(code);
    seen.add(code);
  }
  for (const page of pages) {
    check(!releaseCodes.has(page.code), `Duplicate page code ${page.code}`);
    releaseCodes.add(page.code);
    by(page.activities, 'activityId');
    for (const {activityId} of page.activities) {
      const activity = activityMap.get(activityId);
      check(activity, `Unknown activity ${activityId}`);
      check(new Set(activity.skillCodes).size === activity.skillCodes.length, 'Duplicate activity skill');
      activity.skillCodes.forEach(visit);
      used.add(activityId);
    }
  }
  check(used.size === activities.length && seen.size === skills.length, 'Remove unused activities or skills');
  return {pages, activityMap, skillMap};
}

// Catalog rows are checked while editing and sealing. Readers use only the immutable snapshots.
export async function validateBookLinks(tx, bookId, document, codes, previous) {
  const input = document.settings.pageLinks;
  if (input === undefined) return;
  check(document.bookType === 'TEXTBOOK', 'Page codes require a textbook');
  const {pages, activityMap, skillMap} = parseLinks(input, codes);
  for (const old of previous?.activities || []) {
    const next = activityMap.get(old.id);
    if (next) check(next.revision > old.revision || checksumOf(next) === checksumOf(old),
      'Increase the activity revision when changing an activity');
  }
  const layouts = await tx`SELECT DISTINCT ON (master_chapter_id) master_chapter_id, layout
    FROM curriculum_layout_revisions WHERE book_id=${bookId} AND master_chapter_id=ANY(${document.chapterIds}::uuid[])
    ORDER BY master_chapter_id, revision DESC`;
  const placements = new Map();
  for (const {master_chapter_id, layout} of layouts) {
    for (const page of layout.pages) {
      check(!placements.has(page.id), `Ambiguous layout page ${page.id}`);
      placements.set(page.id, {chapter:master_chapter_id, number:page.displayNumber,
        blocks:new Set(page.elementIds.map(id => layout.elements[id].semanticBlockId))});
    }
  }
  const lessons = await tx`SELECT l.chapter_id,l.stable_lesson_id,l.title,
    ARRAY(SELECT a.activity_id FROM curriculum_lesson_activities a WHERE a.lesson_id=l.id) AS activities,
    ARRAY(SELECT c.code FROM curriculum_lesson_competencies lc JOIN curriculum_competencies c ON c.id=lc.competency_id
      WHERE lc.lesson_id=l.id) AS skills
    FROM curriculum_master_lessons l WHERE l.chapter_id=ANY(${document.chapterIds}::uuid[])`;
  const catalog = by(await tx`SELECT id,title,instructions FROM curriculum_activities
    WHERE id=ANY(${[...activityMap.keys()]}::uuid[])`, 'id');
  const competencies = by(await tx`SELECT code,name FROM curriculum_competencies
    WHERE code=ANY(${[...skillMap.keys()]}::text[])`, 'code');
  for (const skill of skillMap.values()) {
    check(competencies.get(skill.code)?.name === skill.title, `Check catalog skill ${skill.code}`);
  }
  const pageChapters = {};
  for (const page of pages) {
    const placement = placements.get(page.pageId);
    check(placement?.number === page.displayNumber, `Check printed page ${page.code}`);
    const matches = lessons.filter(l => l.chapter_id === placement.chapter && l.stable_lesson_id === page.lessonId);
    const [lesson] = matches;
    check(matches.length === 1 && lesson.title === page.lessonTitle, `Check lesson on ${page.code}`);
    for (const {activityId, blockId} of page.activities) {
      const activity = activityMap.get(activityId), row = catalog.get(activityId);
      check(placement.blocks.has(blockId), `Block ${blockId} is missing from ${page.code}`);
      check(lesson.activities.includes(activityId) && row?.title === activity.title && row.instructions === activity.instructions,
        `Check lesson activity on ${page.code}`);
      check(activity.skillCodes.every(code => lesson.skills.includes(code)), `Check lesson skills on ${page.code}`);
    }
    pageChapters[page.code] = placement.chapter;
  }
  return pageChapters;
}
