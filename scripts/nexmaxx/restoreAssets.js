import fs from 'node:fs';
import {parse} from 'dotenv';
import postgres from 'postgres';
import {assertRestoreTarget} from '../../jobs/backup/src/restoreTargetGuard.js';
import {createAssetRecoveryService} from '../../services/curriculum/assetRecoveryService.js';
import {createR2ObjectStore,r2Configuration} from '../../services/content/r2ObjectStore.js';
import {backupObjectStore} from '../../services/curriculum/assetRecoveryService.js';

async function main(){
  if(!process.argv[2])throw new Error('Pass a private restore env-file path. Default backend configuration is never used.');
  const env=parse(fs.readFileSync(process.argv[2]));
  if(env.NEXMAXX_ENVIRONMENT!=='restore')throw new Error('Restore environment required');
  const target=assertRestoreTarget(env.NEXMAXX_SOURCE_DATABASE_URL,env.NEXMAXX_RESTORE_DATABASE_URL,env.RESTORE_TARGET_DISPOSABLE==='true');
  if(!env.NEXMAXX_RESTORE_PROJECT_REF||target.project!==env.NEXMAXX_RESTORE_PROJECT_REF)throw new Error('Restore target must match the explicitly designated disposable Supabase project');
  const destination=createR2ObjectStore(r2Configuration(env)),backup=backupObjectStore(env);
  if(destination.endpoint===backup.endpoint&&destination.physicalBucket===backup.physicalBucket)throw new Error('Restore and independent backup buckets must be separate');
  const sql=postgres(env.NEXMAXX_RESTORE_DATABASE_URL,{ssl:'verify-full',prepare:false,max:2,connect_timeout:10});
  try{
    // Keep the restored source marker intact. A separate additive marker avoids
    // relaxing the source's environment CHECK constraint during recovery.
    await sql.begin(async tx=>{
      await tx`CREATE TABLE IF NOT EXISTS public.curriculum_restore_identity(singleton boolean PRIMARY KEY CHECK(singleton),environment text NOT NULL CHECK(environment='restore'),project_ref text NOT NULL)`;
      await tx`REVOKE ALL ON public.curriculum_restore_identity FROM PUBLIC,anon,authenticated`;
      await tx`INSERT INTO public.curriculum_restore_identity(singleton,environment,project_ref) VALUES(true,'restore',${target.project}) ON CONFLICT(singleton) DO NOTHING`;
      const [marker]=await tx`SELECT project_ref FROM public.curriculum_restore_identity WHERE singleton=true`;
      if(marker?.project_ref!==target.project)throw new Error('Restore database marker names a different disposable project');
    });
    const recovery=createAssetRecoveryService(sql,{sourceFactory:()=>destination,backupFactory:()=>backup});
    const start=Date.now();let cursor={},restored=0;
    for(;;){const batch=await recovery.restoreBatch({...cursor,limit:10});restored+=batch.restored;if(!batch.restored)break;cursor=batch.cursor;}
    console.log(JSON.stringify({environment:'restore',objects_verified:restored,duration_seconds:(Date.now()-start)/1000,application_reopen:'NOT VERIFIED',database_restore:'Must be completed separately before this command'}));
  }finally{await sql.end({timeout:5});}
}
main().catch(error=>{console.error(error.code?`Asset restore failed (${error.code})`:error.message);process.exitCode=1;});
