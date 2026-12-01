import dns from 'node:dns';
import postgres from 'postgres';
import { loadStagingConfig,assertStagingMarker } from './stagingConfig.js';

import { authoringMigrationFiles as files } from './migrationRegistry.js';
import { applyRegisteredMigrations, verifyAuthoringCatalog } from './migrationPipeline.js';
async function main() {
  const config=loadStagingConfig(process.argv[2]);
  dns.setDefaultResultOrder('ipv4first');
  const sql=postgres(config.NEXMAXX_STAGING_DATABASE_URL,{ ssl:'verify-full',max:1,prepare:false,connect_timeout:10 });
  try {
    await assertStagingMarker(sql,config);
    const prerequisites=await sql`SELECT to_regclass('public.curriculum_master_chapters') AS chapters,to_regclass('public.internal_users') AS authors,to_regclass('public.schema_migrations') AS register`;
    if (!prerequisites[0].chapters || !prerequisites[0].authors || !prerequisites[0].register) throw new Error('Staging v454/workforce schema and migration register are required');
    const applied=await sql`SELECT filename FROM public.schema_migrations WHERE filename=ANY(${files}::text[])`;
    console.log(JSON.stringify({ environment:'staging',pending:files.filter(file=>!applied.some(row=>row.filename===file)),applied:applied.map(row=>row.filename) }));
    if (!process.argv.includes('--apply')) return;
    await applyRegisteredMigrations(sql,files);
    await verifyAuthoringCatalog(sql);
    console.log('Staging migrations applied and registered atomically');
  } finally { await sql.end({ timeout:5 }); }
}
main().catch(error=>{ console.error(error.code ? `Staging migration failed (${error.code})` : error.message);process.exitCode=1; });
