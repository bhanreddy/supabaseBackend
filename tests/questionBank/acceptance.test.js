import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import {fixture,authorId,secondAuthorId,yearId,BUNDLE} from './fixture.js';
import {adaptBundle,readBundleZip,readBundleDirectory,ADAPTER} from '../../services/questionBank/bundleReader.js';
import {createQuestionImportService,readUpload} from '../../services/questionBank/importService.js';
import {createQuestionBankService} from '../../services/questionBank/bankService.js';
import {createQuestionRuntimeService,buildQuestionSnapshot,assertStudentAssessmentAccess} from '../../services/questionBank/runtimeService.js';
import {toRuntimeQuestion,studentQuestion,studentSnapshot,assertSelection} from '../../services/questionBank/serializers.js';
import {renderQuestionPaper} from '../../services/questionBank/paperRenderer.js';
import {bankReleasePins,sealQuestionBank} from '../../services/questionBank/releaseService.js';
import {verifyReleaseObjects} from '../../services/curriculum/bookReleaseService.js';
import {createQuestionBankAuthoringRouter} from '../../routes/questionBankAuthoringRoutes.js';
import {checksumOf} from '../../services/curriculum/chapterFrameworkSchema.js';
import {CURRICULUM_PERMISSIONS as P,PLATFORM_JWT_ISSUER,PLATFORM_JWT_AUDIENCE} from '../../services/curriculum/platformPermissions.js';
import {document as chapterDocument} from '../support/authoringFixture.js';
import {createCurriculumAuthoringService} from '../../services/curriculum/curriculumAuthoringService.js';
import {createAssignedArtifactService} from '../../services/curriculum/assignedArtifactService.js';
import {createAssetRecoveryService} from '../../services/curriculum/assetRecoveryService.js';

const zip=()=>fs.readFile(`${BUNDLE}/output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip`);
const code=n=>`Q-TS-BIO-G10-CH01-${String(n).padStart(3,'0')}`;
async function imported(f,key='exact-bank'){
  const service=createQuestionImportService(f.sql,{objectStoreFactory:()=>f.store}),p=await service.preview({bytes:await zip(),mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:`preview-${key}`});
  await service.transition({jobId:p.id,actorId:authorId,action:'commit',idempotencyKey:`commit-${key}`});const result=await service.runOne();assert.equal(result.status,'COMPLETED');return {service,job:await service.status(p.id,authorId)};
}

test('exact directory and review ZIP: 100 validated questions, 20 logical assets, correct C -> 2 and subjective VSA',async()=>{
  const fromZip=await adaptBundle(readBundleZip(await zip())),fromDirectory=await adaptBundle(await readBundleDirectory(BUNDLE));
  assert.equal(fromZip.packageHash,fromDirectory.packageHash);assert.deepEqual(fromZip.preview.distribution,{MCQ:30,VSA:25,SA:30,LA:15});
  assert.equal(fromZip.preview.total,100);assert.equal(fromZip.preview.visual,10);assert.equal(fromZip.preview.logicalAssets,20);assert.equal(fromZip.preview.verifiedAssets,20);assert.deepEqual(fromZip.preview.errors,[]);assert.equal(fromZip.preview.approved,0);
  const mcq=fromZip.records.find(q=>q.code===code(2)),vsa=fromZip.records.find(q=>q.code===code(31));assert.equal(mcq.document.answer,2);assert.equal(mcq.document.options[2],'12');
  assert.equal(vsa.document.type,'short_answer');assert.equal(vsa.document.metadata.bank.pedagogicalType,'VSA');assert.ok(vsa.document.metadata.bank.rubric.accepted_alternatives.includes('Soil water and atmospheric CO2.'));
  assert.equal(fromZip.assets[0].width_px,2000);assert.equal(fromZip.assets[0].manifestDimensions.width,1000);
});

test('missing/tampered PNGs block exactly affected records; unknown fields fail instead of being dropped',async()=>{
  const files=readBundleZip(await zip());files.delete('assets/student/v01-r1.png');const b=await adaptBundle(files);assert.equal(b.preview.blocked,1);assert.equal(b.records.find(r=>r.code===code(61)).blocked.length>0,true);
  const corrupt=readBundleZip(await zip());corrupt.set('assets/student/v09-r1.png',Buffer.from('<html>wrong MIME</html>'));const c=await adaptBundle(corrupt);assert.ok(c.preview.assetErrors.some(e=>e.asset_id==='V09'));assert.equal(c.preview.blocked,1);
  const questions=JSON.parse(files.get('draft/questions.json'));questions[0].unmapped_semantics='must not drop';files.set('draft/questions.json',Buffer.from(JSON.stringify(questions)));const d=await adaptBundle(files);assert.ok(d.preview.errors.some(e=>e.code===code(1)));
  const envelope={adapter:ADAPTER,files:Object.fromEntries([...readBundleZip(await zip())].filter(([name])=>name.endsWith('.json')).map(([name,bytes])=>[name,JSON.parse(bytes)]))};
  const flat=await adaptBundle(readUpload(Buffer.from(JSON.stringify(envelope)),'application/json'));assert.equal(flat.preview.valid,100);assert.equal(flat.preview.blocked,10);
});

test('full isolated import/replay, revisions, recoverable failures, snapshot/media/HTTP boundaries',async t=>{
  const f=await fixture();let server;
  try{
    const {service,job}=await imported(f),bank=createQuestionBankService(f.sql,{objectStoreFactory:()=>f.store});
    assert.equal(Object.keys(job.results).length,100);assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_question_revisions')).rows[0].n,100);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_asset_revisions')).rows[0].n,20);assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_question_reviews')).rows[0].n,0);
    const q61=await bank.detail(job.results[code(61)].question_id),q94=await bank.detail(job.results[code(94)].question_id);
    for(const q of [q61,q94]){assert.equal(q.document.assets.length,2);assert.deepEqual(q.document.assets.map(a=>a.role),['student','teacher']);}
    const leaking=structuredClone(q61.document);leaking.assets[1].role='student';leaking.assets[1].order=1;
    await assert.rejects(()=>bank.save({questionId:q61.question_id,document:leaking,base:q61,actorId:authorId,idempotencyKey:'teacher-cannot-be-student'}),e=>e.code==='TEACHER_ASSET_PROTECTED');
    const second=await service.preview({bytes:await zip(),mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'preview-identical-second'});
    assert.equal(second.preview.rows.filter(r=>r.change==='unchanged').length,100);
    await service.transition({jobId:second.id,actorId:authorId,action:'commit',idempotencyKey:'commit-identical-second'});assert.equal((await service.runOne()).completed,100);
    const replay=await service.status(second.id,authorId);assert.deepEqual(Object.fromEntries(Object.entries(job.results).map(([c,r])=>[c,r.question_id])),Object.fromEntries(Object.entries(replay.results).map(([c,r])=>[c,r.question_id])));
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_question_revisions')).rows[0].n,100);assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_asset_revisions')).rows[0].n,20);
    await f.sql`UPDATE curriculum_question_import_assets SET asset_revision=NULL`;
    await f.sql`UPDATE curriculum_question_import_jobs SET status='RUNNING',results='{}',lease_until=now()-interval '1 second' WHERE id=${second.id}`;
    assert.equal((await createQuestionImportService(f.sql,{objectStoreFactory:()=>f.store}).runOne()).completed,100);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_asset_revisions')).rows[0].n,20);
    const same=await service.preview({bytes:await zip(),mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'preview-identical-second'});assert.equal(same.id,second.id);
    await assert.rejects(async()=>service.preview({bytes:await zip(),mime:'application/zip',destination:{...f.destination,language:'te'},actorId:authorId,idempotencyKey:'preview-identical-second'}),e=>e.code==='DESTINATION_CONTEXT_MISMATCH');
    await assert.rejects(()=>service.status(job.id,secondAuthorId),e=>e.code==='IMPORT_JOB_NOT_FOUND');

    // Storage/mime/checksum/session failures use the real existing confirmation path.
    const png=await fs.readFile(`${BUNDLE}/assets/student/v01-r1.png`),hash=crypto.createHash('sha256').update(png).digest('hex');
    const upload=await bank.resources.initiateUpload({title:'failure fixture',filename:'figure.png',mime:'image/png',size:png.length,checksum:hash,actorId:authorId,idempotencyKey:'image-failure-fixture'});
    const [u]=await f.sql`SELECT * FROM curriculum_asset_uploads WHERE id=${upload.upload_id}`;
    await f.store.putQuarantine(u.quarantine_key,Buffer.alloc(png.length),'image/png');await assert.rejects(()=>bank.resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId}),e=>e.code==='ASSET_VERIFICATION_FAILED');
    await f.store.putQuarantine(u.quarantine_key,png,'image/png');f.injectWriteFailure();await assert.rejects(()=>bank.resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId}),e=>e.code==='ISOLATED_STORAGE_FAILURE');
    await f.sql`UPDATE curriculum_asset_uploads SET expires_at=now()-interval '1 second' WHERE id=${upload.upload_id}`;await assert.rejects(()=>bank.resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId}),e=>e.code==='UPLOAD_EXPIRED');
    await f.sql`UPDATE curriculum_asset_uploads SET status='EXPIRED',expires_at=now()-interval '3 minutes' WHERE id=${upload.upload_id}`;
    const orphanKey=`${f.store.prefix}/assets/${u.asset_id}/v${u.revision}/${hash}`;await f.store.putImmutable(orphanKey,png,'image/png');
    assert.equal((await createAssetRecoveryService(f.sql,{sourceFactory:()=>f.store}).cleanUncommittedAssets()).cleaned,1);await assert.rejects(()=>f.store.read(orphanKey,png.length),e=>e.code==='ENOENT');
    const wrongMime=Buffer.from('<html>this is not a PNG</html>'),mimeUpload=await bank.resources.initiateUpload({title:'wrong mime',filename:'figure.png',mime:'image/png',size:wrongMime.length,checksum:crypto.createHash('sha256').update(wrongMime).digest('hex'),actorId:authorId,idempotencyKey:'image-wrong-mime-fixture'});
    const [mu]=await f.sql`SELECT quarantine_key FROM curriculum_asset_uploads WHERE id=${mimeUpload.upload_id}`;await f.store.putQuarantine(mu.quarantine_key,wrongMime,'image/png');await assert.rejects(()=>bank.resources.confirmUpload({uploadId:mimeUpload.upload_id,actorId:authorId}),e=>e.code==='ASSET_MIME_REJECTED');

    const editing=structuredClone(q61.document);editing.prompt+=' State your reasoning clearly.';
    const updated=await bank.save({questionId:q61.question_id,document:editing,base:q61,actorId:authorId,idempotencyKey:'concurrent-first-save'});assert.equal(updated.revision,2);
    await assert.rejects(()=>bank.save({questionId:q61.question_id,document:{...editing,title:'stale author'},base:q61,actorId:secondAuthorId,idempotencyKey:'concurrent-stale-save'}),e=>e.code==='QUESTION_CONFLICT');
    assert.equal((await bank.detail(q61.question_id,1)).document.prompt,q61.document.prompt);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_question_asset_links WHERE question_id=$1',[q61.question_id])).rows[0].n,4);
    await assert.rejects(()=>f.db.query('UPDATE curriculum_question_asset_links SET alt_text=$1 WHERE question_id=$2',['changed',q61.question_id]),e=>e.code==='55000');

    // Partial recovery and lease reclamation: 99 identical records can complete;
    // the reviewer-edited record is left blocked and untouched.
    const blocked=await service.preview({bytes:await zip(),mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'preview-reviewer-edited'});
    assert.ok(blocked.preview.rows.find(r=>r.code===code(61)).blocked.length);
    await service.transition({jobId:blocked.id,actorId:authorId,action:'commit',acceptUpdates:true,idempotencyKey:'commit-reviewer-edited'});
    await f.sql`UPDATE curriculum_question_import_jobs SET status='RUNNING',lease_token=${crypto.randomUUID()},lease_until=now()-interval '1 second' WHERE id=${blocked.id}`;
    const resumed=await createQuestionImportService(f.sql,{objectStoreFactory:()=>f.store}).runOne();assert.equal(resumed.status,'PARTIAL');assert.equal(resumed.completed,99);assert.equal(resumed.blocked,1);
    await service.transition({jobId:blocked.id,actorId:authorId,action:'cancel',idempotencyKey:'cancel-partial-import'});assert.equal((await service.status(blocked.id,authorId)).status,'CANCELLED');

    // An intentionally corrected import previews fields and requires acceptance.
    const envelope={adapter:ADAPTER,files:Object.fromEntries([...readBundleZip(await zip())].filter(([name])=>name.endsWith('.json')).map(([name,bytes])=>[name,JSON.parse(bytes)]))};
    envelope.files['draft/questions.json'][1].question_text+=' Choose one option.';const correctedBytes=Buffer.from(JSON.stringify(envelope));
    const correction=await service.preview({bytes:correctedBytes,mime:'application/json',destination:f.destination,actorId:authorId,idempotencyKey:'corrected-draft-preview'});
    assert.equal(correction.preview.rows.find(r=>r.code===code(2)).change,'update');
    await assert.rejects(()=>service.transition({jobId:correction.id,actorId:authorId,action:'commit',idempotencyKey:'corrected-no-accept'}),e=>e.code==='IMPORT_DIFF_ACCEPTANCE_REQUIRED');
    await assert.rejects(()=>service.preview({bytes:correctedBytes,mime:'application/json',destination:f.destination,actorId:authorId,idempotencyKey:'preview-identical-second'}),e=>e.code==='IDEMPOTENCY_KEY_REUSED');
    await service.transition({jobId:correction.id,actorId:authorId,action:'commit',acceptUpdates:true,idempotencyKey:'corrected-draft-accept'});assert.equal((await service.runOne()).status,'PARTIAL');
    assert.equal((await bank.detail(job.results[code(2)].question_id)).revision,2);assert.equal((await bank.detail(job.results[code(2)].question_id,1)).document.answer,2);

    // Explicit synthetic reviewer decisions only in this disposable database.
    // All 100 actual imported records above remained unapproved at import time.
    await assert.rejects(()=>bankReleasePins(f.sql,f.version.id),e=>e.code==='QUESTION_APPROVAL_REQUIRED');
    await f.db.query('DELETE FROM curriculum_question_bank_entries WHERE question_id<>ALL($1::uuid[])',[[q61.question_id,q94.question_id]]);
    const current61=await bank.detail(q61.question_id);
    for(const q of [current61,q94]){
      await bank.review({questionId:q.question_id,revision:q.revision,base:q,action:'reviewed',reason:'Synthetic isolated fixture content and figure checks',contentChecked:true,assetsChecked:true,actorId:secondAuthorId,idempotencyKey:`test-review-${q.question_id}`});
      await assert.rejects(()=>bank.review({questionId:q.question_id,revision:q.revision,base:q,action:'approved',reason:'Self approval denied',contentChecked:true,assetsChecked:true,actorId:authorId,idempotencyKey:`self-approve-${q.question_id}`}),e=>e.code==='INDEPENDENT_APPROVAL_REQUIRED');
      await bank.review({questionId:q.question_id,revision:q.revision,base:q,action:'approved',reason:'Synthetic isolated approval, never live academic approval',contentChecked:true,assetsChecked:true,actorId:secondAuthorId,idempotencyKey:`test-approve-${q.question_id}`});
    }
    const evidence=await verifyReleaseObjects(f.sql,f.version.id,{storeFactory:()=>f.store}),sealed=await f.sql.begin(tx=>sealQuestionBank(tx,f.version.id,evidence,{dryRun:true}));assert.equal(sealed.questions.length,2);assert.equal(sealed.assets.length,4);
    const authoring=createCurriculumAuthoringService(f.sql,{storeFactory:()=>f.store});
    const content=await authoring.saveChapterDocument({chapterId:f.chapter.id,curriculumVersionId:f.version.id,document:{...chapterDocument,config:{...chapterDocument.config,grade:10,subject:'Biological Science',title:'Nutrition'}},base:{revision:0,edit_version:0,checksum:null},actorId:authorId,idempotencyKey:'synthetic-chapter-content'});
    await authoring.submitChapterRevision({chapterId:f.chapter.id,revision:content.revision,actorId:authorId});await authoring.approveChapterRevision({chapterId:f.chapter.id,revision:content.revision,actorId:secondAuthorId});
    await authoring.submitForReview(f.version.id,authorId);await authoring.addReview(f.version.id,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});await authoring.approveVersion(f.version.id,secondAuthorId);
    const published=await authoring.publishVersion(f.version.id,{publishedBy:secondAuthorId});assert.equal(published.version.status,'PUBLISHED');
    await f.sql`INSERT INTO school_curriculum_assignments(school_id,academic_year_id,curriculum_product_id,curriculum_version_id,status) VALUES(1,${yearId},${f.product.id},${f.version.id},'ACTIVE')`;
    const runtime=createQuestionRuntimeService(f.sql),projection=await runtime.project({schoolId:1,academicYearId:yearId,versionId:f.version.id,questionId:q61.question_id,revision:current61.revision});
    const again=await runtime.project({schoolId:1,academicYearId:yearId,versionId:f.version.id,questionId:q61.question_id,revision:current61.revision});assert.equal(again.id,projection.id);
    await assert.rejects(()=>runtime.project({schoolId:2,academicYearId:yearId,versionId:f.version.id,questionId:q61.question_id,revision:current61.revision}),e=>e.code==='ASSIGNED_ARTIFACT_NOT_FOUND');
    const projected94=await runtime.project({schoolId:1,academicYearId:yearId,versionId:f.version.id,questionId:q94.question_id,revision:q94.revision});
    const assigned=createAssignedArtifactService(f.sql,{storeFactory:()=>f.store}),studentFigure=q61.document.assets.find(a=>a.role==='student'),teacherFigure=q61.document.assets.find(a=>a.role==='teacher');
    const schoolScope={schoolId:1,academicYearId:yearId,versionId:f.version.id};
    await assert.rejects(()=>assigned.asset({...schoolScope,assetId:teacherFigure.assetId,revision:teacherFigure.revision}),e=>e.code==='ASSIGNED_ARTIFACT_NOT_FOUND');
    const studentMedia=await assigned.asset({...schoolScope,assetId:studentFigure.assetId,revision:studentFigure.revision});assert.equal((await fetch(studentMedia.url)).status,200);
    const safeCanonical=await assigned.question({...schoolScope,questionId:q61.question_id,revision:current61.revision});assert.doesNotMatch(JSON.stringify(safeCanonical),/"answer"|teacher|rubric/);
    await assert.rejects(()=>f.db.query('UPDATE question_bank_items SET title=$1 WHERE id=$2',['overwrite',projection.id]),e=>e.code==='55000');

    // Use the actual snapshot service and runtime evaluator with the disposable SQL.
    t.mock.module('../../db.js',{defaultExport:f.sql});
    const {default:Snapshot}=await import('../../services/assessmentSnapshotService.js');
    const {default:Evaluation}=await import('../../services/assessmentEvaluationEngine.js');
    const assessmentId=crypto.randomUUID(),studentId=crypto.randomUUID(),otherStudent=crypto.randomUUID();
    await f.sql`INSERT INTO curriculum_v1_assessments(id,school_id,title,status) VALUES(${assessmentId},1,'Nutrition fixture','draft')`;
    const paper=await Snapshot.publishAssessment({schoolId:1,assessmentId,questionIds:[projection.id,projected94.id]});assert.equal(paper.snapshots.length,2);assert.equal(paper.snapshots[0].question_snapshot.assets.length,2);
    await f.sql`INSERT INTO students(id,school_id,person_id) VALUES(${studentId},1,${crypto.randomUUID()}),(${otherStudent},2,${crypto.randomUUID()})`;
    await f.sql`INSERT INTO assessment_assignments(school_id,assessment_id,class_id,student_ids,available_from,due_at) VALUES(1,${assessmentId},${crypto.randomUUID()},${[studentId]},now()-interval '1 hour',now()+interval '1 hour')`;
    const safe=await Snapshot.getAssessmentSnapshots({schoolId:1,assessmentId,studentView:true,studentId});
    assert.equal(safe[0].question_snapshot.assets.length,1);assert.equal(safe[0].question_snapshot.assets[0].role,'student');assert.doesNotMatch(JSON.stringify(safe),/correct_answer|rubric|accepted_alternatives|teacherMetadata|Teacher key|teacher_only_annotations/);
    await assert.rejects(()=>Snapshot.getAssessmentSnapshots({schoolId:1,assessmentId,studentView:true,studentId:otherStudent}),e=>e.code==='ASSESSMENT_NOT_AVAILABLE');
    assert.deepEqual(await Snapshot.getAssessmentSnapshots({schoolId:2,assessmentId}),[]);
    await assert.rejects(()=>f.db.query('UPDATE assessment_question_snapshots SET marks=99 WHERE assessment_id=$1',[assessmentId]),e=>e.code==='55000');
    await assert.rejects(()=>f.db.query('DELETE FROM assessment_question_snapshots WHERE assessment_id=$1',[assessmentId]),e=>e.code==='55000');
    const nextImage=await bank.resources.initiateUpload({assetId:studentFigure.assetId,title:'Intentional next figure revision',filename:'v01-r2.png',mime:'image/png',size:png.length,checksum:hash,actorId:authorId,idempotencyKey:'intentional-figure-revision-2'});
    const [nextUpload]=await f.sql`SELECT quarantine_key FROM curriculum_asset_uploads WHERE id=${nextImage.upload_id}`;await f.store.putQuarantine(nextUpload.quarantine_key,png,'image/png');const nextAsset=await bank.resources.confirmUpload({uploadId:nextImage.upload_id,actorId:authorId});assert.equal(nextAsset.revision,2);
    const nextDraft=structuredClone(current61.document);nextDraft.prompt+=' This is a later draft.';nextDraft.assets[0].revision=2;nextDraft.metadata.bank.assetIdentity[`${studentFigure.assetId}:2`]='V01';
    await bank.save({questionId:q61.question_id,document:nextDraft,base:current61,actorId:authorId,idempotencyKey:'later-draft-preserves-paper'});
    const frozen=await Snapshot.getAssessmentSnapshots({schoolId:1,assessmentId});assert.equal(frozen[0].question_snapshot.assets[0].revision,1);assert.equal(frozen[0].question_snapshot.question_text,current61.document.prompt);
    const mcq=toRuntimeQuestion(await bank.resources.loadQuestion(job.results[code(2)].question_id,1));
    for(const answer of ['C',['C'],2,'12'])assert.equal(Evaluation.autoGrade({snapshot:{marks:1,question_snapshot:mcq},studentAnswer:answer}).is_correct,true);
    assert.equal(Evaluation.autoGrade({snapshot:{marks:1,question_snapshot:mcq},studentAnswer:3}).is_correct,false);
    const subjective=toRuntimeQuestion(await bank.resources.loadQuestion(job.results[code(31)].question_id,1));assert.equal(Evaluation.autoGrade({snapshot:{marks:1,question_snapshot:subjective},studentAnswer:'Soil water and atmospheric CO2.'}).method,'TEACHER');
    assert.equal(Evaluation.autoGrade({snapshot:{marks:1,question_snapshot:{question_type:'numeric',correct_answer:12}},studentAnswer:'12junk'}).is_correct,false);

    const teacherQuestions=paper.snapshots.map(s=>({...s.question_snapshot,default_marks:Number(s.marks)})),media=new Map();
    for(const q of teacherQuestions)for(const a of q.assets)media.set(`${a.assetId}:${a.revision}:${a.checksum}`,(await bank.resources.downloadAsset(a.assetId,a.revision)).url);
    const studentHtml=renderQuestionPaper({questions:teacherQuestions,media}),teacherHtml=renderQuestionPaper({questions:teacherQuestions,media,teacherKey:true});
    assert.equal((studentHtml.match(/<img /g)||[]).length,2);assert.equal((teacherHtml.match(/<img /g)||[]).length,2);assert.doesNotMatch(studentHtml,/Q: positive starch test|Teacher key|X is amylase/);assert.match(teacherHtml,/X is amylase/);
    const q2=toRuntimeQuestion(await bank.resources.loadQuestion(job.results[code(2)].question_id)),q32=toRuntimeQuestion(await bank.resources.loadQuestion(job.results[code(32)].question_id));
    assert.throws(()=>assertSelection([q2,q32]),e=>e.code==='SELECTION_REVIEW_REQUIRED');assert.equal(assertSelection([q2,q32],[{groupId:q2.selection_constraints[0].group_id,reason:'Teacher reviewed the objectives independently'}]).length,1);

    // Real HTTP, real workforce JWT/session/override middleware; SQL is isolated.
    const secret='question-bank-isolated-jwt-secret-long-enough';process.env.SUPERADMIN_JWT_SECRET=secret;
    const sid=crypto.randomUUID();await f.sql`INSERT INTO internal_user_sessions(id,user_id,expires_at) VALUES(${sid},${authorId},now()+interval '1 hour')`;
    const {requireCurriculumPermission}=await import('../../services/curriculum/platformAuthorAuth.js');
    const app=express();app.use(express.json({limit:'4mb'}));app.use('/question-bank',createQuestionBankAuthoringRouter({sql:f.sql,requirePermission:requireCurriculumPermission,objectStoreFactory:()=>f.store,enabled:()=>true}));
    server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.once('error',reject);});
    const base=`http://127.0.0.1:${server.address().port}`,token=jwt.sign({sub:authorId,sid,tv:0},secret,{issuer:PLATFORM_JWT_ISSUER,audience:PLATFORM_JWT_AUDIENCE,expiresIn:300});
    assert.equal((await fetch(base+'/question-bank/questions')).status,401);
    const headers={authorization:`Bearer ${token}`};assert.equal((await fetch(base+'/question-bank/questions',{headers})).status,200);
    await f.sql`INSERT INTO internal_user_permission_overrides(user_id,permission,effect) VALUES(${authorId},${P.questionRead},'DENY')`;
    assert.equal((await fetch(base+'/question-bank/questions',{headers})).status,403);
    await f.sql`DELETE FROM internal_user_permission_overrides WHERE user_id=${authorId}`;
    await f.sql`UPDATE internal_users SET token_version=1 WHERE id=${authorId}`;assert.equal((await fetch(base+'/question-bank/questions',{headers})).status,401);
    const revoked=await service.preview({bytes:await zip(),mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'revoked-worker-preview'});
    await service.transition({jobId:revoked.id,actorId:authorId,action:'commit',acceptUpdates:true,idempotencyKey:'revoked-worker-commit'});
    await f.sql`INSERT INTO internal_user_permission_overrides(user_id,permission,effect) VALUES(${authorId},${P.questionImport},'DENY')`;
    const deniedWorker=await service.runOne();assert.equal(deniedWorker.status,'FAILED');assert.equal(deniedWorker.code,'IMPORT_ACTOR_REVOKED');
    delete process.env.SUPERADMIN_JWT_SECRET;
  }finally{if(server)await new Promise(resolve=>server.close(resolve));await f.close();}
});
