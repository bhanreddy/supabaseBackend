import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {createFixture,createSql,document,authorId,secondAuthorId,yearId,token} from './support/authoringFixture.js';
import {createCurriculumAuthoringService} from '../services/curriculum/curriculumAuthoringService.js';
import {createAssignmentControlService} from '../services/curriculum/assignmentControlService.js';
import {createCurriculumOutboxWorker} from '../services/curriculum/outboxWorker.js';
async function publish(service,versionId,chapterId){
  const current=await service.getChapterDocument({chapterId});await service.submitChapterRevision({chapterId,revision:current.revision,actorId:authorId});
  await service.approveChapterRevision({chapterId,revision:current.revision,actorId:secondAuthorId});await service.submitForReview(versionId,authorId);
  await service.addReview(versionId,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});await service.approveVersion(versionId,secondAuthorId);
  return service.publishVersion(versionId,{publishedBy:secondAuthorId});
}
async function fixture(){
  const db=await createFixture(),sql=createSql(db),authoring=createCurriculumAuthoringService(sql),control=createAssignmentControlService(sql);
  const product=await authoring.createProduct({code:'CONTROL',name:'Mathematics',boardOrFramework:'NEX',actorId:authorId});
  const version=await authoring.createVersion({productId:product.id,major:1,minor:0,patch:0,actorId:authorId});
  const offering=await authoring.createOffering(version.id,{standardGradeLevel:'GRADE_4',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorId});
  const unit=await authoring.createUnit(offering.id,{code:'U1',title:'Numbers',actorId:authorId});
  const chapter=await authoring.createChapter(unit.id,{code:'C1',title:'Numbers',estimatedPeriods:4,actorId:authorId});
  await authoring.saveChapterDocument({chapterId:chapter.id,curriculumVersionId:version.id,document,base:{revision:0,edit_version:0,checksum:null},actorId:authorId,idempotencyKey:'control-save-request-1'});
  await publish(authoring,version.id,chapter.id);return {db,sql,authoring,control,product,version,chapter};
}
test('assignment replay, intentional upgrade, compatible overrides and two-school pin isolation',async()=>{
  const f=await fixture();try{
    const secondYear=crypto.randomUUID();await f.db.query('INSERT INTO academic_years(id,start_date,end_date,school_id) VALUES($1,$2,$3,2)',[secondYear,'2020-01-01','2035-12-31']);
    const request={schoolId:1,academicYearId:yearId,productId:f.product.id,targetVersionId:f.version.id,operation:'ASSIGN',expectedRevision:0,reason:'Initial deployment',actorId:authorId,idempotencyKey:'assignment-request-school-1'};
    const first=await f.control.change(request);assert.deepEqual(await f.control.change(request),first);
    await f.control.change({...request,schoolId:2,academicYearId:secondYear,idempotencyKey:'assignment-request-school-2'});
    await assert.rejects(()=>f.control.change({...request,schoolId:2,idempotencyKey:'assignment-wrong-year-1'}),e=>e.code==='ACADEMIC_YEAR_NOT_FOUND');
    const overrideId=crypto.randomUUID();await f.db.query('INSERT INTO school_curriculum_overrides(id,school_id,academic_year_id,base_curriculum_version_id,entity_type,entity_id,override_payload,base_snapshot,status) VALUES($1,1,$2,$3,$4,$5,$6,$7,$8)',[overrideId,yearId,f.version.id,'CHAPTER',f.chapter.id,JSON.stringify({estimated_periods:6}),JSON.stringify({estimated_periods:4,difficulty_level:'FOUNDATIONAL'}),'APPROVED']);
    const next=await f.authoring.createVersion({productId:f.product.id,major:1,minor:1,patch:0,cloneFromVersionId:f.version.id,actorId:authorId});
    const newChapter=(await f.authoring.getFullTree(next.id)).offerings[0].units[0].chapters[0].id;
    const current=await f.authoring.getChapterDocument({chapterId:newChapter}),changed=structuredClone(current.document);changed.blocks['block-1'].semanticContent.title='New edition';
    await f.authoring.saveChapterDocument({chapterId:newChapter,curriculumVersionId:next.id,document:changed,base:token(current),actorId:authorId,idempotencyKey:'control-save-request-2'});await publish(f.authoring,next.id,newChapter);
    const preview=await f.control.previewUpgrade({...request,targetVersionId:next.id});assert.equal(preview.chapters.changed.length,1);assert.equal(preview.override_conflicts,0);
    await assert.rejects(()=>f.control.change({...request,operation:'UPGRADE',targetVersionId:next.id,expectedRevision:1,idempotencyKey:'upgrade-no-preview-1'}),e=>e.code==='UPGRADE_PREVIEW_STALE');
    const upgraded=await f.control.change({...request,operation:'UPGRADE',targetVersionId:next.id,expectedRevision:1,previewToken:preview.preview_token,idempotencyKey:'upgrade-with-preview-1'});assert.equal(upgraded.revision,2);
    const [override]=(await f.db.query('SELECT * FROM school_curriculum_overrides WHERE id=$1',[overrideId])).rows;assert.equal(override.entity_id,newChapter);assert.equal(override.revision,2);
    assert.equal((await f.authoring.getPublishedChapterForSchool({schoolId:1,chapterId:f.chapter.id})).curriculum_version_id,next.id);
    assert.equal((await f.authoring.getPublishedChapterForSchool({schoolId:2,chapterId:newChapter})).curriculum_version_id,f.version.id);
    await f.control.change({...request,operation:'WITHDRAW',expectedRevision:2,idempotencyKey:'withdraw-assignment-1'});
    assert.equal(await f.authoring.getPublishedChapterForSchool({schoolId:1,chapterId:newChapter}),null);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_assignment_history')).rows[0].n,4);
  }finally{await f.db.close();}
});
test('outbox projection and receipt commit once; poison events retry, surface and replay',async()=>{
  const f=await fixture();try{
    const worker=createCurriculumOutboxWorker(f.sql),event=(await f.db.query('SELECT event_id FROM curriculum_platform_outbox')).rows[0].event_id;
    assert.deepEqual(await worker.drain(),{processed:1,failed:0});assert.equal((await worker.consume(event)).duplicate,true);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_event_receipts')).rows[0].n,1);
    const poison=crypto.randomUUID();await f.db.query('INSERT INTO curriculum_platform_outbox(event_id,event_name,event_data) VALUES($1,$2,$3)',[poison,'curriculum.chapter.published','{}']);
    for(let attempt=0;attempt<8;attempt++){await f.db.query('UPDATE curriculum_platform_outbox SET next_retry_at=now() WHERE event_id=$1',[poison]);assert.equal((await worker.drain()).failed,1);}
    assert.equal((await worker.health()).worker_failures,1);assert.equal((await worker.health()).outbox_pending,0);
    await worker.replay({eventId:poison,actorId:authorId,reason:'Retry after repair'});assert.equal((await worker.health()).outbox_pending,1);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM curriculum_delivery_index')).rows[0].n,1);
  }finally{await f.db.close();}
});
