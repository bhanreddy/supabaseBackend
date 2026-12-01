// Deliberately bounded: never run the repository's legacy remote-DB test sweep.
import {spawn} from 'node:child_process';
const disabled='postgresql://isolated:isolated@127.0.0.1:1/schoolims_test_disabled_test';
const env={...process.env,NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null',
  DATABASE_URL:disabled,DATABASE_URL_DIRECT:disabled,SCHOOL_DATABASE_URL:disabled,
  SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_ANON_KEY:'isolated-test-anon',SUPABASE_SERVICE_ROLE_KEY:'isolated-test-service',
  SUPERADMIN_JWT_SECRET:'isolated-test-workforce-secret-32-characters',AVATAR_STORAGE_PROVIDER:'supabase',
  NEXMAXX_OUTBOX_ENABLED:'false',NEXMAXX_ASSET_RECOVERY_ENABLED:'false',NEXMAXX_QUESTION_BANK_ENABLED:'false',FLUENCY_RETENTION_ENABLED:'false'};
for(const key of Object.keys(env))if(/^(R2_|FIREBASE_)/.test(key)||/_TEST_DATABASE_URL$/.test(key)||key==='SCHOOLIMS_ISOLATED_TEST_DATABASE_URL')delete env[key];
const files=[
  'tests/backendMergeResolver.test.js','tests/examIntelligence.test.js','tests/studentAttendanceCalendar.test.js',
  'tests/feeCollectionAccess.test.js','services/transportApproachingNotification.test.js',
  'services/calendarCancellationNotification.test.js','services/diaryDigestSchedule.test.js','services/transportGpsFilter.test.js',
];
const child=spawn(process.execPath,['--experimental-test-module-mocks','--test','--test-concurrency=1',...files],{env,stdio:'inherit'});
child.on('error',error=>{console.error(error.message);process.exitCode=1;});
child.on('exit',code=>{process.exitCode=code??1;});
