import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sql from '../db.js';
import { createImageRegistry } from '../services/images/imageRegistry.js';
import { createImageObjectStore } from '../services/images/imageObjectStore.js';
import { createAvatarObjectStore } from '../services/avatarObjectStore.js';
import { imageConfiguration, imageHash, IMAGE_TYPES } from '../services/images/imagePolicy.js';
import { checkImageSchema } from '../services/images/imageSchema.js';
import { sourceObjects, sourceReader, classifySource, copyImage, verifyCutover, verifyDelivery } from '../services/images/imageMigration.js';
import { referenceCatalog, referenceRows, createReferenceRewriter, rollbackReferences, migrateImageReferences } from '../services/images/imageReferences.js';

const args = process.argv.slice(2);
const options = new Map();
const flags = new Set(['--inventory','--copy-only','--verify','--apply','--reconcile','--rollback','--help']);
const values = new Set(['--school','--bucket','--manifest','--run-id','--ready-url','--resume-inventory']);
const counts = { scanned:0, images:0, nonImages:0, privateReview:0, copied:0, activated:0, references:0, failed:0, conflicted:0, unresolved:0 };
let runId, manifest;

function append(record) {
  fs.appendFileSync(manifest, JSON.stringify({ at:new Date().toISOString(),runId,...record })+'\n', { mode:0o600 });
}
function report(error, context = {}) {
  const conflict = /CHANGED|CONFLICT|NEWER|RETIRED/.test(error.code || '');
  counts[conflict ? 'conflicted' : 'failed']++;
  append({ ...context, status:conflict?'conflicted':'failed', code:error.code || 'MIGRATION_ERROR', message: error.code ? error.message : 'See local operator diagnostics' });
}
async function objectsForSchool(schoolId) {
  return schoolId == null
    ? sql`SELECT * FROM image_storage_objects WHERE status IN ('active','verified')`
    : sql`SELECT * FROM image_storage_objects WHERE school_id=${Number(schoolId)} AND status IN ('active','verified')`;
}

async function main() {
  for (let i=0;i<args.length;i++) {
    if (flags.has(args[i])) options.set(args[i],true);
    else if (values.has(args[i]) && args[i+1] && !args[i+1].startsWith('--')) options.set(args[i],args[++i]);
    else throw new Error('Unknown option or missing value');
  }
  if (options.has('--help')) {
    console.log(`Usage: node scripts/migrate_images.js [--inventory|--copy-only|--verify|--apply|--reconcile|--rollback]
  [--school ID] [--bucket NAME] [--manifest FILE] [--run-id UUID]
  --apply and --reconcile require --ready-url https://API/api/v1/readyz
  --rollback requires --run-id UUID; restores only unchanged migration values.
  --inventory --resume-inventory FILE reuses signature checks only for unchanged source IDs/versions.
Inventory reads storage/catalogs and file headers; writes only its local restricted manifest.
Copy-only writes R2 and the staging registry, never application references.
Reconcile performs apply plus a final full reference verification. Originals are never deleted.`);
    return;
  }
  const selected = [...flags].filter(f=>f!=='--help' && options.has(f));
  if (selected.length > 1) throw new Error('Choose exactly one migration mode');
  const mode = selected[0] || '--inventory';
  if (options.has('--resume-inventory') && mode!=='--inventory') throw new Error('Cached signatures are allowed only for read-only inventory');
  const cached = new Map();
  if (options.has('--resume-inventory')) {
    for (const line of fs.readFileSync(path.resolve(options.get('--resume-inventory')),'utf8').split('\n').filter(Boolean)) {
      const record=JSON.parse(line);if(record.status==='image-inventory')cached.set(record.sourceObjectId,record);
    }
  }
  const schoolId = options.get('--school');
  if (schoolId && !/^[1-9]\d*$/.test(schoolId)) throw new Error('School must be a positive integer');
  if (mode==='--rollback' && !options.get('--run-id')) throw new Error('Rollback requires the original run ID');
  if (mode==='--rollback' && options.get('--bucket')) throw new Error('Rollback supports --school, not --bucket; use the original run ID');
  runId = options.get('--run-id') || crypto.randomUUID();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId)) throw new Error('Invalid run ID');
  manifest = path.resolve(options.get('--manifest') || `backups/image-r2-${process.env.NEXMAXX_ENVIRONMENT || 'inventory'}-${runId}.jsonl`);
  fs.mkdirSync(path.dirname(manifest),{recursive:true,mode:0o700});
  // Refuse symlinks and group/world-readable pre-existing manifests.
  const fd = fs.openSync(manifest, fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW,0o600);
  if ((fs.fstatSync(fd).mode & 0o077)!==0) { fs.closeSync(fd); throw new Error('Manifest must have mode 0600'); }
  fs.closeSync(fd);
  append({status:'started',mode});
  const catalog = await referenceCatalog(sql);
  const schools = new Set((await sql`SELECT id FROM schools`).map(row=>Number(row.id)));
  if (schoolId && !schools.has(Number(schoolId))) throw new Error('Unknown school');
  const reader = sourceReader({supabaseUrl:process.env.SUPABASE_URL,serviceRoleKey:process.env.SUPABASE_SERVICE_ROLE_KEY});
  const write = mode==='--apply' || mode==='--reconcile';
  let store, registry, avatarStore;
  if (mode!=='--inventory') {
    await checkImageSchema(sql);
    store=createImageObjectStore(imageConfiguration()); registry=createImageRegistry(sql);
    avatarStore=createAvatarObjectStore();
    if (write) await verifyCutover(options.get('--ready-url'),store.config);
  }
  if (mode==='--rollback') {
    // Verify the retained original for every active pointer before restoring any
    // reference. A later R2 replacement has a different pointer and is untouched.
    const rows = await sql`SELECT o.* FROM image_storage_objects o WHERE (o.migration_run_id=${runId} AND o.status='active')
      OR EXISTS(SELECT 1 FROM image_migration_changes c WHERE c.run_id=${runId} AND c.restored_at IS NULL AND o.id=ANY(c.object_ids))`;
    for (const row of rows) {
      if (schoolId && Number(row.school_id)!==Number(schoolId)) continue;
      const object={bucket_id:row.logical_bucket,name:row.logical_path,metadata:{size:Number(row.size_bytes)}};
      const bytes=await reader.download(object,row.mime_type);
      try { if(bytes.checksum!==row.checksum) throw new Error('Retained original changed; rollback refused'); }
      finally { await bytes.dispose(); }
    }
    Object.assign(counts,await rollbackReferences(sql,runId,catalog,schoolId));
    for(const row of rows) {
      if (schoolId && Number(row.school_id)!==Number(schoolId)) continue;
      await sql`UPDATE image_storage_objects SET status='rolled_back',updated_at=now() WHERE id=${row.id}
        AND school_id IS NOT DISTINCT FROM ${row.school_id} AND status='active' AND migration_run_id=${runId}`;
    }
    append({status:'rollback-finished',...counts}); return;
  }
  const inventory=[]; const nonImages=new Set(); let batch=[];
  const visit=async object=>{
    counts.scanned++;
    try {
      const prior=cached.get(object.id);
      const unchanged=prior && prior.bucket===object.bucket_id && prior.path===object.name && prior.sourceVersion===object.source_version
        && Number(prior.sourceSize)===Number(object.metadata?.size) && IMAGE_TYPES[prior.mimeType];
      const mimeType=unchanged?prior.mimeType:await reader.inspect(object);
      if(!mimeType){counts.nonImages++;nonImages.add(`${object.bucket_id}/${object.name}`);return;}
      counts.images++;
      const meta=classifySource(object,mimeType,schools);
      if(meta.classification==='private-review') counts.privateReview++;
      append({status:'image-inventory',...meta,sourceSize:object.metadata?.size,sourcePublic:object.public});
      if(mode==='--inventory') {
        // Placeholder destination makes inventory find all consumer locations.
        inventory.push({id:object.id,school_id:meta.schoolId,logical_bucket:meta.bucket,logical_path:meta.path,
          visibility:meta.visibility,public_url:meta.visibility==='public'?`https://migration.invalid/${object.id}`:null});
      } else if(mode==='--verify') {
        const bytes=await reader.download(object,mimeType);
        try {
          const [mapped]=await sql`SELECT id FROM image_storage_objects WHERE source_object_id=${object.id}
            AND source_version=${object.source_version} AND checksum=${bytes.checksum} AND status IN ('active','verified')`;
          if(!mapped)throw Object.assign(new Error('Source image has no verified destination'),{code:'IMAGE_COPY_MISSING'});
        } finally {await bytes.dispose();}
      } else {
        const copied=await copyImage({object,meta,reader,store,registry,db:sql,apply:write,avatarStore,runId});
        counts.copied++;if(copied.status==='active')counts.activated++;
        append({status:copied.status,objectId:copied.id,schoolId:meta.schoolId,bucket:meta.bucket,path:meta.path,
          sourceObjectId:meta.sourceObjectId,checksum:meta.checksum,r2Key:copied.key});
      }
    } catch(error){report(error,{sourceObjectId:object.id,bucket:object.bucket_id,path:object.name});}
  };
  for await(const object of sourceObjects(sql,schoolId)) {
    if(options.get('--bucket') && object.bucket_id!==options.get('--bucket'))continue;
    batch.push(visit(object));if(batch.length===4){await Promise.all(batch);batch=[];}
  }
  await Promise.all(batch);
  const objects=mode==='--inventory'?inventory:await objectsForSchool(schoolId);
  if(mode==='--verify') {
    for(const row of objects) {
      if(options.get('--bucket') && row.logical_bucket!==options.get('--bucket'))continue;
      try {
        const avatar=row.logical_bucket==='avatars' && row.logical_path.match(/^([1-9]\d*)\/([a-f0-9-]{36})\.jpg$/);
        const actual=avatar && avatarStore.keyForUrl(row.public_url,row.school_id,avatar[2])
          ? imageHash(await avatarStore.read(row.public_url,row.school_id,avatar[2]))
          : await store.checksum(row.r2_key,Number(row.size_bytes));
        if(actual!==row.checksum)throw new Error('R2 verification failed');
        if(row.public_url)await verifyDelivery(row.public_url,row.checksum,Number(row.size_bytes));
      }catch(error){report(error,{objectId:row.id});}
    }
  }
  const filtered=options.get('--bucket')?objects.filter(row=>row.logical_bucket===options.get('--bucket')):objects;
  const scope={nonImages,scopeSchool:schoolId,scopeBucket:options.get('--bucket')};
  const rewriter=createReferenceRewriter(filtered,process.env.SUPABASE_URL,scope);
  if(write && (counts.failed || counts.conflicted)) throw new Error('Copy failures must be resolved before application reference changes');
  if(write) {
    await migrateImageReferences({db:sql,catalog,rewriter,schoolId,apply:false,runId,counts,append,report});
    counts.plannedReferences=counts.references;counts.references=0;
    if(rewriter.unresolved.size) {
      counts.unresolved=rewriter.unresolved.size;
      for(const location of rewriter.unresolvedLocations.values())append({status:'unresolved-reference',...location});
      throw new Error('Unresolved image consumers must be reviewed before reference cutover');
    }
  }
  if(mode!=='--copy-only') await migrateImageReferences({db:sql,catalog,rewriter,schoolId,apply:write,runId,counts,append,report});
  counts.unresolved=rewriter.unresolved.size;
  for(const location of rewriter.unresolvedLocations.values())append({status:'unresolved-reference',...location});
  if(write) {
    // A fresh pass sees both changes from this command and concurrent writers.
    const audit=createReferenceRewriter(await objectsForSchool(schoolId),process.env.SUPABASE_URL,scope);
    const before=counts.references;await migrateImageReferences({db:sql,catalog,rewriter:audit,schoolId,apply:false,runId,counts,append,report});
    const remaining=counts.references-before;counts.references=before;counts.remainingReferences=remaining;
    counts.unresolved+=audit.unresolved.size;
    for(const location of audit.unresolvedLocations.values())append({status:'unresolved-reference',...location});
    if(remaining)counts.conflicted+=remaining;
  }
  append({status:'finished',...counts});
}

try{await main();}catch(error){
  counts.failed++;console.error(error.message);process.exitCode=1;
  if(manifest)append({status:'aborted',code:error.code||'MIGRATION_ABORTED',...counts});
}
finally{
  if(!options.has('--help'))console.log(JSON.stringify({runId,final:true,...counts}));
  await sql.end({timeout:5});if(counts.failed||counts.conflicted||counts.unresolved)process.exitCode=1;
}
