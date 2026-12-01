import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createFixture,createSql,document,authorId,secondAuthorId,yearId,token } from './support/authoringFixture.js';
import {createAssignmentControlService} from '../services/curriculum/assignmentControlService.js';
import {createAssignedArtifactService} from '../services/curriculum/assignedArtifactService.js';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';
import { createBookAuthoringService } from '../services/curriculum/bookAuthoringService.js';

async function fixture(){
  const db=await createFixture(),sql=createSql(db),authoring=createCurriculumAuthoringService(sql),books=createBookAuthoringService(sql);
  const product=await authoring.createProduct({code:'BOOKS',name:'Books',boardOrFramework:'NEX',actorId:authorId});
  const version=await authoring.createVersion({productId:product.id,major:1,minor:0,patch:0,actorId:authorId});
  const offering=await authoring.createOffering(version.id,{standardGradeLevel:'GRADE_4',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorId});
  const unit=await authoring.createUnit(offering.id,{code:'U1',title:'Numbers',actorId:authorId});
  const chapter=await authoring.createChapter(unit.id,{code:'C1',title:'Place value',actorId:authorId});
  const bookId=crypto.randomUUID();
  const bookDocument={bookSchemaVersion:1,title:'Grade 4 Mathematics',language:'en',bookType:'TEXTBOOK',edition:'2026',chapterIds:[chapter.id],settings:{dimensions:{widthPt:595.28,heightPt:841.89},margins:{topPt:36,bottomPt:36,insidePt:42,outsidePt:36},bleed:{topPt:9,bottomPt:9,leftPt:9,rightPt:9}}};
  const book=await books.create({id:bookId,curriculumVersionId:version.id,offeringId:offering.id,document:bookDocument,actorId:authorId,idempotencyKey:'create-book-request-1'});
  const layout={layoutSchemaVersion:1,bookId,chapterId:chapter.id,pages:[{id:'page-1',pageIndex:0,displayNumber:'1',elementIds:['element-1'],settings:{presetId:'balanced'}}],elements:{'element-1':{id:'element-1',pageId:'page-1',semanticBlockId:'block-1',transform:{x:42,y:36,width:400,height:100,rotation:0,zIndex:1},style:{fontFamily:'Noto Sans'},settings:{mask:'arch'}}},blockPresentation:{'block-1':{layoutVariant:'guided-steps'}}};
  return {db,sql,authoring,books,version,chapter,book,bookDocument,layout};
}
test('atomic content/layout snapshots preserve identity, reject stale saves and replay once',async()=>{
  const f=await fixture();try{
    const input={bookId:f.book.id,chapterId:f.chapter.id,document,layout:f.layout,contentBase:{revision:0,edit_version:0,checksum:null},layoutBase:{revision:0,checksum:null},actorId:authorId,idempotencyKey:'chapter-snapshot-request-1'};
    const saved=await f.books.saveSnapshot(input),replay=await f.books.saveSnapshot(input);
    assert.deepEqual(replay,saved);
    const loaded=await f.books.loadSnapshot(f.book.id,f.chapter.id);assert.deepEqual(loaded.layout.document,f.layout);
    const modified=structuredClone(document);modified.blocks['block-1'].semanticContent.title='New text';
    const badLayout=structuredClone(f.layout);badLayout.elements['element-1'].semanticBlockId='missing';
    await assert.rejects(()=>f.books.saveSnapshot({...input,document:modified,layout:badLayout,contentBase:token(saved.content),layoutBase:saved.layout,idempotencyKey:'invalid-layout-request-1'}),e=>e.code==='INVALID_LAYOUT_REFERENCE');
    assert.equal((await f.authoring.getChapterDocument({chapterId:f.chapter.id})).checksum,saved.content.checksum);
    const moved=structuredClone(f.layout);moved.elements['element-1'].transform.x=60;
    const second=await f.books.saveSnapshot({...input,layout:moved,contentBase:token(saved.content),layoutBase:saved.layout,actorId:secondAuthorId,idempotencyKey:'second-layout-request-1'});
    assert.equal(second.layout.revision,2);assert.equal(second.content.edit_version,1);
    await assert.rejects(()=>f.books.saveSnapshot({...input,contentBase:token(saved.content),layoutBase:saved.layout,idempotencyKey:'stale-layout-request-1'}),e=>e.code==='LAYOUT_CONFLICT');
    await assert.rejects(()=>f.db.query('UPDATE curriculum_layout_revisions SET checksum=$1 WHERE id=$2',['0'.repeat(64),saved.layout.id]),e=>e.code==='55000');
    const counts=await f.db.query('SELECT (SELECT count(*) FROM content_document_edits)::int AS content,(SELECT count(*) FROM curriculum_layout_revisions)::int AS layouts');assert.equal(counts.rows[0].content,1);assert.equal(counts.rows[0].layouts,2);
    const restored=await f.books.restoreSnapshot({bookId:f.book.id,chapterId:f.chapter.id,revision:1,contentBase:token(second.content),layoutBase:second.layout,actorId:authorId,idempotencyKey:'restore-layout-request-1'});
    assert.equal(restored.layout.revision,3);assert.deepEqual((await f.books.loadSnapshot(f.book.id,f.chapter.id)).layout.document,f.layout);
  }finally{await f.db.close();}
});
test('book publication freezes its exact metadata, content and layout together',async()=>{
  const f=await fixture();try{
    const saved=await f.books.saveSnapshot({bookId:f.book.id,chapterId:f.chapter.id,document,layout:f.layout,contentBase:{revision:0,edit_version:0,checksum:null},layoutBase:{revision:0,checksum:null},actorId:authorId,idempotencyKey:'publish-snapshot-request-1'});
    await f.authoring.submitChapterRevision({chapterId:f.chapter.id,revision:saved.content.revision,actorId:authorId});
    await f.authoring.approveChapterRevision({chapterId:f.chapter.id,revision:saved.content.revision,actorId:secondAuthorId});
    await f.authoring.submitForReview(f.version.id,authorId);
    await f.authoring.addReview(f.version.id,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});
    await f.authoring.approveVersion(f.version.id,secondAuthorId);
    await f.authoring.publishVersion(f.version.id,{publishedBy:secondAuthorId});
    const assignment=createAssignmentControlService(f.sql),assigned=createAssignedArtifactService(f.sql);
    await assignment.change({schoolId:1,academicYearId:yearId,productId:f.version.curriculum_product_id,targetVersionId:f.version.id,operation:'ASSIGN',expectedRevision:0,reason:'Book acceptance',actorId:authorId,idempotencyKey:'book-assignment-test-1'});
    const scope={schoolId:1,academicYearId:yearId,versionId:f.version.id,bookId:f.book.id,chapterId:f.chapter.id};
    assert.equal((await assigned.book(scope)).checksum,f.book.checksum);
    assert.deepEqual((await assigned.chapter(scope)).layout,f.layout);
    await assert.rejects(()=>assigned.chapter({...scope,schoolId:2}),e=>e.code==='ASSIGNED_ARTIFACT_NOT_FOUND');
    const fork=await f.authoring.createVersion({productId:f.version.curriculum_product_id,major:1,minor:1,patch:0,cloneFromVersionId:f.version.id,actorId:authorId});
    const [forkedBook]=(await f.db.query('SELECT * FROM curriculum_books WHERE curriculum_version_id=$1',[fork.id])).rows;
    assert.ok(forkedBook);assert.notEqual(forkedBook.id,f.book.id);
    const [originalBook]=(await f.db.query('SELECT stable_book_id FROM curriculum_books WHERE id=$1',[f.book.id])).rows;
    assert.equal(forkedBook.stable_book_id,originalBook.stable_book_id);
    const forkedSnapshot=await f.books.loadSnapshot(forkedBook.id,forkedBook.document.chapterIds[0]);
    assert.equal(forkedSnapshot.layout.content_checksum,forkedSnapshot.content.checksum);
    assert.deepEqual(forkedSnapshot.layout.document.pages,f.layout.pages);
    assert.equal(forkedSnapshot.content.status,'draft');
    const [release]=(await f.db.query('SELECT manifest FROM curriculum_release_manifests WHERE curriculum_version_id=$1',[f.version.id])).rows;
    assert.equal(release.manifest.artifactSchemaVersion,2);assert.equal(release.manifest.books[0].layouts[0].checksum,saved.layout.checksum);
    await assert.rejects(()=>f.db.query('UPDATE curriculum_books SET title=$1 WHERE id=$2',['Tampered',f.book.id]),e=>e.code==='55000');
    await assert.rejects(()=>f.db.query('DELETE FROM curriculum_book_revisions WHERE book_id=$1',[f.book.id]),e=>e.code==='55000');
  }finally{await f.db.close();}
});
