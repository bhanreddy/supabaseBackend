import {spawn} from 'node:child_process';
const blocked='postgresql://isolated:isolated@127.0.0.1:1/schoolims_test_disabled';
const env={...process.env,DATABASE_URL:blocked,DATABASE_URL_DIRECT:blocked,SCHOOL_DATABASE_URL:blocked,NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null'};
for(const key of Object.keys(env))if(key.startsWith('R2_')||key==='PAPERFORGE_IMPORT_DATABASE_URL')delete env[key];
const child=spawn(process.execPath,['--experimental-test-module-mocks','--test','--test-concurrency=1','tests/paperforgeBank.test.js','tests/paperforgeBankRoutes.test.js','tests/paperforgeTemplates.test.js'],{env,stdio:'inherit'});
child.on('exit',code=>{process.exitCode=code??1;});
