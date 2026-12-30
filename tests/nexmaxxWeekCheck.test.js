import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createTextbookClassroomRouter } from '../routes/textbookClassroomRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { weekFixture } from './support/weekFixture.js';
import { weekReview,decisionBody } from '../services/curriculum/weekCheck.js';

const flags=['NEXMAXX_CLASS_VOTE_ENABLED','NEXMAXX_WEEK_CHECK_ENABLED'];
const old=flags.map(k=>process.env[k]);
for (const key of flags) process.env[key]='true';
after(()=>flags.forEach((key,i)=>{if (old[i]===undefined) delete process.env[key];else process.env[key]=old[i];}));
const changed={code:'WEEK_CHECK_CHANGED'};
const denied={statusCode:403};
const first=r=>r.groups[0].sections[0].lessons[0].week;

test('only the original teacher on day seven can open the unseen item, then retry a delayed sync',async t=>{
  const f=await weekFixture();
  t.after(()=>f.db.close());
  const {actor,service,open,scope,manager}=f;
  f.setDay(6);
  const early=await f.report();
  assert.equal(first(early).status,'scheduled');
  assert.doesNotMatch(JSON.stringify(early),/74 − 46|deliveryId|enrollmentId|Sample pupil/);
  await assert.rejects(service.openWeek(actor,open[0]),changed);
  f.setDay(7);
  for (const u of [manager,{...actor,internal_id:crypto.randomUUID()},{...actor,permissions:[]}])
    await assert.rejects(service.openWeek(u,open[0]),denied);
  await assert.rejects(service.openWeek(actor,{...open[0],...f.second}),denied);
  const d=first(await service.pilot(actor,scope));
  assert.equal(d.deliveryId,open[0].deliveryId);
  const ticket=await service.openWeek(actor,open[0]);
  assert.equal(ticket.question,'74 − 46');
  assert.equal(ticket.roster.length,32);
  assert.deepEqual(await service.openWeek(actor,open[0]),ticket);
  const body=f.answer(open[0],ticket);
  assert.ok(weekReview.safeParse(body).success);
  for (const patch of [{reviewed:false},{unseen:undefined},{score:10},{photo:'x'},{responses:[body.responses[0],body.responses[0]]},
    {responses:[{...body.responses[0],value:100}]}]) assert.ok(!weekReview.safeParse({...body,...patch}).success);
  await assert.rejects(service.reviewWeek(actor,{...body,responses:body.responses.slice(1)}),changed);
  f.setDay(8);
  assert.equal(first(await f.report()).status,'missed');
  await assert.rejects(service.openWeek(actor,open[1]),changed);
  await assert.rejects(service.reviewWeek(actor,{...body,reviewedAt:f.clock().toISOString()}),changed);
  const receipt=await service.reviewWeek(actor,body);
  assert.deepEqual([receipt.summary.matched,receipt.summary.firstCorrect,receipt.summary.freshCorrect,
    receipt.summary.weekCorrect,receipt.summary.missing,receipt.summary.remainingWrong,receipt.summary.stillWrong,
    receipt.summary.newErrors],[26,17,22,20,6,6,4,2]);
  const query={deliveryId:open[0].deliveryId,detail:'1'};
  const replay=await service.replay(actor,query);
  assert.equal(replay.detail.week[body.responses[0].enrollmentId].correct,true);
  assert.equal(replay.detail.week[body.responses[20].enrollmentId].correct,false);
  assert.equal(replay.detail.week[body.responses[26].enrollmentId].correct,null);
  await assert.rejects(service.replay(manager,query),denied);
  assert.equal((await service.replay(actor,{deliveryId:query.deliveryId})).detail,undefined);
  f.setDay(16);
  for(let i=0;i<2;i++) assert.deepEqual(await service.reviewWeek(actor,body),receipt);
  await assert.rejects(service.reviewWeek(actor,{...body,unseen:false}),changed);
  assert.equal((await f.sql`SELECT * FROM class_vote_week_reviews`).length,1);
  const report=await f.report();
  assert.equal(first(report).status,'confirmed');
  assert.doesNotMatch(JSON.stringify(report),/74 − 46|deliveryId|enrollmentId|Sample pupil|Section B learner|responses/);
});

test('two matched sections and field assurances gate principal decisions, corrections invalidate old decisions',async t=>{
  const f=await weekFixture();
  t.after(()=>f.db.close());
  const {actor,manager,service,open,report,decision,answer}=f;
  const review=async()=>(await report()).groups[0].review;
  const decide=body=>service.decidePilot(manager,body);
  const demo=decision(await review());
  assert.ok(decisionBody.safeParse(demo).success);
  await assert.rejects(decide(demo),{code:'PILOT_INCOMPLETE'});
  await assert.rejects(service.decidePilot(actor,demo),denied);
  await assert.rejects(service.decidePilot({...manager,roles:['admin']},demo),denied);
  assert.equal((await decide({...demo,outcome:'repeat'})).revision,1);
  for (const [i,selection] of open.entries()) {
    const check=await service.openWeek(actor,selection);
    const body=answer(selection,check);
    body.responses[0].value='assisted';
    body.responses[1].value='unread';
    body.responses[2].value='unanswered';
    body.responses[3].value=0;
    const result=await service.reviewWeek(actor,body);
    assert.equal(result.summary.matched,23);
    assert.equal(result.summary.remainingWrong,7);
    assert.equal((await review()).validSections,i+1);
    if (!i) await assert.rejects(decide(decision(await review())),{code:'PILOT_INCOMPLETE'});
  }
  const expand=decision(await review());
  for (const key of Object.keys(expand.checks))
    await assert.rejects(decide({...expand,checks:{...expand.checks,[key]:false}}),{code:'PILOT_INCOMPLETE'});
  const done=await decide(expand);
  assert.equal(done.outcome,'expand');
  assert.deepEqual(await decide(expand),done);
  assert.equal((await review()).stale,false);
  const stale=decision(await review());
  const edit=await service.openWeek(actor,open[0]);
  assert.equal(edit.baseRevision,1);
  const revision=answer(open[0],edit);
  await service.reviewWeek(actor,{...revision,unseen:false});
  assert.equal(first(await report()).status,'incomplete');
  assert.equal((await review()).stale,true);
  await assert.rejects(decide(stale),changed);
  await assert.rejects(service.reviewWeek(actor,{...revision,eventId:crypto.randomUUID(),baseRevision:2}),changed);
  assert.equal((await decide({...decision(await review()),outcome:'stop'})).revision,3);
});

test('roster withdrawals remain missing, new pupils cannot replace them and late edits block sync',async t=>{
  const f=await weekFixture(4);
  t.after(()=>f.db.close());
  const {actor,open,service,sql}=f;
  await sql`UPDATE student_enrollments SET end_date=CURRENT_DATE+1 WHERE class_section_id=${f.scope.class_section_id} AND roll_number=2`;
  const ticket=await service.openWeek(actor,open[0]);
  assert.equal(ticket.roster.length,3);
  const body=f.answer(open[0],ticket);
  const other=await service.openWeek(actor,open[1]);
  const slipped=structuredClone(body);
  slipped.responses[0].enrollmentId=other.roster[0].enrollmentId;
  await assert.rejects(service.reviewWeek(actor,slipped),changed);
  const {summary}=await service.reviewWeek(actor,body);
  assert.equal(summary.outsideRoster,1);
  assert.equal(summary.missing,1);
  await sql`UPDATE student_enrollments SET deleted_at=now() WHERE id=${other.roster[0].enrollmentId}`;
  await assert.rejects(service.reviewWeek(actor,f.answer(open[1],other)),changed);
});

test('HTTP enforces feature switch, direct teacher or principal sessions, strict bodies and private responses',async t=>{
  const f=await weekFixture(3);
  t.after(()=>f.db.close());
  let actor=f.actor,delegated=false;
  const app=express();
  app.use(express.json(),(req,res,next)=>{req.user=actor;req.staffPortalAccess=delegated;next();},
    curriculumTenantGuard,createTextbookClassroomRouter(f.sql,{clock:f.clock,enabled:()=>true}));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const post=async(path,body,status)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/class-votes/pilot/'+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,status);
    assert.match(response.headers.get('cache-control'),/no-store/);
    return (await response.json()).data;
  };
  const input=f.open[0];
  process.env.NEXMAXX_WEEK_CHECK_ENABLED='false';
  await post('open',input,404);
  process.env.NEXMAXX_WEEK_CHECK_ENABLED='true';
  actor={...f.actor,schoolId:2};
  await post('open',input,404);
  actor=f.actor;delegated=true;
  await post('open',input,403);
  delegated=false;
  await post('open',{...input,answer:28},422);
  const check=await post('open',input,200);
  const body=f.answer(input,check);
  await post('review',{...body,correct:3},422);
  assert.equal((await post('review',body,200)).summary.matched,3);
  const repeat={...f.decision((await f.report()).groups[0].review),outcome:'repeat'};
  await post('decision',repeat,403);
  actor=f.manager;
  await post('review',body,403);
  assert.equal((await post('decision',repeat,200)).outcome,'repeat');
});

test('withdrawn timetable and false independence claims never create usable evidence',async t=>{
  const f=await weekFixture(4);
  t.after(()=>f.db.close());
  const check=await f.service.openWeek(f.actor,f.open[0]);
  const body=f.answer(f.open[0],check);
  await f.sql`UPDATE timetable_slots SET deleted_at=now() WHERE class_section_id=${f.scope.class_section_id}`;
  await assert.rejects(f.service.reviewWeek(f.actor,body),changed);
  const other=await f.service.openWeek(f.actor,f.open[1]);
  const noAnswers=f.answer(f.open[1],other);
  noAnswers.responses.forEach(a=>{a.value='assisted';});
  const result=await f.service.reviewWeek(f.actor,noAnswers);
  assert.equal(result.summary.matched,0);
  assert.equal(result.summary.wrong,0);
  assert.equal(result.summary.missing,4);
  assert.equal((await f.report()).groups[0].review.validSections,0);
});
