import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createPageLinksRouter } from '../routes/pageLinksRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { lookupPage } from '../services/curriculum/pageLookup.js';
import { parseLinks } from '../services/curriculum/pageLinks.js';
import { fixture, teacher, selection, mapping } from './support/pageLinksFixture.js';
import { authorId } from './support/authoringFixture.js';

test('reject duplicate IDs, bad skill graphs and unexpected data', () => {
  for (const mutate of [
    m => {m.pages[1].code=m.pages[0].code;},
    m => {m.pages[0].activities.push(m.pages[0].activities[0]);},
    m => {m.skills[0].prerequisites=['NX-M3-REGROUP'];},
    m => {m.activities[1].skillCodes=['BAD'];},
    m => {m.pages[0].school_id=1;},
    m => {m.activities[0].answerKey='forbidden';},
  ]) {
    const bad=structuredClone(mapping);
    mutate(bad);
    assert.throws(() => parseLinks(bad),{code:'INVALID_PAGE_LINKS'});
  }
  const codes=new Set();
  parseLinks(mapping,codes);
  assert.throws(() => parseLinks(mapping,codes),/Duplicate page code/);
});

test('draft validation, atomic imports, conflict checks and publication integrity',async t => {
  const {db,books,input,book,publish,sql}=await fixture();
  t.after(() => db.close());
  assert.deepEqual(await books.pageLinks({...input,dryRun:true}),{valid:true,pages:2,activities:2,skills:2});
  assert.equal((await books.load(book.id)).revision,1);
  for(const mutate of [
    m => {m.pages[0].activities[0].blockId='block-2';},
    m => {m.pages[0].lessonId=m.pages[1].lessonId;},
    m => {m.activities[0].instructions='Edited outside of the catalog';},
    m => {m.skills[0].title='Other skill';},
    m => {m.pages[0].displayNumber='99';},
  ]) {
    const bad=structuredClone(mapping);
    mutate(bad);
    await assert.rejects(books.pageLinks({...input,mapping:bad}),{code:'INVALID_PAGE_LINKS'});
  }
  const saved=await books.pageLinks(input);
  assert.equal(saved.revision,2);
  assert.deepEqual(await books.pageLinks(input),saved);
  await assert.rejects(books.pageLinks({...input,idempotencyKey:'new-stale-key'}),{code:'BOOK_CONFLICT'});
  await assert.rejects(books.pageLinks({...input,base:saved}),{code:'IDEMPOTENCY_KEY_REUSED'});
  await assert.rejects(books.save({...input,document:book.document,base:saved}),{code:'PAGE_LINKS_MISSING'});
  await sql`DELETE FROM curriculum_lesson_activities`;
  await assert.rejects(publish(),e => e.code==='INVALID_PAGE_LINKS'||e.code==='CURRICULUM_RELEASE_PREFLIGHT_FAILED');
  assert.equal((await sql`SELECT * FROM curriculum_release_books`).length,0);
});

test('isolated HTTP — signed tenant, assignment, active teacher or management, exact class and subject, pinned page and skills',async t => {
  const {db,sql,books,input,publish,assign,authoring,version,product}=await fixture();
  t.after(() => db.close());
  const app=express();
  let actor=teacher, enabled=false;
  app.use((req,res,next) => {req.user=actor;next();},curriculumTenantGuard,createPageLinksRouter(sql,()=>enabled));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const url=`http://127.0.0.1:${server.address().port}`;
  async function request(status, query=selection) {
    const response=await fetch(url+(query?'/resolve?'+new URLSearchParams(query):'/contexts'));
    const payload=await response.json();
    assert.equal(response.status,status,JSON.stringify(payload));
    if(status===200) assert.match(response.headers.get('cache-control'),/no-store/);
    return payload.data;
  }
  await request(404,null);
  enabled=true;
  actor=null; await request(401,null);
  actor={...teacher,schoolId:2}; await request(404,null);
  for (const role of ['student','parent','driver']) {
    actor={...teacher,roles:[role]}; await request(403);
  }
  actor={...teacher,person_id:crypto.randomUUID()}; await request(403);
  actor=teacher;
  await request(403,{...selection,school_id:'2'});
  await request(422,{...selection,teacher_id:teacher.person_id});
  await request(422,{...selection,code:'???'});
  await request(403,{...selection,class_section_id:crypto.randomUUID()});
  await request(403,{...selection,subject_id:crypto.randomUUID()});
  const {contexts}=await request(200,null);
  assert.equal(contexts.length,1);
  assert.equal(contexts[0].class_section_id,selection.class_section_id);
  await books.pageLinks(input);
  await request(404);
  await publish();
  await request(404);
  await assign();
  // Inject corrupt / ambiguous query results without disabling the database's release locks.
  const modifiedRead = transform => ({
    begin: fn => sql.begin(tx => fn(async (strings,...values) => {
      const rows = await tx(strings,...values);
      return transform(strings.join(' '),rows);
    }))
  });
  const duplicate = modifiedRead((query,rows) => query.includes('b.entry FROM') ? [...rows,...rows] : rows);
  await assert.rejects(lookupPage(duplicate,1,teacher,selection),{code:'AMBIGUOUS_PAGE'});
  const corrupt = modifiedRead((query,rows) => {
    if (query.includes('SELECT p.book_id AS id')) rows[0].document.settings.pageLinks.activities[0].title='tampered';
    return rows;
  });
  await assert.rejects(lookupPage(corrupt,1,teacher,selection),{code:'BOOK_CHECKSUM_INVALID'});
  const withdrawn = modifiedRead((query,rows) => query.includes('SELECT m.manifest,m.checksum') ? [] : rows);
  await assert.rejects(lookupPage(withdrawn,1,teacher,selection),{code:'ASSIGNED_ARTIFACT_NOT_FOUND'});
  const a=await request(200,{...selection,code:' nx3m42 '});
  assert.equal(a.page.displayNumber,'42');
  assert.equal(a.lesson.title,'Subtraction with regrouping');
  assert.equal(a.activities[0].title,'Exchange a ten');
  assert.equal(a.skills[1].title,'Place value');
  assert.deepEqual(a.skills[0].prerequisites,[a.skills[1].code]);
  assert.doesNotMatch(JSON.stringify(a),/document|student|answer|teacher|school_id|blockPresentation/);
  const b=await request(200,{...selection,code:'NX3M43'});
  assert.equal(b.activities[0].title,'Solve a fresh problem');
  assert.deepEqual(a.skills,b.skills);
  assert.notEqual(a.activities[0].id,b.activities[0].id);
  await request(404,{...selection,code:'NX3M44'});
  for (const role of ['principal','admin']) {
    actor={schoolId:1,roles:[role]};
    assert.deepEqual(await request(200),a);
  }
  actor=teacher;
  const fork=await authoring.createVersion({productId:product.id,major:1,minor:1,patch:0,cloneFromVersionId:version.id,actorId:authorId});
  const [clone]=await sql`SELECT * FROM curriculum_books WHERE curriculum_version_id=${fork.id}`;
  assert.deepEqual(clone.document.settings.pageLinks,mapping);
  assert.equal(clone.stable_book_id,a.book.stableId);
  assert.notEqual(clone.id,a.book.id);
  await sql`UPDATE curriculum_activities SET instructions='unreviewed edit'`;
  assert.deepEqual(await request(200),a);
  await sql`UPDATE subjects SET code='SCI'`; await request(404);
  await sql`UPDATE subjects SET code='MATH'`;
  await sql`UPDATE competency_prerequisites SET is_active=false`; await request(409);
  await sql`UPDATE competency_prerequisites SET is_active=true`;
  await sql`UPDATE competencies SET school_id=2`; await request(409);
  await sql`UPDATE competencies SET school_id=1`;
  await sql`UPDATE class_subjects SET deleted_at=now()`; await request(403);
  await sql`INSERT INTO timetable_slots SELECT c.class_section_id,c.subject_id,c.teacher_id,1,null,y.id FROM class_subjects c,academic_years y`;
  const direct=await lookupPage(sql,1,teacher,selection);
  assert.equal(direct.activities[0].interactive.minuend,52);
  assert.equal(a.activities[0].interactive,undefined);
  assert.deepEqual(direct.page,a.page);
  await sql`UPDATE school_curriculum_assignments SET effective_from=CURRENT_DATE-5,effective_until=CURRENT_DATE-2`;
  await request(404);
});
