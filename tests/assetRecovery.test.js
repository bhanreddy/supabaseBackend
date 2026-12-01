import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {createFixture,createSql,authorId} from './support/authoringFixture.js';
import {createResourceRevisionService} from '../services/curriculum/resourceRevisionService.js';
import {createAssetRecoveryService} from '../services/curriculum/assetRecoveryService.js';
import {createR2ObjectStore,r2Configuration} from '../services/content/r2ObjectStore.js';
function store(bucket,prefix){const objects=new Map();return {bucket,prefix,physicalBucket:bucket,physicalPrefix:prefix,endpoint:'https://fixture.invalid',objects,uploadUrl:async key=>key,
  read:async key=>{if(!objects.has(key))throw new Error('Object missing');return objects.get(key);},putImmutable:async(key,bytes)=>{if(objects.has(key))assert.deepEqual(objects.get(key),bytes);else objects.set(key,bytes);},deleteQuarantine:async key=>objects.delete(key)};}
test('independent asset copy is verified byte-for-byte; receipts and retries preserve old revisions',async()=>{
  const db=await createFixture(),sql=createSql(db),source=store('source','staging/source'),backup=store('backup','staging/backup'),destination=store('source','staging/source');destination.physicalPrefix='restore/rehearsal';destination.physicalBucket='restore';
  const resources=createResourceRevisionService(sql,{objectStoreFactory:()=>source});
  const recovery=createAssetRecoveryService(sql,{sourceFactory:()=>source,backupFactory:()=>backup});
  try{
    const bytes=Buffer.from('%PDF-1.7\narchive fixture\n%%EOF'),checksum=crypto.createHash('sha256').update(bytes).digest('hex');
    const upload=await resources.initiateUpload({title:'Independent copy',filename:'archive.pdf',mime:'application/pdf',size:bytes.length,checksum,actorId:authorId,idempotencyKey:'archive-upload-request-1'});source.objects.set(upload.upload_url,bytes);
    const asset=await resources.confirmUpload({uploadId:upload.upload_id,actorId:authorId});
    assert.equal((await recovery.health()).assets_unmirrored,1);assert.deepEqual(await recovery.replicate(),{mirrored:1});assert.deepEqual(await recovery.replicate(),{mirrored:0});
    assert.equal((await recovery.health()).assets_unmirrored,0);
    await assert.rejects(()=>db.query('DELETE FROM curriculum_asset_backup_receipts'),e=>e.code==='55000');
    await db.exec("CREATE TABLE curriculum_restore_identity(singleton boolean PRIMARY KEY,environment text,project_ref text);INSERT INTO curriculum_restore_identity VALUES(true,'staging','fixture');");
    const restore=createAssetRecoveryService(sql,{sourceFactory:()=>destination,backupFactory:()=>backup});
    await assert.rejects(()=>restore.restoreBatch(),e=>e.code==='RESTORE_ENVIRONMENT_REQUIRED');
    await db.exec("UPDATE curriculum_restore_identity SET environment='restore'");
    assert.equal((await restore.restoreBatch()).restored,1);assert.deepEqual(destination.objects.get(asset.storage_key),bytes);
    const path=[...backup.objects.keys()][0];backup.objects.set(path,Buffer.from('corruption'));
    await assert.rejects(()=>restore.restoreBatch(),e=>e.code==='BACKUP_ASSET_CHECKSUM_INVALID');
    assert.equal((await recovery.cleanQuarantine()).cleaned,1);
  }finally{await db.close();}
});
test('restore retains logical publication pointers while S3 requests use the isolated physical bucket and prefix',async()=>{
  const config=r2Configuration({NEXMAXX_ENVIRONMENT:'restore',R2_ACCOUNT_ID:'a'.repeat(32),R2_ACCESS_KEY_ID:'fixture',R2_SECRET_ACCESS_KEY:'fixture',R2_BUCKET:'restore-bucket',R2_PREFIX:'restore/disposable',R2_RESTORE_LOGICAL_BUCKET:'original-bucket',R2_RESTORE_LOGICAL_PREFIX:'staging/original',NEXMAXX_RESTORE_DISPOSABLE_ACK:'RESTORE_TO_DISPOSABLE_DATABASE'});
  const calls=[],client={send:async command=>{calls.push(command.input);return {};}};
  const mapped=createR2ObjectStore(config,client);await mapped.head('staging/original/assets/asset/v1/hash');
  assert.equal(mapped.bucket,'original-bucket');assert.equal(calls[0].Bucket,'restore-bucket');assert.equal(calls[0].Key,'restore/disposable/assets/asset/v1/hash');
  await assert.rejects(()=>mapped.head('production/other/assets/asset'),e=>e.code==='INVALID_STORAGE_KEY');
  await assert.rejects(()=>mapped.deleteQuarantine('staging/original/assets/asset/quarantine/hash'),e=>e.code==='IMMUTABLE_OBJECT_PROTECTED');
});
