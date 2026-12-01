import test from 'node:test';
import assert from 'node:assert/strict';
import { validateStagingConfig } from '../scripts/nexmaxx/stagingConfig.js';
test('staging tools reject production aliases, wrong projects and default environments',()=>{
  const production='postgres://postgres:secret@db.productionref.supabase.co/postgres';
  const staging={ NEXMAXX_ENVIRONMENT:'staging',NEXMAXX_STAGING_PROJECT_REF:'stagingref',NEXMAXX_STAGING_DATABASE_URL:'postgres://postgres:secret@db.stagingref.supabase.co/postgres' };
  assert.doesNotThrow(()=>validateStagingConfig(staging,production));
  assert.throws(()=>validateStagingConfig({ ...staging,NEXMAXX_ENVIRONMENT:'production' },production),/must be staging/);
  assert.throws(()=>validateStagingConfig({ ...staging,NEXMAXX_STAGING_PROJECT_REF:'wrong' },production),/explicitly configured/);
  assert.throws(()=>validateStagingConfig({ ...staging,NEXMAXX_STAGING_PROJECT_REF:'productionref',NEXMAXX_STAGING_DATABASE_URL:'postgres://postgres.productionref:other@aws-0-region.pooler.supabase.com/postgres' },production),/matches.*production/);
});
