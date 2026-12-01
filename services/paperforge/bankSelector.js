import crypto from 'node:crypto';
import { matchesLanguageSection, sectionLabel } from './languageSections.js';

export const bankError=(status,code,message,details)=>Object.assign(new Error(message),{status,statusCode:status,code,details});
export const normalize=value=>String(value??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
export const normalizeClass=value=>normalize(value).replace(/^(class|grade|standard)\s*/, '');
export const questionFingerprint = ids => crypto.createHash('sha256').update(JSON.stringify([...ids].sort())).digest('hex');
const rank=(seed,id)=>crypto.createHash('sha256').update(`${seed}:${id}`).digest('hex');
const bloom={KNOWLEDGE:'remember',UNDERSTANDING:'understand',APPLICATION:'apply',ANALYSIS:'analyze',EVALUATION:'evaluate',CREATION:'create'};
const mixedLevels = ['easy', 'medium', 'hard'];
export const hasStudentFigure = document => Array.isArray(document?.assets) && document.assets.some(asset => asset.role === 'student');
export const bankFormatMarks = section => section.source_marks_per_question ?? section.marks_per_question;

/** Exact format/marks matching; mixed papers also require all three difficulty levels.
 * Every question is selected once. Source co-selection groups need explicit
 * teacher resolutions. A bounded search failure is reported, never called a paper. */
export function selectBankQuestions({questions,sections,seed,resolutions=[],requiredChapters=[],includeImageQuestions,requiredScopes,excludedSets=new Set(),preview=false,mixedDifficulty=false}) {
  if(!Array.isArray(sections)||!sections.length||sections.length>20)throw bankError(422,'PF_BLUEPRINT_INVALID','Choose 1–20 sections');
  const figureIds = new Set(questions.filter(q => hasStudentFigure(q.document)).map(q => q.id));
  const pool = includeImageQuestions === false ? questions.filter(q => !figureIds.has(q.id)) : questions;
  let requested=0;
  let questionNumber = 0;
  let answerCount = 0;
  let totalMarks = 0;
  const slots=[];
  const formatCapacity = new Map();
  sections.forEach((s,index)=>{
    if(!['MCQ','VSA','SA','LA'].includes(s.question_type)||!Number.isInteger(s.count)||s.count<1||s.count>50||!Number.isFinite(s.marks_per_question)||s.marks_per_question<=0||s.marks_per_question>100)
      throw bankError(422,'PF_BLUEPRINT_INVALID',`Check count, type and marks for section ${index+1}`);
    const sourceMarks = bankFormatMarks(s);
    if (!Number.isFinite(sourceMarks) || sourceMarks <= 0 || sourceMarks > 100 ||
      (sourceMarks !== s.marks_per_question && Number(s.marks_per_question.toFixed(2)) !== s.marks_per_question)) {
      throw bankError(422, 'PF_BLUEPRINT_INVALID', `Use at most two decimal places for changed marks in section ${index + 1}.`);
    }
    const choice = s.choice;
    const printedCount = s.count + (choice?.count ?? 0);
    if (choice && (!['internal', 'external'].includes(choice.type) || !Number.isInteger(choice.count) || choice.count < 1 ||
      printedCount > 50 || (choice.type === 'internal' && choice.count > s.count))) {
      throw bankError(422, 'PF_BLUEPRINT_INVALID', `Check choice counts in section ${index + 1}. Print at most 50 prompts and use at most one internal pair per required question.`);
    }
    requested += printedCount;
    answerCount += s.count;
    totalMarks += s.count * s.marks_per_question;
    const chapterKeys = new Set(s.chapters?.map(normalize));
    const candidates = pool.filter(q => q.pedagogical_type === s.question_type && Number(q.marks) === sourceMarks
      && matchesLanguageSection(q.sectionType, s.section_type) && (!q.chapter || chapterKeys.has(normalize(q.chapter))));
    const label = sectionLabel(s.section_type) || s.question_type;
    if(candidates.length<printedCount)throw bankError(422,'PF_BANK_SHORTAGE',`Section ${index+1} needs ${printedCount} ${label} prompts from the ${sourceMarks}-mark bank format. ${candidates.length} available.`,{section:index,requested:printedCount,available:candidates.length,type:s.question_type,marks:sourceMarks});
    const baseFormat = `${s.question_type}:${sourceMarks}`;
    for (const format of s.section_type ? [baseFormat, `${baseFormat}:${s.section_type}`] : [baseFormat]) {
      const capacity = formatCapacity.get(format) || { requested: 0, eligible: new Set() };
      capacity.requested += printedCount;
      candidates.forEach(q => capacity.eligible.add(q.id));
      formatCapacity.set(format, capacity);
    }
    const pushSlot = option => slots.push({ section:index, number:slots.length, preferences:s, candidates, questionNumber, option });
    const numberedCount = choice?.type === 'internal' ? s.count : printedCount;
    for (let n = 0; n < numberedCount; n++) {
      questionNumber += 1;
      if (choice?.type === 'internal' && n >= s.count - choice.count) {
        pushSlot('a');
        pushSlot('b');
      } else pushSlot();
    }
  });
  if(requested>200)throw bankError(422,'PF_BLUEPRINT_INVALID','Choose at most 200 questions');
  if (mixedDifficulty && requested < mixedLevels.length) {
    throw bankError(422, 'PF_DIFFICULTY_SHORTAGE', 'Mixed difficulty needs at least three printed questions.');
  }
  if ([...formatCapacity.values()].some(({ requested, eligible }) => requested > eligible.size)) {
    throw bankError(422, 'PF_BANK_SHORTAGE', 'Sections sharing a question type and marks need more distinct questions than are available. Reduce their counts.');
  }
  const accepted=new Map(resolutions.filter(r=>typeof r.groupId==='string'&&typeof r.reason==='string'&&r.reason.trim().length>=10).map(r=>[r.groupId,r.reason.trim()]));
  const ordered=[...slots].sort((a,b)=>a.candidates.length-b.candidates.length||a.section-b.section||a.number-b.number);
  const coverage = requiredScopes || requiredChapters.map(label => ({ key: normalize(label), label }));
  const chapterKeys = new Map(pool.map(q => [q.id, requiredScopes ? q.scope_key : normalize(q.chapter)]));
  const chapterCounts = new Map(coverage.map(({ key }) => [key, 0]));
  const coverageCode = requiredScopes ? 'PF_TOPIC_SHORTAGE' : 'PF_CHAPTER_SHORTAGE';
  const coverageLabel = requiredScopes ? 'selected scope' : 'selected chapter';
  const lastChapterSlot = new Map();
  const difficultyById = new Map(mixedDifficulty ? pool.map(q => [q.id, normalize(q.difficulty)]) : []);
  const difficultyCounts = new Map(mixedDifficulty ? mixedLevels.map(level => [level, 0]) : []);
  const lastDifficultySlot = new Map();
  let lastFigureSlot = -1;
  ordered.forEach((slot, index) => slot.candidates.forEach(q => {
    lastChapterSlot.set(chapterKeys.get(q.id), index);
    const level = difficultyById.get(q.id);
    if (difficultyCounts.has(level)) lastDifficultySlot.set(level, index);
    if (figureIds.has(q.id)) lastFigureSlot = index;
  }));
  if (includeImageQuestions === true && lastFigureSlot < 0) {
    throw bankError(422, 'PF_IMAGE_SHORTAGE', 'No image-based questions match the selected chapters, question types and marks. Add an eligible format or turn images off.');
  }
  const unavailable = coverage.filter(({ key }) => !lastChapterSlot.has(key)).map(({ label }) => label);
  if (unavailable.length) throw bankError(422, coverageCode, `No eligible questions for ${unavailable.join(', ')}. Adjust question types, marks or image settings.`, { scope: unavailable });
  if (requested < coverage.length) throw bankError(422, coverageCode, `Add at least one question per ${coverageLabel}.`);
  const missingLevels = [...difficultyCounts.keys()].filter(level => !lastDifficultySlot.has(level));
  if (missingLevels.length) {
    throw bankError(422, 'PF_DIFFICULTY_SHORTAGE',
      `No eligible ${missingLevels.join(' or ')} questions match this blueprint. Add chapters or question formats, or adjust image settings.`);
  }
  const eligibleIds = new Set(slots.flatMap(slot => slot.candidates.map(q => q.id)));
  if (excludedSets.size && requested === eligibleIds.size && excludedSets.has(questionFingerprint(eligibleIds))) {
    throw bankError(422, 'PF_NO_NEW_VERSION', 'The eligible questions cannot produce another distinct version.');
  }
  const selected=new Map(),used=new Set(),groups=new Map(),ranks=new Map(pool.map(q=>[q.id,rank(seed,q.id)]));let steps=0;
  const constraints = new Map(pool.map(q => [q.id, q.document.metadata?.bank?.selectionConstraints || []]));
  const groupsByQuestion = new Map([...constraints].map(([id, items]) => [id, items.map(group => group.group_id)]));
  const groupIds = q => groupsByQuestion.get(q.id);
  let inspected = 0;
  const budgetExceeded = () => steps > 50000 || inspected > 2000000;
  const difficultyUse = level => difficultyCounts.get(level) ?? requested + 1;
  const preference=(q,s)=>(mixedDifficulty||normalize(q.difficulty)===normalize(s.difficulty)?0:2)+(q.bloom===bloom[s.bloom_target]?0:1);
  let repeatedSet = false;
  function search(i,strict,needsFigure){
    steps += 1;
    if(budgetExceeded())return false;
    if (needsFigure && lastFigureSlot < i) return false;
    let uncovered = 0;
    for (const [chapter, count] of chapterCounts) {
      if (count) continue;
      if (lastChapterSlot.get(chapter) < i) return false;
      uncovered += 1;
    }
    if (uncovered > ordered.length - i) return false;
    let missing = 0;
    let dueLevel;
    for (const [level, count] of difficultyCounts) {
      if (count) continue;
      const lastSlot = lastDifficultySlot.get(level);
      if (lastSlot < i) return false;
      if (lastSlot === i) {
        if (dueLevel) return false;
        dueLevel = level;
      }
      missing += 1;
    }
    if (missing > ordered.length - i) return false;
    if (i === ordered.length) {
      if (excludedSets.size && excludedSets.has(questionFingerprint(used))) {
        repeatedSet = true;
        return false;
      }
      return true;
    }
    const slot = ordered[i];
    inspected += slot.candidates.length;
    if (budgetExceeded()) return false;
    const onlyMissingLevelsFit = mixedDifficulty && missing === ordered.length - i;
    const candidates=slot.candidates.filter(q=>{
      const level = difficultyById.get(q.id);
      return !used.has(q.id) && (!dueLevel || level === dueLevel) && (!onlyMissingLevelsFit || difficultyUse(level) === 0);
    }).sort((a,b)=>{
      const overlap=q=>groupIds(q).reduce((n,g)=>n+(groups.get(g)||0),0);
      const coveragePriority = q => Number(chapterCounts.get(chapterKeys.get(q.id)) === 0);
      const figurePriority = needsFigure ? Number(figureIds.has(b.id)) - Number(figureIds.has(a.id)) : 0;
      const balancePriority = mixedDifficulty ? difficultyUse(difficultyById.get(a.id)) - difficultyUse(difficultyById.get(b.id)) : 0;
      return overlap(a)-overlap(b)||figurePriority||coveragePriority(b)-coveragePriority(a)||balancePriority||preference(a,slot.preferences)-preference(b,slot.preferences)||ranks.get(a.id).localeCompare(ranks.get(b.id));
    });
    for(const q of candidates){
      const ids=groupIds(q);if(strict&&ids.some(g=>groups.has(g)&&!accepted.has(g)))continue;
      const chapter = chapterKeys.get(q.id);
      const level = difficultyById.get(q.id);
      if (chapterCounts.has(chapter)) chapterCounts.set(chapter, chapterCounts.get(chapter) + 1);
      if (difficultyCounts.has(level)) difficultyCounts.set(level, difficultyCounts.get(level) + 1);
      selected.set(slot,q);used.add(q.id);ids.forEach(g=>groups.set(g,(groups.get(g)||0)+1));
      if(search(i+1,strict,needsFigure && !figureIds.has(q.id)))return true;
      if (chapterCounts.has(chapter)) chapterCounts.set(chapter, chapterCounts.get(chapter) - 1);
      if (difficultyCounts.has(level)) difficultyCounts.set(level, difficultyCounts.get(level) - 1);
      selected.delete(slot);used.delete(q.id);ids.forEach(g=>{const n=groups.get(g)-1;n?groups.set(g,n):groups.delete(g);});
      if(budgetExceeded())return false;
    }
    return false;
  }
  const independentUpperBound=new Set(pool.map(q=>groupIds(q).find(g=>!accepted.has(g))||`ungrouped:${q.id}`)).size;
  const requireFigure = includeImageQuestions === true;
  if(requested>independentUpperBound||!search(0,true,requireFigure)){
    selected.clear();used.clear();groups.clear();steps=0;inspected=0;
    if(!search(0,false,requireFigure)) {
      if (budgetExceeded()) throw bankError(422, 'PF_SELECTION_COMPLEX', 'The selection is too constrained to finish. Reduce counts or simplify the chapter scope.');
      if (repeatedSet) throw bankError(422, 'PF_NO_NEW_VERSION', 'The eligible questions cannot produce another distinct version.');
      if (mixedDifficulty) throw bankError(422, 'PF_DIFFICULTY_SHORTAGE', 'The selected chapters and formats cannot fit all three difficulty levels with these counts and image settings. Adjust the blueprint and try again.');
      if (requireFigure) throw bankError(422, 'PF_IMAGE_SHORTAGE', 'The requested counts cannot cover every selected chapter and include an image-based question. Adjust counts, marks or chapter selection.');
      if (requiredScopes) throw bankError(422, coverageCode, 'These section counts cannot cover all selected topics with distinct questions.', { scope: coverage.map(({ label }) => label) });
      throw bankError(422,'PF_BANK_SHORTAGE','This blueprint cannot cover the selected scope with distinct questions. Adjust counts, marks or chapters.');
    }
  }
  const result = slots.map(slot => ({...selected.get(slot), section:slot.section, examMarks:slot.preferences.marks_per_question,
    questionNumber:slot.questionNumber, choiceOption:slot.option}));
  const conflicts=new Map();
  for(const q of result)for(const g of q.document.metadata?.bank?.selectionConstraints||[]){
    const row=conflicts.get(g.group_id)||{groupId:g.group_id,reason:g.reason,codes:[]};row.codes.push(q.external_code);conflicts.set(g.group_id,row);
  }
  const repeated=[...conflicts.values()].filter(g=>g.codes.length>1),unresolved=repeated.filter(g=>!accepted.has(g.groupId));
  if(unresolved.length && !preview)throw bankError(422,'SELECTION_REVIEW_REQUIRED','Review the overlapping objectives and enter a reason for each before generating',unresolved);
  const distribution={types:{},difficulty:{},bloom:{},chapters:Object.create(null),image_questions:result.filter(q=>hasStudentFigure(q.document)).length};
  for(const q of result)for(const [key,value] of [['types',q.pedagogical_type],['difficulty',q.difficulty],['bloom',q.bloom]])distribution[key][value]=(distribution[key][value]||0)+1;
  for (const q of result) if (q.chapter) distribution.chapters[q.chapter] = (distribution.chapters[q.chapter] || 0) + 1;
  if (requiredScopes) {
    distribution.scopes = coverage.map(({ key, label }) => ({
      key, label, count: result.filter(q => q.scope_key === key).length,
    }));
  }
  return {questions:result,totalMarks:Number(totalMarks.toFixed(8)),answerCount,distribution,resolutions:repeated.map(g=>({...g,decision:accepted.get(g.groupId)}))};
}
