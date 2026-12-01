import crypto from 'node:crypto';
import {createR2ObjectStore,r2Configuration} from '../content/r2ObjectStore.js';
import {authoringError as fail} from './authoringReceipt.js';
export function backupObjectStore(env=process.env){
  return createR2ObjectStore(r2Configuration({...env,NEXMAXX_ENVIRONMENT:env.NEXMAXX_ENVIRONMENT==='restore'?env.R2_BACKUP_SOURCE_ENVIRONMENT:env.NEXMAXX_ENVIRONMENT,
    R2_ACCOUNT_ID:env.R2_BACKUP_ACCOUNT_ID,R2_ACCESS_KEY_ID:env.R2_BACKUP_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY:env.R2_BACKUP_SECRET_ACCESS_KEY,R2_BUCKET:env.R2_BACKUP_BUCKET,R2_PREFIX:env.R2_BACKUP_PREFIX}));
}
function verified(bytes,row){if(bytes.length!==row.size_bytes||crypto.createHash('sha256').update(bytes).digest('hex')!==row.checksum)throw fail(503,'BACKUP_ASSET_CHECKSUM_INVALID','Asset bytes failed checksum or length validation');}
export function createAssetRecoveryService(sql,{sourceFactory=()=>createR2ObjectStore(),backupFactory=()=>backupObjectStore()}={}){
  return {
    async cleanUncommittedAssets(){
      const store=sourceFactory(),rows=await sql`SELECT u.id,u.bucket,u.asset_id,u.revision,u.expected_checksum FROM public.curriculum_asset_uploads u
        WHERE u.status IN ('EXPIRED','REJECTED') AND u.expires_at<now()-interval '2 minutes' AND u.uncommitted_cleaned_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM public.curriculum_asset_revisions r WHERE r.asset_id=u.asset_id AND r.revision=u.revision)
        ORDER BY u.expires_at,u.id LIMIT 30`;
      for(const row of rows){if(row.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Orphan cleanup session belongs to another environment');
        await store.deleteUncommittedAsset(`${store.prefix}/assets/${row.asset_id}/v${row.revision}/${row.expected_checksum}`);
        await sql`UPDATE public.curriculum_asset_uploads SET uncommitted_cleaned_at=now() WHERE id=${row.id} AND status IN ('EXPIRED','REJECTED')`;
      }return {cleaned:rows.length};
    },
    async replicate({limit=10}={}){
      if(!Number.isSafeInteger(limit)||limit<1||limit>30)throw fail(422,'INVALID_BATCH','Bound asset replication to 1–30 revisions');
      const source=sourceFactory(),backup=backupFactory();
      if(source.endpoint===backup.endpoint&&source.physicalBucket===backup.physicalBucket)throw fail(503,'ASSET_BACKUP_NOT_ISOLATED','Asset backup requires a separate bucket');
      const rows=await sql`SELECT r.* FROM public.curriculum_asset_revisions r LEFT JOIN public.curriculum_asset_backup_receipts b ON b.asset_id=r.asset_id AND b.revision=r.revision WHERE b.asset_id IS NULL ORDER BY r.created_at,r.asset_id,r.revision LIMIT ${limit}`;
      let mirrored=0;
      for(const row of rows){
        if(row.bucket!==source.bucket||row.size_bytes>100*1024*1024)throw fail(503,'ASSET_RECOVERY_SCOPE_INVALID','Asset is outside this storage environment or configured size limit');
        const bytes=await source.read(row.storage_key,row.size_bytes);verified(bytes,row);
        const path=`${backup.prefix}/assets/${row.asset_id}/v${row.revision}/${row.checksum}`;
        await backup.putImmutable(path,bytes,row.mime_type);
        // Verify bytes from the independent copy, not only PUT metadata.
        verified(await backup.read(path,row.size_bytes),row);
        await sql`INSERT INTO public.curriculum_asset_backup_receipts(asset_id,revision,checksum,backup_bucket,backup_path,size_bytes)
          VALUES(${row.asset_id},${row.revision},${row.checksum},${backup.bucket},${path},${row.size_bytes}) ON CONFLICT(asset_id,revision) DO NOTHING`;
        mirrored++;
      }
      return {mirrored};
    },
    async restoreBatch({afterAssetId=null,afterRevision=0,limit=10}={}){
      if(!Number.isSafeInteger(limit)||limit<1||limit>30)throw fail(422,'INVALID_BATCH','Bound restore batches to 1–30 revisions');
      // The CLI must first validate the disposable database identity and marker.
      const [marker]=await sql`SELECT environment FROM public.curriculum_restore_identity WHERE singleton=true`;
      if(marker?.environment!=='restore')throw fail(403,'RESTORE_ENVIRONMENT_REQUIRED','Asset restore requires the disposable restore database marker');
      const destination=sourceFactory(),backup=backupFactory();
      if(!destination.physicalPrefix?.startsWith('restore/'))throw fail(403,'RESTORE_STORAGE_REQUIRED','Restore objects only into an isolated restore prefix');
      const rows=await sql`SELECT r.*,b.backup_bucket,b.backup_path FROM public.curriculum_asset_revisions r LEFT JOIN public.curriculum_asset_backup_receipts b ON b.asset_id=r.asset_id AND b.revision=r.revision
        WHERE (${afterAssetId}::uuid IS NULL OR (r.asset_id,r.revision)>(${afterAssetId}::uuid,${afterRevision})) ORDER BY r.asset_id,r.revision LIMIT ${limit}`;
      for(const row of rows){
        if((row.backup_path&&row.backup_bucket!==backup.bucket)||row.bucket!==destination.bucket||row.size_bytes>100*1024*1024)throw fail(503,'ASSET_BACKUP_UNAVAILABLE','Restored database references an asset without a matching independent backup');
        const path=row.backup_path||`${backup.prefix}/assets/${row.asset_id}/v${row.revision}/${row.checksum}`;
        const bytes=await backup.read(path,row.size_bytes);verified(bytes,row);
        await destination.putImmutable(row.storage_key,bytes,row.mime_type);verified(await destination.read(row.storage_key,row.size_bytes),row);
      }
      const last=rows.at(-1);return {restored:rows.length,cursor:last?{afterAssetId:last.asset_id,afterRevision:last.revision}:null};
    },
    async cleanQuarantine(){
      const store=sourceFactory();
      const rows=await sql`WITH due AS(SELECT id FROM public.curriculum_asset_uploads WHERE status='UPLOADING' AND expires_at<=now() ORDER BY expires_at,id LIMIT 30 FOR UPDATE SKIP LOCKED) UPDATE public.curriculum_asset_uploads u SET status='EXPIRED' FROM due WHERE u.id=due.id RETURNING u.id`;
      const expired=await sql`SELECT id,bucket,quarantine_key FROM public.curriculum_asset_uploads WHERE status IN ('READY','EXPIRED','REJECTED') AND quarantine_cleaned_at IS NULL ORDER BY expires_at,id LIMIT 30`;
      let cleaned=0;for(const row of expired){if(row.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Cleanup session belongs to another storage environment');await store.deleteQuarantine(row.quarantine_key);await sql`UPDATE public.curriculum_asset_uploads SET quarantine_cleaned_at=now() WHERE id=${row.id}`;cleaned++;}
      return {expired:rows.length,cleaned};
    },
    async health(){const [row]=await sql`SELECT count(*)::int AS assets_unmirrored,COALESCE(EXTRACT(epoch FROM now()-min(r.created_at)),0)::float AS asset_backup_oldest_age FROM public.curriculum_asset_revisions r LEFT JOIN public.curriculum_asset_backup_receipts b ON b.asset_id=r.asset_id AND b.revision=r.revision WHERE b.asset_id IS NULL`;return row;},
  };
}
