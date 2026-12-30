import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import postgres from 'postgres';
import { createClassroomService } from '../services/curriculum/textbookClassroom.js';
import { weekFixture } from './support/weekFixture.js';
import { rescueFixture, wrong } from './support/rescueFixture.js';

// Explicit, local-only opt-in. Never use the application URL or an existing school
// database. PGlite cannot reproduce multiple independent Postgres transactions.
const socket=process.env.NEXMAXX_TEST_PG_SOCKET;
const optionsForTest={skip:socket ? false : 'Requires an isolated local NEXMAXX_TEST_PG_SOCKET'};
async function isolatedDatabase(t) {
  const port=Number(socket.match(/\/\.s\.PGSQL\.(\d+)$/)?.[1]);
  assert.ok(isAbsolute(socket) && port>0 && port<65536 && (await stat(socket)).isSocket());
  const database='nxrescue_'+randomUUID().replaceAll('-','')+'_test';
  const options={path:socket,user:'nxpilot',onnotice:()=>{},ssl:false};
  const root=postgres({...options,database:'postgres',max:1});
  let single,pool,created=false;
  const flag=process.env.NEXMAXX_MISSED_LESSON_RESCUE_ENABLED;
  t.after(async()=>{
    if (flag===undefined) delete process.env.NEXMAXX_MISSED_LESSON_RESCUE_ENABLED;
    else process.env.NEXMAXX_MISSED_LESSON_RESCUE_ENABLED=flag;
    try {
      await pool?.end();
      await single?.end();
      if (created) await root.unsafe('DROP DATABASE '+database);
    } finally { await root.end(); }
  });
  await root.unsafe('CREATE DATABASE '+database);
  created=true;
  single=new pg.Client({host:dirname(socket),port,database,user:options.user,ssl:false});
  await single.connect();
  pool=postgres({...options,database,max:6,prepare:false});
  process.env.NEXMAXX_MISSED_LESSON_RESCUE_ENABLED='true';
  return {pool,database:{exec:sql=>single.query(sql),query:(sql,args)=>single.query(sql,args)}};
}
test('concurrent rescue decisions and corrections serialize on a real PostgreSQL server',optionsForTest,async t=>{
  const {pool,database}=await isolatedDatabase(t);
  const {actor,scope,clock,ids,command}=await rescueFixture(database);
  const service=createClassroomService(pool,clock);
  const get=async(i=0)=>(await service.rescues(actor,scope)).items.find(it=>it.enrollmentId===ids[i]);
  const send=(item,action,data)=>service.rescueAction(actor,command(item,action,data));
  async function race(item,action,data) {
    const results=await Promise.allSettled([send(item,action,data),send(item,action,data)]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.find(r=>r.status==='rejected').reason.code,'RESCUE_CHANGED');
  }
  await race(await get(),'confirm');
  await send(await get(),'check',wrong);
  const item=await get();
  await race(item,'approve',{practice:item.practice});
  for (const i of [1,2,3]) {
    await send(await get(i),'confirm');
    await send(await get(i),'check',wrong);
    const draft=await get(i);
    const [decision,correction]=await Promise.allSettled([send(draft,'approve',{practice:draft.practice}),
      pool`UPDATE daily_attendance SET morning_status='present' WHERE student_enrollment_id=${ids[i]}`]);
    assert.equal(correction.status,'fulfilled');
    if (decision.status==='rejected') assert.equal(decision.reason.code,'RESCUE_CHANGED');
    const [row]=await pool`SELECT state FROM textbook_lesson_rescues WHERE enrollment_id=${ids[i]}`;
    assert.equal(row.state,decision.status==='fulfilled' ? 'review':'cancelled');
  }
  const [snapshot]=await pool`SELECT count(*) AS total FROM textbook_lesson_rescues WHERE state='approved'`;
  assert.equal(Number(snapshot.total),1);
});

test('simultaneous week submissions and principal decisions preserve one revision in PostgreSQL',optionsForTest,async t=>{
  const {pool,database}=await isolatedDatabase(t);
  for (const key of ['NEXMAXX_WEEK_CHECK_ENABLED','NEXMAXX_CLASS_VOTE_ENABLED']) {
    const original=process.env[key];
    process.env[key]='true';
    t.after(()=>{if (original===undefined) delete process.env[key];else process.env[key]=original;});
  }
  const f=await weekFixture(4,database);
  const service=createClassroomService(pool,f.clock);
  const race=async fn=>{
    const results=await Promise.allSettled([fn(),fn()]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(results));
    assert.ok([409,503].includes(results.find(r=>r.status==='rejected').reason.statusCode));
  };
  for (const input of f.open) {
    const check=await service.openWeek(f.actor,input);
    await race(()=>service.reviewWeek(f.actor,f.answer(input,check)));
  }
  const report=await service.pilot(f.manager,f.scope);
  const review=report.groups[0].review;
  assert.equal(review.validSections,2);
  await race(()=>service.decidePilot(f.manager,f.decision(review)));
  assert.equal((await service.pilot(f.manager,f.scope)).groups[0].review.revision,1);
  assert.equal((await pool`SELECT * FROM class_vote_week_reviews`).length,2);
});
