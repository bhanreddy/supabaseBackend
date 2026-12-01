import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import {fixture,authorId,secondAuthorId,BUNDLE} from './fixture.js';
import {createQuestionBankAuthoringRouter} from '../../routes/questionBankAuthoringRoutes.js';
import {createQuestionImportService} from '../../services/questionBank/importService.js';
import {PLATFORM_JWT_ISSUER,PLATFORM_JWT_AUDIENCE} from '../../services/curriculum/platformPermissions.js';
test('real HTTP multipart -> preview -> commit -> worker -> 100 drafts -> exact private media',async t=>{
  const f=await fixture();let server;const prior=process.env.SUPERADMIN_JWT_SECRET,secret='isolated-http-workflow-jwt-secret-with-32-bytes';process.env.SUPERADMIN_JWT_SECRET=secret;
  try{
    for(const table of ['question_bank_items','assessment_question_snapshots','curriculum_question_asset_links','curriculum_question_import_jobs']){
      const [catalog]=await f.sql`SELECT relrowsecurity FROM pg_class WHERE oid=${`public.${table}`}::regclass`;assert.equal(catalog.relrowsecurity,true);
      for(const role of ['anon','authenticated']){const [grants]=await f.sql`SELECT has_table_privilege(${role},${`public.${table}`},'SELECT') AS can_read`;assert.equal(grants.can_read,false);}
    }
    t.mock.module('../../db.js',{defaultExport:f.sql});const {requireCurriculumPermission}=await import('../../services/curriculum/platformAuthorAuth.js');
    const sessions=[crypto.randomUUID(),crypto.randomUUID()];await f.sql`INSERT INTO internal_user_sessions(id,user_id,expires_at) VALUES(${sessions[0]},${authorId},now()+interval '1 hour'),(${sessions[1]},${secondAuthorId},now()+interval '1 hour')`;
    const token=(actor,index)=>jwt.sign({sub:actor,sid:sessions[index],tv:0},secret,{issuer:PLATFORM_JWT_ISSUER,audience:PLATFORM_JWT_AUDIENCE,expiresIn:300});
    const headers={authorization:`Bearer ${token(authorId,0)}`,'x-request-id':'question-bank-http-fixture'},otherHeaders={authorization:`Bearer ${token(secondAuthorId,1)}`};
    const app=express();app.use(express.json({limit:'4mb'}));app.use('/bank',createQuestionBankAuthoringRouter({sql:f.sql,requirePermission:requireCurriculumPermission,objectStoreFactory:()=>f.store,enabled:()=>true}));
    server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.once('error',reject);});const base=`http://127.0.0.1:${server.address().port}/bank`;
    const bytes=await fs.readFile(`${BUNDLE}/output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip`);
    const form=data=>{const body=new FormData();body.append('destination',JSON.stringify(f.destination));body.append('bundle',new Blob([data],{type:'application/zip'}),'review.zip');return body;};
    const requestHeaders={...headers,'Idempotency-Key':'real-http-preview-100'};
    const previewResponse=await fetch(base+'/imports/preview',{method:'POST',headers:requestHeaders,body:form(bytes)});assert.equal(previewResponse.status,201);assert.equal(previewResponse.headers.get('x-request-id'),'question-bank-http-fixture');
    const preview=(await previewResponse.json()).data;assert.equal(preview.preview.total,100);assert.equal(preview.preview.verifiedAssets,20);assert.equal(preview.preview.approved,0);
    const commit=await fetch(`${base}/imports/${preview.id}/commit`,{method:'POST',headers:{...headers,'content-type':'application/json','Idempotency-Key':'real-http-commit-100'},body:'{}'});assert.equal(commit.status,202);
    assert.equal((await createQuestionImportService(f.sql,{objectStoreFactory:()=>f.store}).runOne()).completed,100);
    const status=(await (await fetch(`${base}/imports/${preview.id}`,{headers})).json()).data;assert.equal(status.counts.imported,100);assert.equal(status.counts.blocked,0);
    const brief=(await (await fetch(`${base}/imports/${preview.id}?brief=true`,{headers})).json()).data;assert.equal(brief.preview,undefined);assert.equal(brief.results,undefined);
    const list=(await (await fetch(`${base}/questions?limit=100`,{headers})).json()).data;assert.equal(list.total,100);assert.equal(list.summary.draft,100);assert.equal(list.summary.approved,0);assert.doesNotMatch(JSON.stringify(list),/"answer"|correct_answer|rubric/);
    assert.equal((await fetch(`${base}/imports/${preview.id}`,{headers:otherHeaders})).status,404);
    const qid=status.results['Q-TS-BIO-G10-CH01-061'].question_id,detail=(await (await fetch(`${base}/questions/${qid}`,{headers})).json()).data;
    for(const asset of detail.document.assets){
      const url=`${base}/questions/${qid}/assets/${asset.assetId}/${asset.revision}/download?questionRevision=1`;
      assert.equal((await fetch(url)).status,401);
      const media=(await (await fetch(url,{headers})).json()).data,download=await fetch(media.url),png=Buffer.from(await download.arrayBuffer());assert.equal(download.status,200);assert.equal(crypto.createHash('sha256').update(png).digest('hex'),asset.checksum);
    }
    assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);const changed=Buffer.concat([bytes,Buffer.from('x')]);changed.writeUInt16LE(1,bytes.length-2);
    assert.equal((await fetch(base+'/imports/preview',{method:'POST',headers:requestHeaders,body:form(changed)})).status,409);
  }finally{if(server)await new Promise(resolve=>server.close(resolve));if(prior===undefined)delete process.env.SUPERADMIN_JWT_SECRET;else process.env.SUPERADMIN_JWT_SECRET=prior;await f.close();}
});
