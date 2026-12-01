import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedTestDatabaseUrl} from '../support/isolatedDatabaseGuard.js';
test('legacy integration tests cannot inherit .env targets or use remote/non-test database names',()=>{
  assert.equal(isolatedTestDatabaseUrl({DATABASE_URL:'postgresql://secret@production.invalid/postgres'}),null);
  for(const target of ['postgresql://a@production.invalid/schoolims_test','postgresql://a@127.0.0.1/postgres','http://127.0.0.1/schoolims_test','postgresql://a@127.0.0.1/schoolims_test?host=remote.invalid'])assert.throws(()=>isolatedTestDatabaseUrl({SCHOOLIMS_ISOLATED_TEST_DATABASE_URL:target}),/loopback PostgreSQL/);
  const env={SCHOOLIMS_ISOLATED_TEST_DATABASE_URL:'postgresql://a@127.0.0.1/schoolims_test_qbank',DATABASE_URL_DIRECT:'postgresql://remote.invalid/postgres',R2_SECRET_ACCESS_KEY:'must-remove'};assert.equal(isolatedTestDatabaseUrl(env),env.SCHOOLIMS_ISOLATED_TEST_DATABASE_URL);assert.equal(env.DATABASE_URL,env.SCHOOLIMS_ISOLATED_TEST_DATABASE_URL);
  assert.equal(env.DATABASE_URL_DIRECT,env.DATABASE_URL);assert.equal(env.SCHOOL_DATABASE_URL,env.DATABASE_URL);assert.equal(env.SUPABASE_URL,'http://127.0.0.1:1');assert.equal(env.R2_SECRET_ACCESS_KEY,undefined);assert.equal(env.DOTENV_CONFIG_PATH,'/dev/null');
});
