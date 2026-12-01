import crypto from 'node:crypto';
import { z } from 'zod';
import { adaptBundle, readBundleZip, sha256, MAX_PACKAGE_BYTES, ADAPTER, safeBundlePath } from './bundleReader.js';
import { createQuestionBankService } from './bankService.js';
import { createR2ObjectStore } from '../content/r2ObjectStore.js';
import { resolvePlatformActor, writeAudit } from '../curriculum/curriculumAuthoringService.js';
import { checksumOf } from '../curriculum/chapterFrameworkSchema.js';
import { authoringError as fail, reserveReceipt } from '../curriculum/authoringReceipt.js';
import { DestinationSchema, validateBankSemantics } from './contracts.js';
import {curriculumPermissionsFor,CURRICULUM_PERMISSIONS} from '../curriculum/platformPermissions.js';
import {createAssetRecoveryService} from '../curriculum/assetRecoveryService.js';

export function readUpload(bytes,mime) {
  if(bytes.length>MAX_PACKAGE_BYTES)throw fail(413,'BUNDLE_SIZE_INVALID','Choose a file under 60 MB');
  if(mime==='application/zip'||bytes.subarray(0,2).toString()==='PK')return readBundleZip(bytes);
  let envelope;try{envelope=JSON.parse(bytes.toString('utf8'));}catch{throw fail(422,'BUNDLE_JSON_INVALID','Choose a review ZIP or a versioned review JSON envelope');}
  const parsed=z.object({adapter:z.literal(ADAPTER),files:z.record(z.string(),z.unknown())}).strict().parse(envelope),files=new Map();
  for(const [name,value] of Object.entries(parsed.files)){
    safeBundlePath(name);if(!name.endsWith('.json')||name.startsWith('assets/'))throw fail(422,'JSON_ASSETS_UNSUPPORTED','JSON mode accepts structured companion files only; use ZIP to supply PNG dependencies');
    files.set(name,Buffer.from(JSON.stringify(value)));
  }
  return files;
}
function fieldDiff(previous,next,path='') {
  if(checksumOf(previous??null)===checksumOf(next??null))return [];
  if(!previous||!next||typeof previous!=='object'||typeof next!=='object'||Array.isArray(previous)||Array.isArray(next))return [{field:path,before:previous??null,after:next??null}];
  return [...new Set([...Object.keys(previous),...Object.keys(next)])].flatMap(key=>fieldDiff(previous[key],next[key],path?`${path}.${key}`:key));
}

export function createQuestionImportService(sql,{objectStoreFactory=()=>createR2ObjectStore(),...options}={}) {
  const bank=createQuestionBankService(sql,{...options,objectStoreFactory});
  async function owned(jobId,actorId) {
    const [job]=await sql`SELECT * FROM public.curriculum_question_import_jobs WHERE id=${jobId} AND actor_id=${actorId}`;
    if(!job)throw fail(404,'IMPORT_JOB_NOT_FOUND','Your import job was not found');return job;
  }
  async function inspectRecords(bundle,destination) {
    const rows=[];
    for(const record of bundle.records){
      const [existing]=await sql`SELECT e.question_id,e.imported_checksum,r.revision,r.checksum,r.document FROM public.curriculum_question_bank_entries e
        LEFT JOIN LATERAL(SELECT revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=e.question_id ORDER BY revision DESC LIMIT 1) r ON true
        WHERE e.chapter_id=${destination.chapterId} AND e.source_namespace=${bundle.sourceNamespace} AND e.language=${destination.language} AND e.external_code=${record.code}`;
      const prior=existing?.document;
      // Compare before asset staging using manifest logical identities, not newly
      // minted UUIDs. Full document/hash comparison happens again at commit.
      const comparable=d=>d?{...d,assets:undefined,metadata:{...d.metadata,bank:{...d.metadata.bank,assetIdentity:{}}}}:d;
      const diff=prior?fieldDiff(comparable(prior),comparable(record.document)):[];
      rows.push({code:record.code,question_id:existing?.question_id||null,base:{revision:existing?.revision||0,checksum:existing?.checksum||null},
        change:!prior?'new':diff.length?'update':'unchanged',diff,blocked:[...record.blocked,...(existing?.checksum&&existing.imported_checksum!==existing.checksum?[{field:'revision',message:'An author changed this question after import; compare and resolve in the editor'}]:[])]});
    }
    return rows;
  }
  async function preview({bytes,mime,destination,actorId,requestId,idempotencyKey}) {
    DestinationSchema.parse(destination);await resolvePlatformActor(sql,actorId);
    const [actorState]=await sql`SELECT token_version FROM public.internal_users WHERE id=${actorId}`;
    const bundle=await adaptBundle(readUpload(bytes,mime)),context=await bank.resolveDestination(destination,bundle.source,{write:true});
    const rows=await inspectRecords(bundle,destination);
    if(['PUBLISHED','SUPERSEDED'].includes(context.version_status))for(const row of rows)if(row.change==='new')row.blocked.push({field:'destination',message:'A released chapter accepts corrections to existing bank identities only; add new questions in a draft edition'});
    const preview={...bundle.preview,rows,releaseFrozen:['PUBLISHED','SUPERSEDED'].includes(context.version_status),blocked:rows.filter(r=>r.blocked.length).length};
    // Retain all controlled companion provenance, including source SVG hashes.
    // No bytes/base64 or expiring URLs enter question documents.
    const payloadHash=sha256(bytes),store=objectStoreFactory(),key=`${store.prefix}/imports/${payloadHash}`;
    await store.putImmutable(key,bytes,mime==='application/json'?'application/json':'application/zip');
    return sql.begin(async tx=>{
      const receipt=await reserveReceipt(tx,actorId,'question.import.preview',idempotencyKey,{destination,packageId:bundle.packageId,packageVersion:bundle.packageVersion,payloadHash});if(receipt.replay)return receipt.replay;
      const [row]=await tx`INSERT INTO public.curriculum_question_import_jobs(actor_id,chapter_id,destination,package_id,package_version,package_hash,bucket,storage_key,package_size,request_key,request_hash,preview)
        VALUES(${actorId},${destination.chapterId},${tx.json(destination)},${bundle.packageId},${bundle.packageVersion},${bundle.packageHash},${store.bucket},${key},${bytes.length},${idempotencyKey},${payloadHash},${tx.json({...preview,mime,actorTokenVersion:Number(actorState.token_version||0),provenance:bundle.provenance,fileHashes:bundle.fileHashes})})
        RETURNING id,status,created_at`;
      await writeAudit(tx,{internalUserId:actorId,action:'CURRICULUM_QUESTION_IMPORT_PREVIEW',entityType:'IMPORT_JOB',entityId:row.id,afterState:{package_hash:bundle.packageHash,count:bundle.records.length},requestId});
      return receipt.finish({...row,preview});
    });
  }
  async function transition({jobId,actorId,action,acceptUpdates=false,requestId,idempotencyKey}) {
    await resolvePlatformActor(sql,actorId);
    return sql.begin(async tx=>{
      const receipt=await reserveReceipt(tx,actorId,`question.import.${action}`,idempotencyKey,{jobId,acceptUpdates});if(receipt.replay)return receipt.replay;
      const [job]=await tx`SELECT * FROM public.curriculum_question_import_jobs WHERE id=${jobId} AND actor_id=${actorId} FOR UPDATE`;
      if(!job)throw fail(404,'IMPORT_JOB_NOT_FOUND','Your import job was not found');
      if(action==='cancel'){
        if(job.status==='COMPLETED')throw fail(409,'IMPORT_COMPLETED','A completed import cannot be cancelled; archive individual drafts instead');
        await tx`UPDATE public.curriculum_question_import_jobs SET status='CANCELLED',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=${jobId}`;
      }else{
        if(!['PREVIEW','FAILED','PARTIAL','CANCELLED'].includes(job.status))return receipt.finish({id:jobId,status:job.status});
        if(job.preview.errors?.length)throw Object.assign(fail(422,'IMPORT_VALIDATION_ERRORS','Correct the record errors before importing'),{details:job.preview.errors});
        if(job.preview.rows.some(r=>r.change==='update')&&!acceptUpdates)throw fail(409,'IMPORT_DIFF_ACCEPTANCE_REQUIRED','Review and explicitly accept the changed draft fields before importing');
        await tx`UPDATE public.curriculum_question_import_jobs SET status='QUEUED',accept_updates=${acceptUpdates},lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=${jobId}`;
      }
      await writeAudit(tx,{internalUserId:actorId,action:`CURRICULUM_QUESTION_IMPORT_${action.toUpperCase()}`,entityType:'IMPORT_JOB',entityId:jobId,afterState:{accept_updates:acceptUpdates},requestId});return receipt.finish({id:jobId,status:action==='cancel'?'CANCELLED':'QUEUED'});
    });
  }
  async function status(jobId,actorId,{brief=false}={}) {
    const job=await owned(jobId,actorId),counts={imported:Object.values(job.results).filter(r=>r.status!=='blocked').length,blocked:Object.values(job.results).filter(r=>r.status==='blocked').length};
    return {id:job.id,status:job.status,counts,...(!brief?{preview:job.preview,results:job.results}:{}),attempts:job.attempts,last_error:job.last_error,created_at:job.created_at,updated_at:job.updated_at};
  }
  async function history(actorId) {return sql`SELECT id,status,package_id,package_version,package_hash,created_at,updated_at FROM public.curriculum_question_import_jobs WHERE actor_id=${actorId} ORDER BY created_at DESC LIMIT 50`;}
  async function active(job) {
    const rows=await sql`UPDATE public.curriculum_question_import_jobs SET lease_until=now()+interval '2 minutes',updated_at=now()
      WHERE id=${job.id} AND lease_token=${job.lease_token} AND status='RUNNING' AND lease_until>now() RETURNING id`;
    if(!rows.length)throw fail(409,'IMPORT_LEASE_LOST','Import was cancelled or reclaimed by another worker');
    const [actor]=await sql`SELECT role,status,token_version FROM public.internal_users WHERE id=${job.actor_id}`;
    const overrides=await sql`SELECT permission,effect FROM public.internal_user_permission_overrides WHERE user_id=${job.actor_id}`;
    if(actor?.status!=='ACTIVE'||Number(actor.token_version||0)!==job.preview.actorTokenVersion||!curriculumPermissionsFor(actor.role,overrides).has(CURRICULUM_PERMISSIONS.questionImport))
      throw fail(403,'IMPORT_ACTOR_REVOKED','Import authorization changed; an authorized author must create a new preview');
  }
  async function checkpoint(job,code,result) {
    await active(job);
    await sql.begin(async tx=>{
      const rows=await tx`UPDATE public.curriculum_question_import_jobs SET results=jsonb_set(results,ARRAY[${code}],${tx.json(result)},true),updated_at=now() WHERE id=${job.id} AND lease_token=${job.lease_token} AND status='RUNNING' RETURNING id`;
      if(!rows.length)throw fail(409,'IMPORT_LEASE_LOST','Import checkpoint lease changed');
      if(result.question_id)await tx`INSERT INTO public.curriculum_question_import_records(job_id,external_code,question_id,question_revision,question_checksum)
        VALUES(${job.id},${code},${result.question_id},${result.revision},${result.checksum}) ON CONFLICT DO NOTHING`;
    });
  }
  async function stageAsset(job,bundle,asset,files) {
    await active(job);
    const environment=objectStoreFactory(),assertEnvironment=row=>{if(!row||row.bucket!==environment.bucket||!row.storage_key.startsWith(environment.prefix+'/assets/'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','Verified figure belongs to another storage environment');};
    const namespace=bundle.packageId;
    let mapping=await sql.begin(async tx=>{
      // Serializes mapping creation without storage I/O under locks.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${namespace}:${asset.key}`},0))`;
      const [found]=await tx`SELECT * FROM public.curriculum_question_import_assets WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256} FOR UPDATE`;
      if(found){
        if(!found.asset_revision&&found.lease_owner&&found.lease_owner!==job.id&&new Date(found.lease_until)>new Date())throw fail(409,'ASSET_UPLOAD_IN_PROGRESS','Another import is staging this figure; retry after it completes');
        if(!found.asset_revision)await tx`UPDATE public.curriculum_question_import_assets SET lease_owner=${job.id},lease_until=now()+interval '2 minutes' WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;
        return found;
      }
      const [priorIdentity]=await tx`SELECT asset_id AS id FROM public.curriculum_question_import_assets WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} LIMIT 1`;
      const [created]=priorIdentity?[priorIdentity]:await tx`INSERT INTO public.curriculum_assets(title,audience,created_by_internal_user_id) VALUES(${`${bundle.packageId} ${asset.key}`},${asset.role},${job.actor_id}) RETURNING id`;
      await tx`INSERT INTO public.curriculum_question_import_assets(source_namespace,logical_id,role,checksum,asset_id,lease_owner,lease_until)
        VALUES(${namespace},${asset.asset_id},${asset.role},${asset.png_sha256},${created.id},${job.id},now()+interval '2 minutes') ON CONFLICT DO NOTHING`;
      const [row]=await tx`SELECT * FROM public.curriculum_question_import_assets WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;return row;
    });
    if(mapping.asset_revision){
      const [row]=await sql`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${mapping.asset_id} AND revision=${mapping.asset_revision} AND checksum=${asset.png_sha256}`;
      if(!row)throw fail(503,'IMPORT_ASSET_CHECKPOINT_INVALID','Verified asset checkpoint is missing');assertEnvironment(row);return row;
    }
    if(mapping.upload_id){
      const [upload]=await sql`SELECT * FROM public.curriculum_asset_uploads WHERE id=${mapping.upload_id}`;
      if(upload?.status==='READY'){
        const [row]=await sql`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${upload.asset_id} AND revision=${upload.revision}`;
        assertEnvironment(row);
        await sql`UPDATE public.curriculum_question_import_assets SET asset_revision=${row.revision},lease_owner=NULL,lease_until=NULL WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;return row;
      }
      if(upload&&new Date(upload.expires_at)<=new Date()){
        await sql`UPDATE public.curriculum_asset_uploads SET status='EXPIRED' WHERE id=${upload.id} AND status='UPLOADING'`;
        await sql`UPDATE public.curriculum_question_import_assets SET upload_id=NULL,upload_attempt=upload_attempt+1 WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;
        mapping={...mapping,upload_id:null,upload_attempt:mapping.upload_attempt+1};
      }
      else if(upload&&upload.actor_internal_user_id!==job.actor_id)throw fail(409,'ASSET_UPLOAD_IN_PROGRESS','Another author is staging this asset; retry after their upload finishes');
    }
    const upload=await bank.resources.initiateUpload({assetId:mapping.asset_id,title:`${asset.asset_id} ${asset.role}`,filename:asset.bytesPath.split('/').at(-1),mime:'image/png',size:asset.size,checksum:asset.png_sha256,
      actorId:job.actor_id,idempotencyKey:`qb-asset-${mapping.asset_id}-${asset.png_sha256.slice(0,16)}-${mapping.upload_attempt}`});
    await sql`UPDATE public.curriculum_question_import_assets SET upload_id=${upload.upload_id} WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;
    const store=environment,[session]=await sql`SELECT bucket,quarantine_key FROM public.curriculum_asset_uploads WHERE id=${upload.upload_id}`;
    if(session.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Upload belongs to a different storage environment');
    if(upload.status!=='READY')await store.putQuarantine(session.quarantine_key,files.get(asset.bytesPath),'image/png');
    const row=await bank.resources.confirmUpload({uploadId:upload.upload_id,actorId:job.actor_id,requestId:job.id});
    if(row.width_px!==asset.width_px||row.height_px!==asset.height_px)throw fail(422,'ASSET_DIMENSION_MISMATCH','Confirmed PNG dimensions disagree');
    await sql`UPDATE public.curriculum_question_import_assets SET asset_revision=${row.revision},lease_owner=NULL,lease_until=NULL WHERE source_namespace=${namespace} AND logical_id=${asset.asset_id} AND role=${asset.role} AND checksum=${asset.png_sha256}`;return row;
  }
  async function importRecord(job,bundle,record,confirmed) {
    await active(job);
    const preview=job.preview.rows.find(r=>r.code===record.code);
    if(preview?.blocked.length)throw Object.assign(fail(422,'RECORD_BLOCKED','Resolve the blocked fields before importing this record'),{details:preview.blocked});
    if(record.blocked.length)throw Object.assign(fail(422,'RECORD_BLOCKED','Question has an unavailable image'),{details:record.blocked});
    const document=structuredClone(record.document),identity={};
    for(const key of record.assetKeys){
      const a=bundle.assets.find(a=>a.key===key),r=confirmed.get(key);if(!r)throw fail(422,'MANDATORY_IMAGE_MISSING',`Asset ${key} has not been verified`);
      document.assets.push({assetId:r.asset_id,revision:r.revision,checksum:r.checksum,role:a.role,placement:a.placement,order:document.assets.filter(v=>v.role===a.role).length,alt:a.alt_text,printWidthMm:a.print_width_mm,printHeightMm:a.print_height_mm,pairId:`${bundle.packageId}:${a.asset_id}:r${a.revision}`});
      identity[`${r.asset_id}:${r.revision}`]=a.asset_id;
    }
    document.metadata.bank.assetIdentity=identity;validateBankSemantics(document);
    let entry=await sql.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${job.chapter_id}:${bundle.sourceNamespace}:${job.destination.language}:${record.code}`},0))`;
      const [existing]=await tx`SELECT * FROM public.curriculum_question_bank_entries WHERE chapter_id=${job.chapter_id} AND source_namespace=${bundle.sourceNamespace} AND language=${job.destination.language} AND external_code=${record.code}`;
      if(existing)return existing;
      const [q]=await tx`INSERT INTO public.curriculum_questions(created_by_internal_user_id) VALUES(${job.actor_id}) RETURNING id`;
      await tx`INSERT INTO public.curriculum_question_bank_entries(question_id,chapter_id,source_namespace,language,external_code)
        VALUES(${q.id},${job.chapter_id},${bundle.sourceNamespace},${job.destination.language},${record.code}) ON CONFLICT DO NOTHING`;
      const [row]=await tx`SELECT * FROM public.curriculum_question_bank_entries WHERE chapter_id=${job.chapter_id} AND source_namespace=${bundle.sourceNamespace} AND language=${job.destination.language} AND external_code=${record.code}`;return row;
    });
    const [latest]=await sql`SELECT revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=${entry.question_id} ORDER BY revision DESC LIMIT 1`;
    const hash=checksumOf(document);
    if(latest?.checksum===hash){
      // Recovers a crash after immutable revision commit, before ledger/job update.
      await sql`UPDATE public.curriculum_question_bank_entries SET imported_checksum=${hash} WHERE question_id=${entry.question_id}`;
      return {question_id:entry.question_id,revision:latest.revision,checksum:hash,status:'unchanged',assets:document.assets};
    }
    if(latest&&(latest.checksum!==entry.imported_checksum||latest.revision!==preview.base.revision||latest.checksum!==preview.base.checksum))throw fail(409,'QUESTION_CONFLICT','This question changed after preview; preserve it and create a new dry run');
    if(latest&&!job.accept_updates)throw fail(409,'IMPORT_DIFF_ACCEPTANCE_REQUIRED','Accept the corrected draft diff before creating a next revision');
    const saved=await bank.resources.saveQuestion({questionId:entry.question_id,document,base:{revision:latest?.revision||0,checksum:latest?.checksum||null},actorId:job.actor_id,requestId:job.id,idempotencyKey:`qb-${job.id}-${record.code}`});
    await sql`UPDATE public.curriculum_question_bank_entries SET imported_checksum=${saved.checksum} WHERE question_id=${entry.question_id}`;
    return {...saved,status:latest?'revised':'drafted',assets:document.assets};
  }
  async function runOne() {
    const token=crypto.randomUUID(),[job]=await sql`WITH due AS(SELECT id FROM public.curriculum_question_import_jobs
      WHERE status='QUEUED' OR (status='RUNNING' AND lease_until<now()) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE public.curriculum_question_import_jobs j SET status='RUNNING',lease_token=${token},lease_until=now()+interval '2 minutes',attempts=attempts+1,updated_at=now()
      FROM due WHERE j.id=due.id RETURNING j.*`;
    if(!job)return null;
    try{
      await resolvePlatformActor(sql,job.actor_id); // Disabled workforce cannot keep importing.
      await active(job);
      const store=objectStoreFactory();if(job.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Job belongs to another storage environment');
      const bytes=await store.read(job.storage_key,job.package_size);if(sha256(bytes)!==job.request_hash)throw fail(422,'PACKAGE_HASH_MISMATCH','Staged package changed');
      const files=readUpload(bytes,job.preview.mime),bundle=await adaptBundle(files);if(bundle.packageHash!==job.package_hash)throw fail(422,'PACKAGE_HASH_MISMATCH','Parsed package changed');
      const context=await bank.resolveDestination(job.destination,bundle.source,{write:true});
      if(['PUBLISHED','SUPERSEDED'].includes(context.version_status))for(const record of bundle.records)if(job.preview.rows.find(r=>r.code===record.code)?.change==='new')record.blocked.push({field:'destination',message:'This chapter was released after preview; add new questions in a draft edition'});
      const confirmed=new Map(),assetFailures=new Map();
      for(const asset of bundle.assets){try{confirmed.set(asset.key,await stageAsset(job,bundle,asset,files));}catch(e){if(e.code==='IMPORT_LEASE_LOST')throw e;assetFailures.set(asset.key,e.code||'ASSET_STAGE_FAILED');}}
      let blocked=0,completed=0;
      for(const record of bundle.records){
        try{
          if(job.results[record.code]?.question_id&&job.results[record.code]?.status!=='blocked'){completed++;continue;}
          const failures=record.assetKeys.filter(k=>assetFailures.has(k));if(failures.length)throw Object.assign(fail(422,'ASSET_STAGE_FAILED','Retry the affected asset uploads'),{details:failures.map(k=>({field:k,message:assetFailures.get(k)}))});
          const result=await importRecord(job,bundle,record,confirmed);await checkpoint(job,record.code,result);completed++;
        }catch(e){if(e.code==='IMPORT_LEASE_LOST')throw e;await checkpoint(job,record.code,{status:'blocked',code:e.code||'RECORD_IMPORT_FAILED',message:e.statusCode?e.message:'Record import failed; retry or contact support',details:e.details||null});blocked++;}
      }
      await active(job);await sql`UPDATE public.curriculum_question_import_jobs SET status=${blocked?'PARTIAL':'COMPLETED'},lease_until=NULL,lease_token=NULL,updated_at=now() WHERE id=${job.id} AND lease_token=${token} AND status='RUNNING'`;
      return {id:job.id,status:blocked?'PARTIAL':'COMPLETED',completed,blocked};
    }catch(e){
      if(e.code==='IMPORT_LEASE_LOST')return {id:job.id,status:'INTERRUPTED'};
      await sql`UPDATE public.curriculum_question_import_jobs SET status='FAILED',last_error=${String(e.code||'IMPORT_WORKER_FAILED').slice(0,100)},lease_until=NULL,lease_token=NULL,updated_at=now() WHERE id=${job.id} AND lease_token=${token} AND status='RUNNING'`;
      return {id:job.id,status:'FAILED',code:e.code||'IMPORT_WORKER_FAILED'};
    }
  }
  return {preview,transition,status,history,runOne};
}

export async function registerQuestionBankJobs(boss,sql,logger) {
  if(process.env.NEXMAXX_QUESTION_BANK_ENABLED!=='true')return;
  const service=createQuestionImportService(sql);
  await boss.work('curriculum-question-bank-import',async()=>{
    for(let i=0;i<3;i++){const result=await service.runOne();if(!result)break;logger.info({event:'curriculum.question_import',id:result.id,status:result.status},'Question import checkpoint');}
  });
  await boss.schedule('curriculum-question-bank-import','* * * * *',{}, {singletonKey:'curriculum-question-bank-import',retryLimit:3,retryDelay:10});
  const recovery=createAssetRecoveryService(sql);
  await boss.work('curriculum-question-bank-cleanup',async()=>{await recovery.cleanQuarantine();await recovery.cleanUncommittedAssets();});
  await boss.schedule('curriculum-question-bank-cleanup','*/5 * * * *',{}, {singletonKey:'curriculum-question-bank-cleanup',retryLimit:3,retryDelay:10});
}
