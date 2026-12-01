import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import {S3Client,HeadObjectCommand} from '@aws-sdk/client-s3';
import {r2Configuration,createR2ObjectStore} from '../../services/content/r2ObjectStore.js';
import {backupObjectStore} from '../../services/curriculum/assetRecoveryService.js';
const paths=process.argv.slice(2);
if(paths.length!==2)throw new Error('Provide explicit production and staging env-file paths; this command only tests R2, never connects to a database.');
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const report={verifiedAt:new Date().toISOString(),scope:'Synthetic R2 object checks only; no database, publication or restore verification',environments:[]};
for(const [index,path] of paths.entries()){
  const env=dotenv.parse(await fs.readFile(path,'utf8'));
  if(env.NEXMAXX_ENVIRONMENT!==['production','staging'][index])throw new Error('Environment order must be production, staging');
  const config=r2Configuration(env),source=createR2ObjectStore(config),backup=backupObjectStore(env);
  if(source.physicalBucket===backup.physicalBucket)throw new Error('Asset mirror must use a separate bucket');
  const id=crypto.randomUUID(),sourceKey=`${source.prefix}/quarantine/verification-${id}`,backupKey=`${backup.prefix}/quarantine/verification-${id}`;
  const bytes=Buffer.from(`%PDF-1.7\nNEX MAXX synthetic R2 check ${id}\n%%EOF\n`),checksum=digest(bytes);
  const item={environment:env.NEXMAXX_ENVIRONMENT,bucket:source.bucket,backupBucket:backup.bucket,checksum,bytes:bytes.length};
  try{
    const putUrl=await source.uploadUrl(sourceKey,'application/pdf',bytes.length,120);
    const uploaded=await fetch(putUrl,{method:'PUT',headers:{'Content-Type':'application/pdf'},body:bytes,signal:AbortSignal.timeout(20000)});
    if(!uploaded.ok)throw new Error('Signed upload failed');
    if(digest(await source.read(sourceKey,bytes.length))!==checksum)throw new Error('Primary bytes did not match');
    const signedRead=await fetch(await source.downloadUrl(sourceKey,'application/pdf',120),{signal:AbortSignal.timeout(20000)});
    if(!signedRead.ok||digest(Buffer.from(await signedRead.arrayBuffer()))!==checksum)throw new Error('Signed read did not match');
    await backup.putImmutable(backupKey,bytes,'application/pdf');
    await backup.putImmutable(backupKey,bytes,'application/pdf');
    let rejected=false;
    try{await backup.putImmutable(backupKey,Buffer.alloc(bytes.length,65),'application/pdf');}catch(error){if(error.code==='IMMUTABLE_OBJECT_CONFLICT')rejected=true;else throw error;}
    if(!rejected)throw new Error('Immutable collision was not rejected');
    if(digest(await backup.read(backupKey,bytes.length))!==checksum)throw new Error('Independent backup bytes did not match');
    const sourceClient=new S3Client({region:'auto',endpoint:config.endpoint,credentials:config.credentials,maxAttempts:1});
    let denied=false;
    try{await sourceClient.send(new HeadObjectCommand({Bucket:backup.bucket,Key:backupKey}),{abortSignal:AbortSignal.timeout(20000)});}catch(error){if(error.$metadata?.httpStatusCode===403)denied=true;else throw error;}finally{sourceClient.destroy();}
    if(!denied)throw new Error('Primary token can access its backup bucket');
    const backupConfig=r2Configuration({...env,R2_ACCOUNT_ID:env.R2_BACKUP_ACCOUNT_ID,R2_ACCESS_KEY_ID:env.R2_BACKUP_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY:env.R2_BACKUP_SECRET_ACCESS_KEY,R2_BUCKET:env.R2_BACKUP_BUCKET,R2_PREFIX:env.R2_BACKUP_PREFIX});
    const backupClient=new S3Client({region:'auto',endpoint:backupConfig.endpoint,credentials:backupConfig.credentials,maxAttempts:1});
    denied=false;
    try{await backupClient.send(new HeadObjectCommand({Bucket:source.bucket,Key:sourceKey}),{abortSignal:AbortSignal.timeout(20000)});}catch(error){if(error.$metadata?.httpStatusCode===403)denied=true;else throw error;}finally{backupClient.destroy();}
    if(!denied)throw new Error('Backup token can access its primary bucket');
    Object.assign(item,{status:'PASS',signedUpload:'PASS',primaryChecksum:'PASS',signedDownload:'PASS',backupChecksum:'PASS',immutableRetryAndCollision:'PASS',mutualBucketIsolation:'PASS'});
  }catch(error){Object.assign(item,{status:'FAIL',errorName:error.name,errorCode:error.code||'R2_VERIFICATION_FAILED',httpStatus:error.$metadata?.httpStatusCode||null});}
  finally{
    // Only the two synthetic, randomly named quarantine objects from this run.
    await Promise.allSettled([source.deleteQuarantine(sourceKey),backup.deleteQuarantine(backupKey)]);
    try{await source.head(sourceKey);item.quarantineCleanup='FAIL';}catch(error){item.quarantineCleanup=error.$metadata?.httpStatusCode===404?'PASS':'NOT VERIFIED';}
    try{await backup.head(backupKey);item.backupQuarantineCleanup='FAIL';}catch(error){item.backupQuarantineCleanup=error.$metadata?.httpStatusCode===404?'PASS':'NOT VERIFIED';}
  }
  report.environments.push(item);
}
await fs.writeFile(new URL('../../../../NEX_MAXX_R2_VERIFICATION.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
if(report.environments.some(item=>item.status==='FAIL'||item.quarantineCleanup!=='PASS'||item.backupQuarantineCleanup!=='PASS'))process.exitCode=1;
