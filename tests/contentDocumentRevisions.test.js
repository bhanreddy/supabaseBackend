import test from 'node:test';
import assert from 'node:assert/strict';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';
import { createChapterPresenceService } from '../services/curriculum/chapterPresenceService.js';
import { migrationSql, PGlite, createFixture, createSql, document, authorId, secondAuthorId, legacySchoolUserId, yearId, token } from './support/authoringFixture.js';

test('existing legacy streams retain revision isolation and retry safety', async () => {
  const db = await createFixture();

  const legacyPublication = await db.query(`SELECT published_by, published_by_internal_user_id FROM curriculum_publications WHERE published_by = $1`, [legacySchoolUserId]);
  assert.equal(legacyPublication.rows[0].published_by, legacySchoolUserId);
  assert.equal(legacyPublication.rows[0].published_by_internal_user_id, null);
  await assert.rejects(() => db.query(`INSERT INTO curriculum_publications (curriculum_version_id, published_by, checksum) VALUES (gen_random_uuid(), NULL, repeat('0', 64))`),
    (err) => err.code === '23514');

  const noSchool = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'content_documents' AND column_name = 'school_id'`);
  assert.equal(noSchool.rows.length, 0);

  const sql = createSql(db);
  const authoring = createCurriculumAuthoringService(sql);
  await assert.rejects(() => authoring.createProduct({ code: 'UNAUTH-G4', name: 'Unauthorized', boardOrFramework: 'CBSE' }),
    (err) => err.code === 'PLATFORM_AUTHOR_REQUIRED');
  const product = await authoring.createProduct({
    code: `G4-MATH-${Date.now()}`,
    name: 'Grade 4 Mathematics',
    boardOrFramework: 'CBSE',
    actorId: authorId,
  });
  const version = await authoring.createVersion({ productId: product.id, major: 1, minor: 0, patch: 0, actorId: authorId });
  // Represents an existing version backfilled with the legacy policy.
  await db.query("UPDATE curriculum_versions SET release_policy='LEGACY_STREAM' WHERE id=$1", [version.id]);
  const offering = await authoring.createOffering(version.id, {
    standardGradeLevel: 'GRADE_4',
    canonicalSubjectCode: 'MATH',
    canonicalSubjectName: 'Mathematics',
    actorId: authorId,
  });
  const unit = await authoring.createUnit(offering.id, { code: 'U1', title: 'Numbers', actorId: authorId });
  const chapter = await authoring.createChapter(unit.id, { code: 'C1', title: 'Chapter 1', actorId: authorId });
  assert.equal((await authoring.listProducts()).items[0].id,product.id);
  assert.equal((await authoring.listVersions(product.id)).items[0].id,version.id);
  assert.equal((await authoring.getFullTree(version.id)).offerings[0].units[0].chapters[0].id,chapter.id);
  await assert.rejects(()=>authoring.listProducts({ offset:'invalid' }),error=>error.code==='INVALID_PAGE');
  await authoring.submitForReview(version.id, authorId, 'phase1-review');
  await assert.rejects(() => authoring.createUnit(offering.id, { code: 'U2', title: 'Late unit', actorId: authorId }),
    (err) => err.code === 'CURRICULUM_VERSION_IMMUTABLE');
  await assert.rejects(() => authoring.approveVersion(version.id, authorId),
    (err) => err.code === 'CURRICULUM_REVIEW_REQUIRED');
  const review = await authoring.addReview(version.id, {
    reviewType: 'ACADEMIC', summary: 'Grade 4 chapter reviewed', status: 'APPROVED',
    reviewerId: authorId, requestId: 'phase1-review',
  });
  assert.equal(review.reviewer_id, null);
  assert.equal(review.reviewer_internal_user_id, authorId);
  const comment = await authoring.addComment(version.id, {
    reviewId: review.id, entityType: 'CHAPTER', entityId: chapter.id,
    severity: 'BLOCKER', comment: 'Check place value wording', createdBy: authorId,
  });
  await assert.rejects(() => authoring.approveVersion(version.id, authorId),
    (err) => err.code === 'CURRICULUM_REVIEW_BLOCKED');
  const resolved = await authoring.resolveComment(comment.id, {
    resolvedBy: authorId, resolutionNotes: 'Checked and corrected',
  });
  assert.equal(resolved.resolved_by_internal_user_id, authorId);
  await authoring.approveVersion(version.id, authorId, 'phase1-approval');
  const release = await authoring.publishVersion(version.id, {
    publishedBy: authorId, releaseNotes: 'Grade 4 Math Chapter 1 pilot', requestId: 'phase1-version-publish',
  });
  assert.equal(release.version.status, 'PUBLISHED');
  assert.equal(release.publication.published_by, null);
  assert.equal(release.publication.published_by_internal_user_id, authorId);
  assert.equal(release.version.published_by_internal_user_id, authorId);

  const firstSave = {
    chapterId: chapter.id,
    curriculumVersionId: version.id,
    document,
    actorId: authorId,
    idempotencyKey: 'save-first-request-0001',
  };
  let draft = await authoring.saveChapterDocument(firstSave);
  await assert.rejects(()=>db.query("UPDATE content_documents SET document=jsonb_set(document,'{config,title}','\"Unsafe old writer\"'::jsonb) WHERE id=$1",[draft.id]),error=>error.message.includes('CONTENT_EDIT_PRECONDITION_REQUIRED'));
  assert.equal(draft.revision, 1);
  assert.equal(draft.status, 'draft');
  const staleBase = token(draft);
  const changed = structuredClone(document);
  changed.blocks['block-1'].semanticContent.title = 'Concurrent author change';
  const otherSave = await authoring.saveChapterDocument({
    ...firstSave, actorId: secondAuthorId, document: changed, base: staleBase,
    idempotencyKey: 'save-second-author-0001',
  });
  assert.equal(otherSave.edit_version, 2);
  await assert.rejects(() => authoring.saveChapterDocument({ ...firstSave, base: staleBase, idempotencyKey: 'stale-first-author-0001' }),
    err => err.code === 'CONTENT_CONFLICT' && err.current.edit_version === 2);
  await assert.rejects(() => authoring.saveChapterDocument({ ...firstSave, idempotencyKey: undefined }),
    err => err.code === 'CONTENT_PRECONDITION_REQUIRED');
  const replay = await authoring.saveChapterDocument(firstSave);
  assert.equal(replay.edit_version, 1);
  await assert.rejects(() => authoring.saveChapterDocument({ ...firstSave, document: changed }),
    err => err.code === 'IDEMPOTENCY_KEY_REUSED');
  draft = await authoring.saveChapterDocument({ ...firstSave, base: token(otherSave), idempotencyKey: 'resolved-first-author-0001' });
  assert.equal(draft.edit_version, 3);
  const checkpoints = await db.query('SELECT edit_version FROM content_document_edits WHERE content_document_id=$1 ORDER BY edit_version', [draft.id]);
  assert.deepEqual(checkpoints.rows.map(r=>r.edit_version), [1,2,3]);
  await authoring.submitChapterRevision({ chapterId: chapter.id, revision: 1, actorId: authorId });
  await authoring.approveChapterRevision({ chapterId: chapter.id, revision: 1, actorId: authorId });
  const published = await authoring.publishChapterRevision({
    chapterId: chapter.id,
    revision: 1,
    curriculumVersionId: version.id,
    actorId: authorId,
  });
  assert.equal(published.revision, 1);
  const replayPublication = await authoring.publishChapterRevision({ chapterId: chapter.id, revision: 1, curriculumVersionId: version.id, actorId: authorId });
  assert.equal(replayPublication.publication_id, published.publication_id);

  await db.query(
    `INSERT INTO school_curriculum_assignments (school_id, academic_year_id, curriculum_product_id, curriculum_version_id, status)
     VALUES (1, $1, $2, $3, 'ACTIVE')`,
    [yearId, product.id, version.id],
  );

  const firstRead = await authoring.getPublishedChapterForSchool({ schoolId: 1, chapterId: chapter.id });
  assert.equal(firstRead.revision, 1);
  assert.equal(firstRead.checksum, published.checksum);
  assert.equal(firstRead.document.blocks['block-1'].semanticContent.title, 'Place value');
  assert.equal(await authoring.getChapterDocument({ chapterId: chapter.id, revision: 999 }), null);
  await assert.rejects(() => authoring.getChapterDocument({ chapterId: chapter.id, revision: 'invalid' }),
    (err) => err.code === 'INVALID_REVISION');
  assert.equal(await authoring.getPublishedChapterForSchool({ schoolId: 2, chapterId: chapter.id }), null);

  const second = structuredClone(document);
  second.blocks['block-1'].semanticContent.title = 'Place value draft 2';
  const draft2 = await authoring.saveChapterDocument({
    chapterId: chapter.id,
    curriculumVersionId: version.id,
    document: second,
    actorId: authorId,
    base: token(draft),
  });
  assert.equal(draft2.revision, 2);
  const stillFirst = await authoring.getPublishedChapterForSchool({ schoolId: 1, chapterId: chapter.id });
  assert.equal(stillFirst.revision, 1);
  assert.equal(stillFirst.document.blocks['block-1'].semanticContent.title, 'Place value');

  await authoring.submitChapterRevision({ chapterId: chapter.id, revision: 2, actorId: authorId });
  await authoring.approveChapterRevision({ chapterId: chapter.id, revision: 2, actorId: authorId });
  const published2 = await authoring.publishChapterRevision({
    chapterId: chapter.id,
    revision: 2,
    curriculumVersionId: version.id,
    actorId: authorId,
    requestId: 'phase1-chapter-revision-2',
  });
  const secondRead = await authoring.getPublishedChapterForSchool({ schoolId: 1, chapterId: chapter.id });
  assert.equal(secondRead.revision, 2);
  assert.equal(secondRead.checksum, published2.checksum);
  const frozen = await db.query(`SELECT document->>'version' AS version, document->'blocks'->'block-1'->'semanticContent'->>'title' AS title FROM content_documents WHERE master_chapter_id = $1 AND revision = 1`, [chapter.id]);
  assert.equal(frozen.rows[0].title, 'Place value');

  const audit = await db.query(`SELECT actor_id, actor_internal_user_id, action, request_id FROM curriculum_audit_logs WHERE action = 'CONTENT_DOCUMENT_PUBLISHED' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(audit.rows[0].actor_id, null);
  assert.equal(audit.rows[0].actor_internal_user_id, authorId);
  assert.equal(audit.rows[0].request_id, 'phase1-chapter-revision-2');
  const outbox = await db.query(`SELECT event_name, event_data FROM curriculum_platform_outbox ORDER BY id DESC LIMIT 1`);
  assert.equal(outbox.rows[0].event_name, 'curriculum.chapter.published');
  assert.equal(outbox.rows[0].event_data.revision, 2);
  assert.equal('document' in outbox.rows[0].event_data, false);

  await assert.rejects(
    () => db.query(`UPDATE content_documents SET document = '{}'::jsonb WHERE master_chapter_id = $1 AND revision = 1`, [chapter.id]),
    (err) => String(err.message).includes('CONTENT_DOCUMENT_IMMUTABLE'),
  );
  await assert.rejects(
    () => db.query(`DELETE FROM content_document_publications WHERE master_chapter_id = $1`, [chapter.id]),
    (err) => String(err.message).includes('CONTENT_PUBLICATION_IMMUTABLE'),
  );
  await assert.rejects(
    () => db.query(`UPDATE content_document_publications SET published_at = now() + interval '1 day' WHERE master_chapter_id = $1`, [chapter.id]),
    (err) => String(err.message).includes('CONTENT_PUBLICATION_IMMUTABLE'),
  );
  await db.query(`UPDATE curriculum_versions SET status = 'WITHDRAWN' WHERE id = $1`, [version.id]);
  assert.equal(await authoring.getPublishedChapterForSchool({ schoolId: 1, chapterId: chapter.id }), null);
  await db.close();
});

test('pinned releases freeze exact content, retry once and keep a school on v1.0 until explicit upgrade', async () => {
  const db=await createFixture();
  const authoring=createCurriculumAuthoringService(createSql(db));
  const product=await authoring.createProduct({ code:'PINS',name:'Pinned Mathematics',boardOrFramework:'CBSE',actorId:authorId });
  const version=await authoring.createVersion({ productId:product.id,major:1,minor:0,patch:0,actorId:authorId });
  assert.equal(version.release_policy,'PINNED');
  const offering=await authoring.createOffering(version.id,{ standardGradeLevel:'GRADE_4',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorId });
  const unit=await authoring.createUnit(offering.id,{ code:'U1',title:'Numbers',actorId:authorId });
  const chapter=await authoring.createChapter(unit.id,{ code:'C1',title:'Place value',actorId:authorId });
  const presence=createChapterPresenceService(createSql(db));
  await presence.heartbeat(chapter.id,authorId);
  const shared=await presence.heartbeat(chapter.id,secondAuthorId);
  assert.equal(shared.editors.length,2);
  assert.equal(shared.editors.filter(editor=>editor.self).length,1);
  await db.query("UPDATE chapter_edit_leases SET last_seen_at=now()-interval '91 seconds',expires_at=now()-interval '1 second' WHERE actor_internal_user_id=$1",[authorId]);
  assert.equal((await presence.list(chapter.id,secondAuthorId)).editors.length,1);
  await presence.release(chapter.id,secondAuthorId);
  assert.equal((await presence.list(chapter.id,secondAuthorId)).editors.length,0);
  const draft=await authoring.saveChapterDocument({ chapterId:chapter.id,curriculumVersionId:version.id,document,actorId:authorId });
  await authoring.submitChapterRevision({ chapterId:chapter.id,revision:1,actorId:authorId });
  await authoring.approveChapterRevision({ chapterId:chapter.id,revision:1,actorId:secondAuthorId });
  const reviewVersion=async (versionId) => {
    await authoring.submitForReview(versionId,authorId);
    await authoring.addReview(versionId,{ reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId });
    await authoring.approveVersion(versionId,secondAuthorId);
  };
  await reviewVersion(version.id);
  // Publication failure after freezing documents/pins must roll everything back.
  await db.exec('ALTER TABLE curriculum_platform_outbox RENAME TO curriculum_platform_outbox_hidden');
  await assert.rejects(()=>authoring.publishVersion(version.id,{ publishedBy:authorId }));
  assert.equal((await db.query('SELECT status FROM content_documents WHERE id=$1',[draft.id])).rows[0].status,'approved');
  assert.equal((await db.query('SELECT count(*)::int AS count FROM curriculum_release_chapters')).rows[0].count,0);
  await db.exec('ALTER TABLE curriculum_platform_outbox_hidden RENAME TO curriculum_platform_outbox');
  const release=await authoring.publishVersion(version.id,{ publishedBy:authorId });
  assert.equal(release.manifest.chapters[0].checksum,draft.checksum);
  const replay=await authoring.publishVersion(version.id,{ publishedBy:authorId });
  assert.equal(replay.publication.id,release.publication.id);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM curriculum_platform_outbox')).rows[0].count,1);
  await db.query("INSERT INTO school_curriculum_assignments(school_id,academic_year_id,curriculum_product_id,curriculum_version_id,status) VALUES(1,$1,$2,$3,'ACTIVE')",[yearId,product.id,version.id]);
  await assert.rejects(()=>authoring.saveChapterDocument({ chapterId:chapter.id,curriculumVersionId:version.id,document,base:token(draft),actorId:authorId }),error=>error.code==='CURRICULUM_VERSION_IMMUTABLE');
  await assert.rejects(()=>db.query('UPDATE curriculum_release_chapters SET revision=2 WHERE curriculum_version_id=$1',[version.id]),error=>error.message.includes('CURRICULUM_RELEASE_IMMUTABLE'));
  await assert.rejects(()=>db.query("UPDATE curriculum_master_chapters SET title='Changed after publication' WHERE id=$1",[chapter.id]),error=>error.message.includes('CURRICULUM_RELEASE_IMMUTABLE'));
  await assert.rejects(()=>db.query("UPDATE curriculum_versions SET release_policy='LEGACY_STREAM' WHERE id=$1",[version.id]),error=>error.message.includes('CURRICULUM_RELEASE_IMMUTABLE'));
  await assert.rejects(()=>db.query('UPDATE content_document_publications SET is_current=false,superseded_at=now() WHERE curriculum_version_id=$1',[version.id]),error=>error.message.includes('CURRICULUM_RELEASE_IMMUTABLE'));
  const next=await authoring.createVersion({ productId:product.id,major:1,minor:1,patch:0,basedOnVersionId:version.id,actorId:authorId });
  const nextChapter=(await db.query('SELECT ch.* FROM curriculum_master_chapters ch JOIN curriculum_master_units u ON u.id=ch.unit_id JOIN curriculum_offerings o ON o.id=u.offering_id WHERE o.curriculum_version_id=$1',[next.id])).rows[0];
  assert.notEqual(nextChapter.id,chapter.id);
  assert.equal(nextChapter.stable_chapter_id,release.manifest.chapters[0].stable_chapter_id);
  const copied=await authoring.getChapterDocument({ chapterId:nextChapter.id });
  assert.equal(copied.status,'draft');
  assert.equal(copied.document.blocks['block-1'].semanticContent.title,'Place value');
  const changed=structuredClone(copied.document);
  changed.blocks['block-1'].semanticContent.title='New release wording';
  await authoring.saveChapterDocument({ chapterId:nextChapter.id,curriculumVersionId:next.id,document:changed,base:token(copied),actorId:authorId });
  assert.equal((await authoring.getPublishedChapterForSchool({ schoolId:1,chapterId:chapter.id })).document.blocks['block-1'].semanticContent.title,'Place value');
  await authoring.submitChapterRevision({ chapterId:nextChapter.id,revision:1,actorId:authorId });
  await authoring.approveChapterRevision({ chapterId:nextChapter.id,revision:1,actorId:secondAuthorId });
  await reviewVersion(next.id);
  await authoring.publishVersion(next.id,{ publishedBy:authorId });
  const stillOld=await authoring.getPublishedChapterForSchool({ schoolId:1,chapterId:chapter.id });
  assert.equal(stillOld.curriculum_version_id,version.id);
  assert.equal(stillOld.document.blocks['block-1'].semanticContent.title,'Place value');
  assert.equal(await authoring.getPublishedChapterForSchool({ schoolId:2,chapterId:chapter.id }),null);
  await db.query('UPDATE school_curriculum_assignments SET curriculum_version_id=$1 WHERE school_id=1',[next.id]);
  const upgraded=await authoring.getPublishedChapterForSchool({ schoolId:1,chapterId:chapter.id });
  assert.equal(upgraded.curriculum_version_id,next.id);
  assert.equal(upgraded.document.blocks['block-1'].semanticContent.title,'New release wording');
  await db.close();
});

test('a pinned release refuses mutable illustration references and leaves publication untouched',async()=>{
  const db=await createFixture();
  const service=createCurriculumAuthoringService(createSql(db));
  const product=await service.createProduct({code:'ASSET-GATE',name:'Asset gate',boardOrFramework:'CBSE',actorId:authorId});
  const version=await service.createVersion({productId:product.id,actorId:authorId});
  const offering=await service.createOffering(version.id,{standardGradeLevel:'GRADE_4',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorId});
  const unit=await service.createUnit(offering.id,{code:'U1',title:'Numbers',actorId:authorId});
  const chapter=await service.createChapter(unit.id,{code:'C1',title:'Illustrated chapter',actorId:authorId});
  const input=structuredClone(document);input.blocks['block-1'].semanticContent.illustrationAssetId='mutable-asset-id';
  await service.saveChapterDocument({chapterId:chapter.id,curriculumVersionId:version.id,document:input,actorId:authorId});
  await service.submitChapterRevision({chapterId:chapter.id,revision:1,actorId:authorId});
  await service.approveChapterRevision({chapterId:chapter.id,revision:1,actorId:secondAuthorId});
  await service.submitForReview(version.id,authorId);
  await service.addReview(version.id,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});
  await service.approveVersion(version.id,secondAuthorId);
  await assert.rejects(()=>service.publishVersion(version.id,{publishedBy:authorId}),error=>error.code==='CURRICULUM_RELEASE_PREFLIGHT_FAILED' && error.details[0].asset_id==='mutable-asset-id');
  assert.equal((await db.query('SELECT count(*)::int AS count FROM curriculum_release_manifests')).rows[0].count,0);
  assert.equal((await service.getChapterDocument({chapterId:chapter.id})).status,'approved');
  await db.close();
});

test('a failed publish does not move the pointer', async () => {
  const db = await createFixture();
  const sql = createSql(db);
  const authoring = createCurriculumAuthoringService(sql);
  const product = await authoring.createProduct({ code: 'ROLL', name: 'Rollback', boardOrFramework: 'CBSE', actorId: authorId });
  const version = await authoring.createVersion({ productId: product.id, major: 1, minor: 0, patch: 0, actorId: authorId });
  const offering = await authoring.createOffering(version.id, { standardGradeLevel: 'GRADE_4', canonicalSubjectCode: 'MATH', canonicalSubjectName: 'Mathematics', actorId: authorId });
  const unit = await authoring.createUnit(offering.id, { code: 'U1', title: 'Numbers', actorId: authorId });
  const chapter = await authoring.createChapter(unit.id, { code: 'C1', title: 'Chapter 1', actorId: authorId });
  await authoring.saveChapterDocument({ chapterId: chapter.id, curriculumVersionId: version.id, document, actorId: authorId });
  await authoring.submitChapterRevision({ chapterId: chapter.id, revision: 1, actorId: authorId });
  await authoring.approveChapterRevision({ chapterId: chapter.id, revision: 1, actorId: authorId });
  await db.query("UPDATE curriculum_versions SET release_policy='LEGACY_STREAM',status='PUBLISHED' WHERE id=$1", [version.id]);
  await db.exec('ALTER TABLE curriculum_platform_outbox RENAME TO curriculum_platform_outbox_hidden');
  await assert.rejects(() => authoring.publishChapterRevision({
    chapterId: chapter.id, revision: 1, curriculumVersionId: version.id, actorId: authorId,
  }));
  const rows = await db.query(`SELECT status FROM content_documents WHERE master_chapter_id = $1`, [chapter.id]);
  assert.equal(rows.rows[0].status, 'approved');
  const pointers = await db.query(`SELECT count(*)::int AS count FROM content_document_publications`);
  assert.equal(pointers.rows[0].count, 0);
  await db.close();
});
