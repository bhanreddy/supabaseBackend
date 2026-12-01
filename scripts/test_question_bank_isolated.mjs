import {spawn} from 'node:child_process';
import {readdirSync} from 'node:fs';
const disabled='postgresql://isolated:isolated@127.0.0.1:1/schoolims_test_disabled';
const env={...process.env,DATABASE_URL:disabled,DATABASE_URL_DIRECT:disabled,SCHOOL_DATABASE_URL:disabled,NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null',
  SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_ANON_KEY:'isolated-test-anon',SUPABASE_SERVICE_ROLE_KEY:'isolated-test-service',SUPERADMIN_JWT_SECRET:'isolated-test-workforce-secret-32-characters'};
delete env.SCHOOLIMS_ISOLATED_TEST_DATABASE_URL;
for(const key of Object.keys(env))if(/^R2_/.test(key))delete env[key];
const files=[...readdirSync('tests/questionBank').filter(name=>name.endsWith('.test.js')).map(name=>'tests/questionBank/'+name),'tests/chapterFrameworkSchema.test.js','tests/contentDocumentRevisions.test.js','tests/bookRevisions.test.js','tests/assignmentOutbox.test.js','tests/resourceRevisions.test.js','tests/platformAuthorAuth.test.js','tests/curriculumTenantScope.test.js','tests/assetRecovery.test.js'];
const child=spawn(process.execPath,['--experimental-test-module-mocks','--test','--test-concurrency=1',...files],{env,stdio:'inherit'});child.on('exit',code=>{process.exitCode=code??1;});
