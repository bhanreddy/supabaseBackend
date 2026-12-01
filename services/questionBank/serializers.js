import {checksumOf} from '../curriculum/chapterFrameworkSchema.js';
export function studentAsset(link) {
  return {assetId:link.assetId,revision:link.revision,checksum:link.checksum,role:'student',placement:link.placement,
    order:link.order,alt:link.alt,printWidthMm:link.printWidthMm,printHeightMm:link.printHeightMm,
    ...(link.optionId?{optionId:link.optionId}:{}),...(link.subpartId?{subpartId:link.subpartId}:{}),...(link.panel?{panel:link.panel}:{})};
}
export function toRuntimeQuestion(row) {
  const q=row.document,b=q.metadata?.bank||{},ids=b.optionIds?.length?b.optionIds:(q.options||[]).map((_,i)=>String(i));
  const answer=q.type==='mcq'?[ids[typeof q.answer==='number'?q.answer:q.options.indexOf(q.answer)]]:q.answer;
  return {code:b.externalCode||null,title:q.title,question_text:q.prompt,question_type:q.type,default_marks:q.marks,
    difficulty:b.difficulty||'medium',bloom_level:b.bloom||null,options:q.options?.map((text,i)=>({id:ids[i],text}))||null,
    correct_answer:answer,rubric:b.rubric||null,solution:q.solution||null,version:row.revision,language:q.language,
    canonical_question_id:row.question_id,canonical_revision:row.revision,canonical_checksum:row.checksum,
    assets:q.assets||[],pedagogical_type:b.pedagogicalType||null,source_references:b.sourceReferences||[],
    accepted_alternatives:[...new Set([...(b.rubric?.accepted_alternatives||[]),...(b.teacherMetadata?.accepted_equivalents||[])])],
    selection_constraints:b.selectionConstraints||[],metadata:{bank:b,assets:q.assets||[],language:q.language,solution:q.solution||null}};
}
/** Allowlist, including nested assets/options. Adding a private source field
 * cannot silently widen student delivery as happened with shallow deletion. */
export function studentQuestion(q) {
  return {code:q.code||null,title:q.title||null,question_text:q.question_text,question_type:q.question_type,
    options:Array.isArray(q.options)?q.options.map(o=>typeof o==='string'?o:{id:o.id,text:o.text}):null,
    language:q.language||'en',pedagogical_type:q.pedagogical_type||null,
    assets:(q.assets||[]).filter(a=>a.role==='student').map(studentAsset)};
}
export function studentCanonical(row) {
  const q=row.document;
  const document={schemaVersion:q.schemaVersion,title:q.title,type:q.type,prompt:q.prompt,options:q.options,marks:q.marks,language:q.language,assets:(q.assets||[]).filter(a=>a.role==='student').map(studentAsset)};
  return {question_id:row.question_id,revision:row.revision,canonical_checksum:row.checksum,checksum:checksumOf(document),document};
}
export function studentSnapshot(s) {
  return {snapshot_id:s.snapshot_id||s.id,assessment_id:s.assessment_id,question_id:s.question_id,question_version:s.question_version,
    sequence:s.sequence,marks:s.marks,question_snapshot:studentQuestion(s.question_snapshot||{})};
}
export function schoolTeacherAllowed(user) {
  const roles=user?.roles||[];
  return roles.includes('admin') || (!roles.some(r=>['student','parent'].includes(r)) &&
    (user?.permissions||[]).some(p=>['questions.view_keys','questions.view','questions.create','assessments.manage','academics.manage','admin.manage'].includes(p)));
}
export function studentLearningDocument(document) {
  const privateFields=new Set(['answer','answers','correctanswer','solution','solutions','rubric','rubrics','teacher','teacherkey','teacherguidance','teacherannotations','teacheronlyannotations','distractorrationales','distractorexplanations','acceptedalternatives','metadata']);
  const clean=value=>{
    if(Array.isArray(value))return value.filter(v=>v?.role!=='teacher').map(clean);
    if(!value||typeof value!=='object')return value;
    return Object.fromEntries(Object.entries(value).filter(([key])=>!privateFields.has(key.toLowerCase().replace(/[^a-z]/g,''))).map(([key,v])=>[key,clean(v)]));
  };
  const safe=clean(document);
  for(const block of Object.values(safe.blocks||{}))if(block.semanticContent?.questions)block.semanticContent.questions=block.semanticContent.questions.map(q=>({prompt:q.prompt,options:q.options,points:q.points}));
  return safe;
}
export function assertSelection(questions,resolutions=[]) {
  const groups=new Map();
  for(const q of questions)for(const g of q.selection_constraints||q.metadata?.bank?.selectionConstraints||[]){
    const value=groups.get(g.group_id)||{...g,selected:[]};value.selected.push(q.code||q.metadata?.bank?.externalCode);groups.set(g.group_id,value);
  }
  const conflicts=[...groups.values()].filter(g=>new Set(g.selected).size>1);
  const unresolved=conflicts.filter(g=>!resolutions.some(r=>r.groupId===g.group_id&&typeof r.reason==='string'&&r.reason.trim().length>=10));
  if(unresolved.length)throw Object.assign(new Error('Review the overlapping objectives before creating this paper'),{statusCode:422,code:'SELECTION_REVIEW_REQUIRED',details:unresolved.map(g=>({groupId:g.group_id,codes:g.selected,reason:g.reason}))});
  return conflicts.map(g=>({groupId:g.group_id,codes:g.selected,reason:resolutions.find(r=>r.groupId===g.group_id).reason}));
}
