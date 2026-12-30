import { academicScope, denied, matchesOffering } from '../academicScope.js';
import { calendarTimezone } from '../calendarTime.js';
import { authoringError as fail } from './authoringReceipt.js';
import { createAssignedArtifactService } from './assignedArtifactService.js';
import { parseLinks } from './pageLinks.js';

const unavailable = () => fail(404,'PAGE_NOT_AVAILABLE','No published page for this code and selection.');
const invalid = () => fail(503,'PAGE_INTEGRITY_FAILED','The published page could not be verified.');

async function bindSkills(tx, schoolId, skillMap, selected) {
  const codes = new Set();
  function include(code) {
    if (codes.has(code)) return;
    codes.add(code);
    skillMap.get(code).prerequisites.forEach(include);
  }
  selected.forEach(include);
  const rows = await tx`SELECT c.id,c.code, ARRAY(
      SELECT p.prerequisite_competency_id FROM competency_prerequisites p
      WHERE p.competency_id=c.id AND p.school_id=c.school_id AND p.is_active AND p.dependency_type='HARD'
    ) AS prerequisites FROM competencies c WHERE c.school_id=${schoolId} AND c.code=ANY(${[...codes]}::text[])
    AND c.status='active' AND c.deleted_at IS NULL`;
  const local = new Map(rows.map(r => [r.code,r]));
  const skills = [];
  for (const code of codes) {
    const skill = skillMap.get(code), row = local.get(code);
    if (!row || !skill.prerequisites.every(p => row.prerequisites.includes(local.get(p)?.id))) {
      throw fail(409,'SKILL_LINK_UNAVAILABLE','Ask the curriculum team to verify the school skill links.');
    }
    skills.push({...skill, competencyId:row.id});
  }
  return skills;
}

export async function lookupPage(sql, schoolId, user, selection) {
  return sql.begin(async tx => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    const {rows, year} = await academicScope(tx, schoolId, user, {management:true});
    if (!selection) return {contexts:rows};
    const {class_section_id, subject_id, code} = selection;
    const context = rows.find(r => r.class_section_id === class_section_id && r.subject_id === subject_id);
    if (!context) throw denied();

    // CURRENT_DATE in the shared artifact reader must agree with the school day.
    const zone = await calendarTimezone(tx,schoolId);
    await tx`SELECT set_config('TimeZone',${zone},true)`;
    const candidates = await tx`SELECT a.curriculum_version_id, b.entry FROM school_curriculum_assignments a
      JOIN curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
      JOIN curriculum_release_manifests m ON m.curriculum_version_id=v.id
      CROSS JOIN LATERAL jsonb_array_elements(m.manifest->'books') b(entry)
      WHERE a.school_id=${schoolId} AND a.academic_year_id=${year.id} AND a.status='ACTIVE'
        AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
        AND b.entry->'page_chapters' ? ${code}`;
    const matches = candidates.filter(r => matchesOffering(context, r.entry.offering));
    if (!matches.length) throw unavailable();
    if (matches.length !== 1) throw fail(409,'AMBIGUOUS_PAGE','Several assigned textbooks use this code. Contact the curriculum team.');
    return verifiedPage(tx, schoolId, year.id, matches[0], code);
  });
}

// Packages and one-off lookups use the same projection and release checks.
export async function verifiedPage(tx, schoolId, academicYearId, candidate, code, cache = new Map()) {
  const {curriculum_version_id:versionId, entry} = candidate;
  const bookId = entry.book_id, chapterId = entry.page_chapters[code];
  const scope = {schoolId, academicYearId, versionId, bookId, chapterId, teacherAuthorized:true};
  // All reads share the transaction and verify the sealed release, book and chapter checksums.
  const assigned = createAssignedArtifactService({begin:fn => fn(tx)});
  const book = cache.get('book:'+bookId) ?? await assigned.book(scope);
  const chapter = cache.get('chapter:'+chapterId) ?? await assigned.chapter(scope);
  cache.set('book:'+bookId, book);
  cache.set('chapter:'+chapterId, chapter);
  const pin = entry.layouts.find(p => p.chapter_id === chapterId);
  if (entry.revision !== book.revision || entry.checksum !== book.checksum ||
      pin?.checksum !== chapter.layout_checksum || pin.content_checksum !== chapter.content_checksum) throw invalid();
  const links = cache.get('links') ?? parseLinks(book.document.settings.pageLinks);
  cache.set('links', links);
  const {pages, activityMap, skillMap} = links;
  const page = pages.find(p => p.code === code);
  const placement = chapter.layout.pages.find(p => p.id === page?.pageId);
  if (!page || !placement || placement.displayNumber !== page.displayNumber) throw invalid();
  const activities = page.activities.map(({activityId,blockId}) => {
    if (!chapter.document.blocks[blockId] ||
        !placement.elementIds.some(id => chapter.layout.elements[id].semanticBlockId === blockId)) throw invalid();
    return {...activityMap.get(activityId), blockId};
  });
  const skills = await bindSkills(tx,schoolId,skillMap,activities.flatMap(a => a.skillCodes));
  return {
    versionId, book:{id:bookId, stableId:entry.stable_book_id, revision:book.revision,
      edition:book.document.edition, title:book.document.title},
    page:{code, id:page.pageId, displayNumber:page.displayNumber, chapterId, layoutRevision:pin.revision},
    lesson:{id:page.lessonId, title:page.lessonTitle}, activities, skills
  };
}
