import postgres from 'postgres';
import {migrationSource,applyRegisteredMigrations} from './nexmaxx/migrationPipeline.js';
const filename='20261116_question_bank_bundle.sql',source=migrationSource(filename);
const plan={owner:'SchoolIMS-Backend',filename,checksum:source.checksum,prerequisites:['20260930_nexmaxx_resource_revisions.sql','20260925_v460_assessment_pipeline_core.sql','existing curriculum authoring migration registry'],
  environmentVariables:['QUESTION_BANK_MIGRATION_DATABASE_URL','NEXMAXX_ENVIRONMENT'],writes:process.argv.includes('--apply')};
if(!process.argv.includes('--apply'))console.log(JSON.stringify(plan,null,2));
else{
  const scope=process.env.NEXMAXX_ENVIRONMENT,target=process.env.QUESTION_BANK_MIGRATION_DATABASE_URL;
  if(!target||!['staging','restore','production'].includes(scope)||scope==='production'&&!process.argv.includes('--production-authorized'))throw new Error('Use an explicit migration URL/environment; production also requires separately authorized --production-authorized');
  const url=new URL(target),expected=process.argv.find(v=>v.startsWith('--expected-database='))?.split('=').slice(1).join('=');
  if(!expected||decodeURIComponent(url.pathname.slice(1))!==expected)throw new Error('Provide --expected-database matching the reviewed target database name');
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname),db=postgres(target,{ssl:local?false:'require',prepare:false,max:1,connect_timeout:10});
  try{
    const [tables]=await db`SELECT to_regclass('public.curriculum_asset_revisions') AS assets,to_regclass('public.question_bank_items') AS questions,to_regclass('public.assessment_question_snapshots') AS snapshots`;
    if(!tables.assets||!tables.questions||!tables.snapshots)throw new Error('Apply and verify the listed authoring/assessment prerequisites first');
    const [duplicates]=await db`SELECT count(*)::int AS duplicate_scopes FROM(SELECT school_id,code FROM public.question_bank_items WHERE code IS NOT NULL GROUP BY school_id,code HAVING count(*)>1) d`;
    await applyRegisteredMigrations(db,[filename]);console.log(JSON.stringify({...plan,applied:true,legacyDuplicateCodeScopes:duplicates.duplicate_scopes,legacyCodeUniquenessChanged:false}));
  }finally{await db.end();}
}
