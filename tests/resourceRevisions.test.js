import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createFixture,createSql,authorId } from './support/authoringFixture.js';
import { createResourceRevisionService,sniffAsset } from '../services/curriculum/resourceRevisionService.js';
import { r2Configuration } from '../services/content/r2ObjectStore.js';
test('R2 refuses missing configuration, mixed environment prefixes and active MIME payloads',()=>{
  assert.throws(()=>r2Configuration({}),e=>e.code==='R2_UNCONFIGURED');
  assert.throws(()=>r2Configuration({NEXMAXX_ENVIRONMENT:'staging',R2_ACCOUNT_ID:'a'.repeat(32),R2_ACCESS_KEY_ID:'key',R2_SECRET_ACCESS_KEY:'secret',R2_BUCKET:'test-bucket',R2_PREFIX:'production/assets'}),e=>e.code==='R2_ENVIRONMENT_MISMATCH');
  assert.throws(()=>sniffAsset(Buffer.from('<svg onload="alert(1)"/>')),e=>e.code==='ASSET_MIME_REJECTED');
  assert.throws(()=>sniffAsset(Buffer.from('<html>fake png</html>')),e=>e.code==='ASSET_MIME_REJECTED');
});
test('asset confirmation is replay-safe and immutable; questions retain prior revisions',async()=>{
  const db=await createFixture(),sql=createSql(db),objects=new Map();
  const bytes=Buffer.from('%PDF-1.7\nminimal fixture\n%%EOF'),checksum=crypto.createHash('sha256').update(bytes).digest('hex');
  const store={bucket:'staging-assets',prefix:'staging/test',uploadUrl:async key=>key,read:async key=>objects.get(key),putImmutable:async(key,data)=>{if(objects.has(key))assert.deepEqual(objects.get(key),data);else objects.set(key,data);},deleteQuarantine:async key=>objects.delete(key)};
  const resources=createResourceRevisionService(sql,{objectStoreFactory:()=>store});
  try{
    const upload=await resources.initiateUpload({title:'Worksheet',filename:'worksheet.pdf',mime:'application/pdf',size:bytes.length,checksum,actorId:authorId,idempotencyKey:'asset-upload-request-1'});
    objects.set(upload.upload_url,bytes);
    const confirmed=await resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId});
    await db.query("UPDATE curriculum_asset_uploads SET expires_at=now()-interval '1 hour' WHERE id=$1",[upload.upload_id]);
    const resumed=await resources.initiateUpload({title:'Worksheet',filename:'worksheet.pdf',mime:'application/pdf',size:bytes.length,checksum,actorId:authorId,idempotencyKey:'asset-upload-request-1'});
    assert.equal(resumed.status,'READY');assert.equal(resumed.upload_id,upload.upload_id);assert.equal(resumed.upload_url,undefined);
    const replay=await resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId});assert.equal(confirmed.id,replay.id);
    await assert.rejects(()=>db.query('UPDATE curriculum_asset_revisions SET checksum=$1 WHERE id=$2',['0'.repeat(64),confirmed.id]),e=>e.code==='55000');
    const question={schemaVersion:1,title:'Place value',type:'mcq',prompt:'How many hundreds in 1,000?',options:['10','100'],answer:'10',marks:1,language:'en',learningOutcomeIds:['place-value']};
    const first=await resources.saveQuestion({document:question,base:{revision:0,checksum:null},actorId:authorId,idempotencyKey:'question-create-request-1'});
    const second=await resources.saveQuestion({questionId:first.question_id,document:{...question,prompt:'How many tens in 100?'},base:first,actorId:authorId,idempotencyKey:'question-update-request-1'});
    assert.equal(second.revision,2);assert.equal((await resources.loadQuestion(first.question_id,1)).document.prompt,question.prompt);
    await assert.rejects(()=>resources.saveQuestion({questionId:first.question_id,document:question,base:first,actorId:authorId,idempotencyKey:'question-stale-request-1'}),e=>e.code==='QUESTION_CONFLICT');
  }finally{await db.close();}
});
