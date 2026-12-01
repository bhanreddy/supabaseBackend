import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import {createFixture,authorId,secondAuthorId,yearId} from '../support/authoringFixture.js';
import {createCurriculumAuthoringService} from '../../services/curriculum/curriculumAuthoringService.js';
export {authorId,secondAuthorId,yearId};
export const BUNDLE=process.env.QUESTION_BANK_ACCEPTANCE_BUNDLE||'/Users/bhanureddy/Desktop/Telangana Class 10 Textbooks - English Medium/_work/10_biology_ch01_nutrition';
export function sqlFor(db){
  const compile=(strings,values,params)=>strings.reduce((out,part,i)=>{
    out+=part;if(i>=values.length)return out;const v=values[i];
    if(v?.fragment)return out+compile(v.strings,v.values,params);params.push(v?.json?JSON.stringify(v.value):v);return out+`$${params.length}${v?.json?'::jsonb':''}`;
  },'');
  function sql(strings,...values){return {fragment:true,strings,values,then(resolve,reject){const params=[];return db.query(compile(strings,values,params),params).then(r=>r.rows).then(resolve,reject);}};}
  sql.json=value=>({json:true,value});let queue=Promise.resolve();
  sql.begin=fn=>{const run=queue.then(async()=>{await db.exec('BEGIN');try{const result=await fn(sql);await db.exec('COMMIT');return result;}catch(e){await db.exec('ROLLBACK');throw e;}});queue=run.catch(()=>{});return run;};return sql;
}
/** Durable disk-backed, private HTTP object-store double. It exercises actual
 * upload/download transport + checksums, not Cloudflare R2 durability/CORS. */
export async function localStore(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qbank-objects-')),tokens=new Map(),prefix='staging/question-bank-test';let origin,failPut=false;
  const filename=key=>path.join(root,crypto.createHash('sha256').update(key).digest('hex'));
  const read=async(key,max)=>{const b=await fs.readFile(filename(key));if(b.length>max)throw new Error('size exceeded');return b;};
  const server=http.createServer(async(req,res)=>{
    const token=new URL(req.url,origin).searchParams.get('token'),permit=tokens.get(token);
    if(!permit||permit.until<Date.now()||permit.method!==req.method){res.writeHead(403).end();return;}
    if(req.method==='GET'){try{const bytes=await read(permit.key,25*1024*1024);res.writeHead(200,{'content-type':'image/png'}).end(bytes);}catch{res.writeHead(404).end();}return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);await fs.writeFile(filename(permit.key),Buffer.concat(chunks));res.writeHead(200).end();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin=`http://127.0.0.1:${server.address().port}`;
  const url=(key,method,seconds=300)=>{const token=crypto.randomUUID();tokens.set(token,{key,method,until:Date.now()+seconds*1000});return `${origin}/object?token=${token}`;};
  const store={bucket:'isolated-question-bank',prefix,read,
    uploadUrl:async(key,mime,size,seconds)=>url(key,'PUT',seconds),
    putQuarantine:async(key,bytes,mime)=>{const result=await fetch(url(key,'PUT'),{method:'PUT',body:bytes,headers:{'content-type':mime}});if(!result.ok)throw new Error('upload failed');},
    putImmutable:async(key,bytes)=>{if(failPut){failPut=false;throw Object.assign(new Error('injected write failure'),{code:'ISOLATED_STORAGE_FAILURE'});}let prior;try{prior=await fs.readFile(filename(key));}catch{}
      if(prior&&!prior.equals(bytes))throw new Error('immutable conflict');if(!prior)await fs.writeFile(filename(key),bytes);return {checksum:crypto.createHash('sha256').update(bytes).digest('hex'),size:bytes.length};},
    deleteQuarantine:async key=>{if(!key.includes('/quarantine/'))throw new Error('immutable protected');await fs.rm(filename(key),{force:true});},
    deleteUncommittedAsset:async key=>{if(!key.startsWith(prefix+'/assets/'))throw new Error('bad orphan key');await fs.rm(filename(key),{force:true});},
    downloadUrl:async key=>url(key,'GET'),head:async key=>{const bytes=await read(key,60*1024*1024);return {ContentLength:bytes.length,Metadata:{sha256:crypto.createHash('sha256').update(bytes).digest('hex')}};},
  };
  return {store,root,injectWriteFailure:()=>{failPut=true;},close:async()=>{await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});}};
}
export async function fixture(){
  const db=await createFixture();
  await db.exec(`
    CREATE TABLE internal_user_sessions(id uuid PRIMARY KEY,user_id uuid,revoked_at timestamptz,expires_at timestamptz);
    CREATE TABLE internal_user_permission_overrides(user_id uuid,permission text,effect text);
    CREATE TABLE curriculum_nodes(id uuid PRIMARY KEY);
    CREATE TABLE competencies(id uuid PRIMARY KEY,code text,name text);
    CREATE TABLE learning_outcomes(id uuid PRIMARY KEY,code text,statement text);
    CREATE TABLE curriculum_v1_assessments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,title text,status text DEFAULT 'draft',deleted_at timestamptz,published_at timestamptz,published_by uuid,question_count int,total_marks numeric,updated_at timestamptz);
    CREATE TABLE curriculum_assessment_questions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),assessment_id uuid,question text,type text,marks numeric,options jsonb,correct_answer jsonb,difficulty text,outcomes uuid[],sequence int);
    CREATE TABLE assessment_assignments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,assessment_id uuid,class_id uuid,section_ids text[] DEFAULT '{}',student_ids uuid[] DEFAULT '{}',available_from timestamptz,due_at timestamptz);
    CREATE TABLE assessment_attempts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,assignment_id uuid,student_id uuid,status text,attempt_number int DEFAULT 1,answers jsonb,started_at timestamptz DEFAULT now());
    CREATE TABLE students(id uuid PRIMARY KEY,school_id int,person_id uuid,deleted_at timestamptz);
    CREATE TABLE class_sections(id uuid PRIMARY KEY,school_id int,class_id uuid,section_id uuid,deleted_at timestamptz);
    CREATE TABLE student_enrollments(id uuid PRIMARY KEY,school_id int,student_id uuid,class_section_id uuid,status text,deleted_at timestamptz,start_date date,end_date date);
  `);
  const core=await fs.readFile(new URL('../../migrations/20260925_v460_assessment_pipeline_core.sql',import.meta.url),'utf8');
  await db.exec(core.slice(core.indexOf('CREATE TABLE IF NOT EXISTS public.question_bank_items'),core.indexOf('-- 3. ATTEMPTS')).replace(/-- ═[^\n]*\n/g,''));
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; GRANT SELECT ON question_bank_items,assessment_question_snapshots TO anon,authenticated;');
  const migration=await fs.readFile(new URL('../../migrations/20261116_question_bank_bundle.sql',import.meta.url),'utf8');await db.exec(migration.replace(/^BEGIN;|^COMMIT;/gm,''));
  const sql=sqlFor(db),authoring=createCurriculumAuthoringService(sql);
  const product=await authoring.createProduct({code:'TS-BIO-X-2026-27',name:'Telangana Biology Class X 2026-27',board_or_framework:'SCERT Telangana',default_language:'en',actorId:authorId});
  const version=await authoring.createVersion({productId:product.id,versionType:'MAJOR',releaseName:'2026-27',actorId:authorId});
  const offering=await authoring.createOffering({versionId:version.id,standardGradeLevel:'10',canonicalSubjectCode:'BIO',canonicalSubjectName:'Biological Science',actorId:authorId});
  const unit=await authoring.createUnit({offeringId:offering.id,code:'U01',title:'Biology',actorId:authorId});
  const chapter=await authoring.createChapter({unitId:unit.id,code:'CH01',title:'Nutrition',actorId:authorId});
  const storage=await localStore();
  return {db,sql,product,version,chapter,destination:{chapterId:chapter.id,versionId:version.id,language:'en'},...storage,close:async()=>{await storage.close();await db.close();}};
}
