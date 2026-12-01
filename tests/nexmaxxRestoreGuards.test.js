import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { assertRestoreTarget } from '../jobs/backup/src/restoreTargetGuard.js';
import { executePgRestore } from '../jobs/backup/src/restoreValidator.js';

test('restore refuses identical targets, Supabase host aliases and missing disposable acknowledgement',()=>{
  const direct='postgres://postgres:secret@db.projectref.supabase.co:5432/postgres';
  const alias='postgres://postgres.projectref:changed@aws-0-region.pooler.supabase.com:6543/postgres';
  assert.throws(()=>assertRestoreTarget(direct,alias,true),/same database/);
  assert.throws(()=>assertRestoreTarget(direct,direct.replace('secret','another'),true),/same database/);
  assert.throws(()=>assertRestoreTarget(direct,'postgres://postgres:secret@restore.example.test/rehearsal',false),/DISPOSABLE/);
  assert.doesNotThrow(()=>assertRestoreTarget(direct,'postgres://postgres:secret@restore.example.test/rehearsal',true));
});

test('pg_restore exit 1 or termination is failure; only exit 0 is success',async()=>{
  const fakeSpawn=(code,signal)=>()=>{
    const child=new EventEmitter();child.stderr=new EventEmitter();
    queueMicrotask(()=>child.emit('close',code,signal));return child;
  };
  const params={ targetDatabaseUrl:'postgres://postgres:secret@restore.example.test/rehearsal',dumpFilePath:'/tmp/test.dump' };
  await assert.rejects(executePgRestore({ ...params,spawnImpl:fakeSpawn(1) }),/exit code 1/);
  await assert.rejects(executePgRestore({ ...params,spawnImpl:fakeSpawn(null,'SIGTERM') }),/SIGTERM/);
  assert.equal((await executePgRestore({ ...params,spawnImpl:fakeSpawn(0) })).exitCode,0);
});
