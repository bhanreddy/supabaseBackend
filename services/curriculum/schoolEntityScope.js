import {authoringError as fail} from './authoringReceipt.js';
export async function resolveAssignedEntity(tx,{schoolId,academicYearId,entityType,entityId}){
  if(!Number.isSafeInteger(schoolId)||schoolId<=0||!academicYearId)throw fail(422,'SCHOOL_YEAR_REQUIRED','Authenticated school and academic year are required');
  const [year]=await tx`SELECT id FROM public.academic_years WHERE id=${academicYearId} AND school_id=${schoolId} AND deleted_at IS NULL FOR UPDATE`;
  if(!year)throw fail(404,'ACADEMIC_YEAR_NOT_FOUND','Academic year does not belong to this school');
  let rows;
  if(entityType==='OFFERING')rows=await tx`SELECT o.id AS entity_id,NULL::uuid AS stable_id,o.curriculum_version_id,o.metadata AS snapshot FROM public.curriculum_offerings o WHERE o.id=${entityId}`;
  else if(entityType==='UNIT')rows=await tx`SELECT u.id AS entity_id,u.stable_unit_id AS stable_id,o.curriculum_version_id,to_jsonb(u) AS snapshot FROM public.curriculum_master_units u JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE u.id=${entityId}`;
  else if(entityType==='CHAPTER')rows=await tx`SELECT ch.id AS entity_id,ch.stable_chapter_id AS stable_id,o.curriculum_version_id,to_jsonb(ch) AS snapshot FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE ch.id=${entityId}`;
  else if(entityType==='LESSON')rows=await tx`SELECT l.id AS entity_id,l.stable_lesson_id AS stable_id,o.curriculum_version_id,to_jsonb(l) AS snapshot FROM public.curriculum_master_lessons l JOIN public.curriculum_master_chapters ch ON ch.id=l.chapter_id JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE l.id=${entityId}`;
  else if(entityType==='ACTIVITY')rows=await tx`SELECT act.id AS entity_id,NULL::uuid AS stable_id,o.curriculum_version_id,to_jsonb(act) AS snapshot FROM public.curriculum_activities act
    JOIN public.curriculum_lesson_activities link ON link.activity_id=act.id JOIN public.curriculum_master_lessons l ON l.id=link.lesson_id
    JOIN public.curriculum_master_chapters ch ON ch.id=l.chapter_id JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE act.id=${entityId}`;
  else throw fail(422,'INVALID_ENTITY_TYPE','Unsupported curriculum entity type');
  for(const row of rows){
    const [assignment]=await tx`SELECT id FROM public.school_curriculum_assignments WHERE school_id=${schoolId} AND academic_year_id=${academicYearId} AND curriculum_version_id=${row.curriculum_version_id}
      AND status='ACTIVE' AND effective_from<=CURRENT_DATE AND (effective_until IS NULL OR effective_until>=CURRENT_DATE) FOR UPDATE`;
    if(assignment)return row;
  }
  throw fail(404,'ASSIGNED_ENTITY_NOT_FOUND','Entity does not belong to this school’s active curriculum assignment');
}
