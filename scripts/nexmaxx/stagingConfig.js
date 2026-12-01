import fs from 'node:fs';
import { parse } from 'dotenv';
import { databaseIdentity } from '../../jobs/backup/src/restoreTargetGuard.js';

export function validateStagingConfig(config, productionUrl) {
  if (config.NEXMAXX_ENVIRONMENT!=='staging') throw new Error('NEXMAXX_ENVIRONMENT must be staging');
  const identity=databaseIdentity(config.NEXMAXX_STAGING_DATABASE_URL);
  if (!config.NEXMAXX_STAGING_PROJECT_REF || identity.project!==config.NEXMAXX_STAGING_PROJECT_REF) {
    throw new Error('Staging connection must identify the explicitly configured separate Supabase project');
  }
  if (productionUrl) {
    const production=databaseIdentity(productionUrl);
    if (identity.physical===production.physical || identity.project===production.project) throw new Error('Staging target matches the configured production project');
  }
  return config;
}
export function loadStagingConfig(envFile) {
  if (!envFile) throw new Error('Pass the staging env-file path; the default backend .env is never used as staging');
  const config=parse(fs.readFileSync(envFile));
  const productionFile=new URL('../../.env',import.meta.url);
  const production=fs.existsSync(productionFile) ? parse(fs.readFileSync(productionFile)) : {};
  return validateStagingConfig(config,production.DATABASE_URL_DIRECT || production.DATABASE_URL);
}
export async function assertStagingMarker(sql,config) {
  const [marker]=await sql`SELECT environment,project_ref FROM public.platform_environment_identity WHERE singleton=true`;
  if (marker?.environment!=='staging' || marker.project_ref!==config.NEXMAXX_STAGING_PROJECT_REF) {
    throw new Error('Database environment marker does not match the staging project');
  }
}
