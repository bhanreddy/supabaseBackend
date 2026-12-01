import { createAssignedArtifactService } from '../curriculum/assignedArtifactService.js';
import { toRuntimeQuestion } from './serializers.js';
import { authoringError as fail } from '../curriculum/authoringReceipt.js';

export async function assertProjectionAssigned(sql,q,schoolId) {
  if(!q.canonical_question_id)return;
  const [row]=await sql`SELECT a.id FROM public.school_curriculum_assignments a JOIN public.academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id
    JOIN public.curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
    JOIN public.curriculum_release_questions p ON p.curriculum_version_id=a.curriculum_version_id
    WHERE a.school_id=${schoolId} AND a.status='ACTIVE' AND p.question_id=${q.canonical_question_id}
      AND p.revision=${q.canonical_revision} AND p.checksum=${q.canonical_checksum}
      AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
      AND y.deleted_at IS NULL AND CURRENT_DATE BETWEEN y.start_date AND y.end_date`;
  if(!row)throw fail(403,'QUESTION_NOT_ASSIGNED','This canonical question revision is not currently assigned to your school');
}
export function buildQuestionSnapshot(q) {
  return {code:q.code,title:q.title,question_text:q.question_text,question_type:q.question_type,difficulty:q.difficulty,bloom_level:q.bloom_level,
    options:q.options,correct_answer:q.correct_answer,rubric:q.rubric,solution:q.metadata?.solution||null,
    canonical_question_id:q.canonical_question_id||null,canonical_revision:q.canonical_revision||null,canonical_checksum:q.canonical_checksum||null,
    assets:q.metadata?.assets||[],pedagogical_type:q.metadata?.bank?.pedagogicalType||null,language:q.metadata?.language||'en',
    source_references:q.metadata?.bank?.sourceReferences||[],selection_constraints:q.metadata?.bank?.selectionConstraints||[],
    accepted_alternatives:[...new Set([...(q.metadata?.bank?.rubric?.accepted_alternatives||[]),...(q.metadata?.bank?.teacherMetadata?.accepted_equivalents||[])])]};
}
export async function assertStudentAssessmentAccess(sql,{schoolId,assessmentId,studentId,assignmentId=null}) {
  if(!studentId)throw fail(403,'STUDENT_ASSESSMENT_ACCESS_REQUIRED','A verified student assignment is required');
  const [row]=await sql`SELECT a.id FROM public.assessment_assignments a JOIN public.curriculum_v1_assessments ca ON ca.id=a.assessment_id AND ca.school_id=a.school_id
    JOIN public.students s ON s.id=${studentId} AND s.school_id=a.school_id AND s.deleted_at IS NULL
    WHERE a.school_id=${schoolId} AND a.assessment_id=${assessmentId} AND ca.status='published' AND ca.deleted_at IS NULL
      AND (${assignmentId}::uuid IS NULL OR a.id=${assignmentId}) AND a.available_from<=now() AND a.due_at>=now()
      AND (s.id=ANY(a.student_ids) OR (cardinality(a.student_ids)=0 AND EXISTS(
        SELECT 1 FROM public.student_enrollments e JOIN public.class_sections cs ON cs.id=e.class_section_id AND cs.school_id=e.school_id
        WHERE e.student_id=s.id AND e.school_id=a.school_id AND e.status='active' AND e.deleted_at IS NULL AND cs.deleted_at IS NULL
        AND cs.class_id=a.class_id AND e.start_date<=CURRENT_DATE AND (e.end_date IS NULL OR e.end_date>=CURRENT_DATE)
        AND (cardinality(a.section_ids)=0 OR cs.section_id::text=ANY(a.section_ids))))) LIMIT 1`;
  if(!row)throw fail(404,'ASSESSMENT_NOT_AVAILABLE','Assessment is not assigned and available to this student');
}
export async function resolveStudentIdentity(sql,{schoolId,personId,verifiedStudentId=null}) {
  const [s]=await sql`SELECT id FROM public.students WHERE school_id=${schoolId} AND (person_id=${personId||null} OR id=${verifiedStudentId}) AND deleted_at IS NULL`;
  if(!s)throw fail(403,'STUDENT_IDENTITY_REQUIRED','Your account is not linked to a student in this school');return s.id;
}
export function createQuestionRuntimeService(sql,options={}) {
  const assigned=createAssignedArtifactService(sql,options);
  return {
    async destinations(schoolId){
      return sql`SELECT a.academic_year_id,a.curriculum_version_id AS version_id,p.name AS product,v.release_name,v.version_label,
        e.chapter_id,ch.title AS chapter_title,count(*)::int AS question_count
        FROM public.school_curriculum_assignments a JOIN public.academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id AND y.deleted_at IS NULL
        JOIN public.curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED') JOIN public.curriculum_products p ON p.id=v.curriculum_product_id
        JOIN public.curriculum_release_questions r ON r.curriculum_version_id=v.id JOIN public.curriculum_question_bank_entries e ON e.question_id=r.question_id
        JOIN public.curriculum_master_chapters ch ON ch.id=e.chapter_id
        WHERE a.school_id=${schoolId} AND a.status='ACTIVE' AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
        AND CURRENT_DATE BETWEEN y.start_date AND y.end_date GROUP BY a.academic_year_id,a.curriculum_version_id,p.name,v.release_name,v.version_label,e.chapter_id,ch.title ORDER BY p.name,ch.title LIMIT 100`;
    },
    async list(input){
      await assigned.manifest(input);
      const rows=await sql`SELECT r.question_id AS id,r.revision,r.checksum,e.external_code AS code,e.chapter_id,q.document->>'title' AS title,
        q.document->>'type' AS type,q.document->>'marks' AS marks,q.document->'metadata'->'bank'->>'pedagogicalType' AS pedagogical_type,
        jsonb_array_length(COALESCE(q.document->'assets','[]'))>0 AS visual
        FROM public.curriculum_release_questions r JOIN public.curriculum_question_revisions q ON q.question_id=r.question_id AND q.revision=r.revision
        JOIN public.curriculum_question_bank_entries e ON e.question_id=r.question_id
        WHERE r.curriculum_version_id=${input.versionId} AND (${input.chapterId||null}::uuid IS NULL OR e.chapter_id=${input.chapterId||null})
        AND (${input.search||''}='' OR e.external_code ILIKE ${'%'+(input.search||'')+'%'} OR q.document->>'prompt' ILIKE ${'%'+(input.search||'')+'%'})
        ORDER BY e.external_code LIMIT 51 OFFSET ${input.offset||0}`;
      return {items:rows.slice(0,50),next_offset:rows.length>50?(input.offset||0)+50:null};
    },
    async project(input) {
    const row=await assigned.question({...input,teacherAuthorized:true}),q=toRuntimeQuestion(row),metadata={...q.metadata,curriculumVersionId:input.versionId,academicYearId:input.academicYearId};
    return sql.begin(async tx=>{
      await assertProjectionAssigned(tx,{...q,metadata},input.schoolId);
      await tx`INSERT INTO public.question_bank_items(school_id,code,title,question_text,question_type,difficulty,bloom_level,default_marks,options,correct_answer,rubric,metadata,status,version,canonical_question_id,canonical_revision,canonical_checksum)
        VALUES(${input.schoolId},${q.code},${q.title},${q.question_text},${q.question_type},${q.difficulty},${q.bloom_level},${q.default_marks},${q.options?tx.json(q.options):null},${tx.json(q.correct_answer)},${q.rubric?tx.json(q.rubric):null},${tx.json(metadata)},'active',${q.version},${row.question_id},${row.revision},${row.checksum}) ON CONFLICT DO NOTHING`;
      const [projection]=await tx`SELECT * FROM public.question_bank_items WHERE school_id=${input.schoolId} AND canonical_question_id=${row.question_id} AND canonical_revision=${row.revision}`;return projection;
    });
  }};
}
