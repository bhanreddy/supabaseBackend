import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createFluencyService } from '../services/fluency/service.js';
import { VERSION, hash, extractPassages, sessionSchema } from '../services/fluency/contracts.js';
import {expireFluencyBodies} from '../services/fluency/retention.js';

const uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function tag(db) {
  function sql(strings,...values) {
    const params=values.map(v=>v?.jsonValue!==undefined?JSON.stringify(v.jsonValue):v);
    const text=strings.reduce((out,s,i)=>out+s+(i<params.length?`$${i+1}`:''),'');
    return db.query(text,params).then(r=>r.rows);
  }
  sql.json=jsonValue=>({jsonValue});
  sql.begin=async fn=>{await db.exec('BEGIN');try{const result=await fn(sql);await db.exec('COMMIT');return result;}catch(error){await db.exec('ROLLBACK');throw error;}};
  return sql;
}
async function fixture() {
  const db=new PGlite();
  await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
    CREATE TABLE schools(id integer PRIMARY KEY);INSERT INTO schools VALUES(1),(2);
    CREATE TABLE users(id uuid PRIMARY KEY,school_id integer,person_id uuid,deleted_at timestamptz);
    CREATE TABLE students(id uuid PRIMARY KEY,school_id integer,person_id uuid,deleted_at timestamptz,status_id int DEFAULT 1);
    CREATE TABLE parents(id uuid PRIMARY KEY,school_id integer,person_id uuid,deleted_at timestamptz);
    CREATE TABLE student_parents(parent_id uuid,student_id uuid,deleted_at timestamptz,school_id int DEFAULT 1,valid_from date,valid_to date);
    CREATE TABLE classes(id uuid PRIMARY KEY,school_id integer,name text,code text,deleted_at timestamptz);
    CREATE TABLE academic_years(id uuid PRIMARY KEY,school_id integer,start_date date,end_date date,deleted_at timestamptz);
    CREATE TABLE class_sections(id uuid PRIMARY KEY,school_id integer,class_id uuid,academic_year_id uuid,deleted_at timestamptz);
    CREATE TABLE student_enrollments(student_id uuid,school_id integer,class_section_id uuid,status text,deleted_at timestamptz,academic_year_id uuid,start_date date,end_date date);
    CREATE TABLE school_feature_flags(school_id integer,role text,feature_key text,enabled boolean);
    INSERT INTO users VALUES('${uuid(1)}',1,'${uuid(11)}',NULL),('${uuid(2)}',1,'${uuid(12)}',NULL),('${uuid(3)}',2,'${uuid(13)}',NULL);
    INSERT INTO students VALUES('${uuid(4)}',1,'${uuid(14)}',NULL),('${uuid(5)}',2,'${uuid(15)}',NULL);
    INSERT INTO parents VALUES('${uuid(6)}',1,'${uuid(11)}',NULL),('${uuid(7)}',2,'${uuid(13)}',NULL);
    INSERT INTO student_parents VALUES('${uuid(6)}','${uuid(4)}',NULL,1),('${uuid(7)}','${uuid(5)}',NULL,2);
    INSERT INTO classes VALUES('${uuid(8)}',1,'Class 3','C3',NULL),('${uuid(9)}',2,'Class 3','C3',NULL);
    INSERT INTO academic_years VALUES('${uuid(20)}',1,CURRENT_DATE-180,CURRENT_DATE+180,NULL),('${uuid(21)}',2,CURRENT_DATE-180,CURRENT_DATE+180,NULL);
    INSERT INTO class_sections VALUES('${uuid(18)}',1,'${uuid(8)}','${uuid(20)}',NULL),('${uuid(19)}',2,'${uuid(9)}','${uuid(21)}',NULL);
    INSERT INTO student_enrollments VALUES('${uuid(4)}',1,'${uuid(18)}','active',NULL,'${uuid(20)}',CURRENT_DATE-30,NULL),('${uuid(5)}',2,'${uuid(19)}','active',NULL,'${uuid(21)}',CURRENT_DATE-30,NULL);
    INSERT INTO school_feature_flags VALUES(1,'student','fluency_improver',true),(2,'student','fluency_improver',true);`);
  await db.exec(fs.readFileSync(new URL('../migrations/20261115_fluency_improver.sql',import.meta.url),'utf8'));
  return db;
}
const scope={schoolId:1,ownerId:uuid(1),studentId:uuid(4)};
const session={clientSessionId:uuid(30),mode:'tap',grade:'C3',configVersion:VERSION,contentId:null,contentVersion:null,engineVersion:'parent',modelVersion:'none',capabilityProfile:'tap-1',consentId:null,
  startedAt:'2026-11-15T10:00:00.000Z',endedAt:'2026-11-15T10:01:00.000Z',metrics:{parentProgress:{value:60,unit:'%',provenance:'parent-reported',quality:'tap',version:VERSION,reason:null}}};

test('fluency migration and service enforce parent, tenant, feature, idempotency, deletion and RLS boundaries',async()=>{
  const db=await fixture();
  try {
    const sql=tag(db),service=createFluencyService(sql,{clock:()=>Date.parse('2026-11-15T10:02:00Z')});
    assert.equal((await service.access(scope)).grade,'C3');
    const configuration=await service.configuration(scope);assert.equal(configuration.version,VERSION);
    assert.equal(createHash('sha256').update(JSON.stringify(configuration)).digest('hex'),'2967854be715f81eddc9e909f632feb15c9e040dd4d787dba9679476a058b3c3');
    await assert.rejects(()=>service.access({...scope,ownerId:uuid(2)}),e=>e.code==='CHILD_ACCESS_DENIED');
    await assert.rejects(()=>service.access({...scope,schoolId:2}),e=>e.code==='CHILD_ACCESS_DENIED');
    await assert.rejects(()=>service.access({...scope,studentId:uuid(5)}),e=>e.code==='CHILD_ACCESS_DENIED');
    await db.exec('UPDATE school_feature_flags SET enabled=false WHERE school_id=1');
    await assert.rejects(()=>service.access(scope),e=>e.code==='FEATURE_DISABLED');
    await db.exec('UPDATE school_feature_flags SET enabled=true WHERE school_id=1');
    const first=await service.submit(scope,session),again=await service.submit(scope,session);
    assert.equal(first.client_session_id,again.client_session_id);
    assert.equal((await service.history(scope,null)).items.length,1);
    await assert.rejects(()=>service.submit(scope,{...session,capabilityProfile:'changed'}),e=>e.code==='IDEMPOTENCY_CONFLICT');
    await service.removeSession(scope,session.clientSessionId);
    await assert.rejects(()=>service.submit(scope,session),e=>e.code==='SESSION_DELETED');
    assert.equal((await service.history(scope,null)).items.length,0);
    await service.removeSession(scope,uuid(31));
    await assert.rejects(()=>service.submit(scope,{...session,clientSessionId:uuid(31)}),e=>e.code==='SESSION_DELETED');
    const text={id:uuid(40),text:'A private passage',syncConsent:true};
    await service.saveText(scope,text);assert.equal((await service.texts(scope)).items[0].text_content,text.text);
    await service.removeText(scope,text.id);assert.equal((await service.texts(scope)).items.length,0);
    await assert.rejects(()=>service.saveText(scope,text),e=>e.code==='TEXT_DELETED');
    const consent=await service.consent(scope);
    await service.submit(scope,{...session,clientSessionId:uuid(32),mode:'my-text',consentId:consent.id});
    await service.revokeConsent(scope);
    await assert.rejects(()=>service.submit(scope,{...session,clientSessionId:uuid(33),mode:'my-text',consentId:consent.id}),e=>e.code==='CONSENT_REQUIRED');
    await service.submit(scope,{...session,clientSessionId:uuid(34)});
    await db.query('UPDATE fluency_sessions SET expires_at=now()-interval \'1 hour\' WHERE client_session_id=$1',[uuid(34)]);
    assert.equal((await expireFluencyBodies(sql)).expired,1);
    await assert.rejects(()=>service.submit(scope,{...session,clientSessionId:uuid(34)}),e=>e.code==='SESSION_DELETED');
    await assert.rejects(()=>db.query(`INSERT INTO fluency_custom_texts(school_id,owner_id,student_id,id,text_content) VALUES(2,$1,$2,$3,'x')`,[uuid(1),uuid(5),uuid(50)]),e=>e.code==='23514');
    await db.exec('SET ROLE authenticated');
    for(const table of ['fluency_sessions','fluency_custom_texts','fluency_consents']) await assert.rejects(()=>db.query(`SELECT * FROM ${table}`),e=>e.code==='42501');
    await db.exec('RESET ROLE');
  } finally {await db.close();}
});
test('session input excludes content/audio and unsupported automatic claims',()=>{
  assert.equal(sessionSchema.safeParse(session).success,true);
  assert.equal(sessionSchema.safeParse({...session,capabilityProfile:'nexy-tap'}).success,false);
  assert.equal(sessionSchema.safeParse({...session,audio:'base64'}).success,false);
  assert.equal(sessionSchema.safeParse({...session,transcript:'private'}).success,false);
  assert.equal(sessionSchema.safeParse({...session,metrics:{accuracy:session.metrics.parentProgress}}).success,false);
  assert.equal(sessionSchema.safeParse({...session,metrics:{parentProgress:{...session.metrics.parentProgress,quality:'precise'}}}).success,false);
  assert.equal(sessionSchema.safeParse({...session,mode:'talk',consentId:uuid(20),metrics:{pronunciation:session.metrics.parentProgress}}).success,false);
});
test('published passage extraction preserves IDs and excludes invented or answer-key fields',()=>{
  const doc={sections:[{blockIds:['a','b']}],blocks:{a:{semanticContent:{title:'Read',passage:'Real authored text',answer:'private'}},b:{semanticContent:{title:'No passage',introText:'not a passage'}}}};
  const output=extractPassages(doc,{chapterId:uuid(60),version:hash(doc)});
  assert.equal(output.length,1);assert.equal(output[0].text,'Real authored text');assert.equal(output[0].answer,undefined);
  assert.equal(hash({b:1,a:2}),hash({a:2,b:1}));
});

test('bootstrap and content require current enrollment, assigned year, published revision and checksum',async()=>{
  const db=await fixture();
  try {
    await db.exec(`CREATE TABLE curriculum_versions(id uuid,status text,release_policy text);
      CREATE TABLE content_document_publications(master_chapter_id uuid,curriculum_version_id uuid,content_document_id uuid,is_current boolean);
      CREATE TABLE curriculum_release_chapters(curriculum_version_id uuid,master_chapter_id uuid,content_document_id uuid);
      CREATE TABLE curriculum_master_chapters(id uuid,unit_id uuid,title text);
      CREATE TABLE curriculum_master_units(id uuid,offering_id uuid);
      CREATE TABLE curriculum_offerings(id uuid,canonical_subject_name text,standard_grade_level text);
      CREATE TABLE school_curriculum_assignments(curriculum_version_id uuid,school_id integer,academic_year_id uuid,status text,effective_from date,effective_until date);
      INSERT INTO curriculum_versions VALUES('${uuid(60)}','PUBLISHED','LEGACY_STREAM');
      INSERT INTO content_document_publications VALUES('${uuid(61)}','${uuid(60)}','${uuid(62)}',true);
      INSERT INTO curriculum_master_chapters VALUES('${uuid(61)}','${uuid(63)}','Birds');
      INSERT INTO curriculum_master_units VALUES('${uuid(63)}','${uuid(64)}');
      INSERT INTO curriculum_offerings VALUES('${uuid(64)}','English','GRADE_3');
      INSERT INTO school_curriculum_assignments VALUES('${uuid(60)}',1,'${uuid(20)}','ACTIVE',CURRENT_DATE-1,NULL);`);
    const document={config:{grade:'C3',subject:'English',title:'Birds'},sections:[{blockIds:['read']}],blocks:{read:{semanticContent:{passage:'The red bird flies.'}}}};
    let checksum=hash(document),received;
    const service=createFluencyService(tag(db),{publishedChapter:async input=>{received=input;return {document,checksum,chapter_id:uuid(61),revision:2,curriculum_version_id:uuid(60)};}});
    assert.equal((await service.bootstrap(scope)).chapters.length,1);
    assert.equal((await service.bootstrap(scope)).consent,null);
    const consent=await service.consent(scope);
    assert.equal((await service.bootstrap(scope)).consent.id,consent.id);
    const passages=await service.passages(scope,uuid(61));
    assert.equal(passages[0].text,'The red bird flies.');assert.equal(received.academicYearId,uuid(20));
    checksum='0'.repeat(64);await assert.rejects(()=>service.passages(scope,uuid(61)),e=>e.code==='CONTENT_INTEGRITY_FAILED');
    checksum=hash(document);document.config.grade='C4';await assert.rejects(()=>service.passages(scope,uuid(61)),e=>e.code==='PASSAGE_UNAVAILABLE');
    await service.revokeConsent(scope);assert.equal((await service.bootstrap(scope)).consent,null);
    await db.exec("UPDATE curriculum_versions SET status='WITHDRAWN'");assert.equal((await service.bootstrap(scope)).chapters.length,0);
    await db.exec("UPDATE curriculum_versions SET status='PUBLISHED';UPDATE school_curriculum_assignments SET academic_year_id='"+uuid(21)+"'");assert.equal((await service.bootstrap(scope)).chapters.length,0);
    await db.exec("UPDATE student_enrollments SET end_date=CURRENT_DATE-1 WHERE student_id='"+uuid(4)+"'");
    await assert.rejects(()=>service.bootstrap(scope),e=>e.code==='CHILD_ACCESS_DENIED');
  } finally {await db.close();}
});
