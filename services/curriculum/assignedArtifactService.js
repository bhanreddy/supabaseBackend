import {checksumOf} from './chapterFrameworkSchema.js';
import {authoringError as fail} from './authoringReceipt.js';
import {createR2ObjectStore} from '../content/r2ObjectStore.js';
import {studentCanonical,studentLearningDocument} from '../questionBank/serializers.js';

export function createAssignedArtifactService(sql,{storeFactory=()=>createR2ObjectStore()}={}){
  async function assignedVersion(tx,{schoolId,academicYearId,versionId}){
    if(!Number.isSafeInteger(schoolId)||schoolId<=0)throw fail(403,'TENANT_VIOLATION','Authenticated school required');
    const [row]=await tx`SELECT m.manifest,m.checksum FROM public.school_curriculum_assignments a
      JOIN public.academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id AND y.deleted_at IS NULL
      JOIN public.curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
      JOIN public.curriculum_release_manifests m ON m.curriculum_version_id=v.id
      WHERE a.school_id=${schoolId} AND a.academic_year_id=${academicYearId} AND a.curriculum_version_id=${versionId}
      AND a.status='ACTIVE' AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
      AND CURRENT_DATE BETWEEN y.start_date AND y.end_date FOR SHARE OF a`;
    if(!row)throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Artifact is not in this school’s active assignment');
    if(checksumOf(row.manifest)!==row.checksum)throw fail(503,'RELEASE_CHECKSUM_INVALID','Assigned manifest failed its integrity check');
    return row;
  }
  return {
    manifest:input=>sql.begin(async tx=>{
      const row=await assignedVersion(tx,input);
      if(input.teacherAuthorized)return row;
      const manifest={...row.manifest,assets:(row.manifest.assets||[]).filter(a=>a.role!=='teacher').map(a=>({asset_id:a.asset_id,revision:a.revision,checksum:a.checksum,mime_type:a.mime_type,size_bytes:a.size_bytes}))};
      return {manifest,checksum:checksumOf(manifest)};
    }),
    book:input=>sql.begin(async tx=>{
      await assignedVersion(tx,input);
      const [row]=await tx`SELECT p.book_id AS id,p.revision,p.checksum,r.document FROM public.curriculum_release_books p
        JOIN public.curriculum_book_revisions r ON r.book_id=p.book_id AND r.revision=p.revision AND r.checksum=p.checksum
        WHERE p.curriculum_version_id=${input.versionId} AND p.book_id=${input.bookId}`;
      if(!row)throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Published book not found');
      if(checksumOf(row.document)!==row.checksum)throw fail(503,'BOOK_CHECKSUM_INVALID','Published book failed its integrity check');return row;
    }),
    chapter:input=>sql.begin(async tx=>{
      await assignedVersion(tx,input);
      const [row]=await tx`SELECT p.master_chapter_id AS chapter_id,l.layout,l.checksum AS layout_checksum,e.document,e.checksum AS content_checksum,e.edit_version
        FROM public.curriculum_release_layouts p JOIN public.curriculum_layout_revisions l ON l.id=p.layout_revision_id AND l.checksum=p.checksum
        JOIN public.content_document_edits e ON e.content_document_id=l.content_document_id AND e.edit_version=l.content_edit_version AND e.checksum=l.content_checksum
        WHERE p.curriculum_version_id=${input.versionId} AND p.book_id=${input.bookId} AND p.master_chapter_id=${input.chapterId}`;
      if(!row)throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Published book chapter not found');
      if(checksumOf(row.document)!==row.content_checksum||checksumOf(row.layout)!==row.layout_checksum)throw fail(503,'ARTIFACT_CHECKSUM_INVALID','Published chapter failed its integrity check');
      return input.teacherAuthorized?row:{...row,document:studentLearningDocument(row.document),content_checksum:checksumOf(studentLearningDocument(row.document)),canonical_content_checksum:row.content_checksum,layout:studentLearningDocument(row.layout)};
    }),
    question:input=>sql.begin(async tx=>{
      await assignedVersion(tx,input);
      const [row]=await tx`SELECT r.question_id,r.revision,r.checksum,r.document FROM public.curriculum_release_questions p
        JOIN public.curriculum_question_revisions r ON r.question_id=p.question_id AND r.revision=p.revision AND r.checksum=p.checksum
        WHERE p.curriculum_version_id=${input.versionId} AND p.question_id=${input.questionId} AND p.revision=${input.revision}`;
      if(!row)throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Published question not found');
      if(checksumOf(row.document)!==row.checksum)throw fail(503,'QUESTION_CHECKSUM_INVALID','Published question failed its integrity check');return input.teacherAuthorized?row:studentCanonical(row);
    }),
    async asset(input){
      const row=await sql.begin(async tx=>{
        const release=await assignedVersion(tx,input);
        if(!input.teacherAuthorized&&(release.manifest.assets||[]).some(a=>a.asset_id===input.assetId&&a.revision===input.revision&&a.role==='teacher'))throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Student figure not found');
        const [asset]=await tx`SELECT r.bucket,r.storage_key,r.checksum,r.mime_type,COALESCE(to_jsonb(a)->>'audience','student') AS audience FROM public.curriculum_release_assets p
          JOIN public.curriculum_asset_revisions r ON r.asset_id=p.asset_id AND r.revision=p.revision AND r.checksum=p.checksum
          JOIN public.curriculum_assets a ON a.id=r.asset_id
          WHERE p.curriculum_version_id=${input.versionId} AND p.asset_id=${input.assetId} AND p.revision=${input.revision}`;
        if(!asset||(!input.teacherAuthorized&&asset.audience==='teacher'))throw fail(404,'ASSIGNED_ARTIFACT_NOT_FOUND','Published asset not found');return asset;
      });
      const store=storeFactory();if(row.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Assigned asset is not in this storage environment');
      return {url:await store.downloadUrl(row.storage_key,row.mime_type),checksum:row.checksum,expires_in:300};
    },
  };
}
