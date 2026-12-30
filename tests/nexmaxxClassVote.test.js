import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { classVoteFixture, voteRequest } from './support/classVoteFixture.js';
import { confirmBody } from './support/classroomFixture.js';
import { createTextbookClassroomRouter } from '../routes/textbookClassroomRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { createClassroomService } from '../services/curriculum/textbookClassroom.js';

const previous=process.env.NEXMAXX_CLASS_VOTE_ENABLED;
before(()=>{ process.env.NEXMAXX_CLASS_VOTE_ENABLED='true'; });
after(()=>{ if (previous===undefined) delete process.env.NEXMAXX_CLASS_VOTE_ENABLED;
  else process.env.NEXMAXX_CLASS_VOTE_ENABLED=previous; });

test('Page Replay compares the same pupils, distinguishes incomplete from incorrect, and counts only reviewed evidence',async t=>{
  const {db,actor,service,request,sql}=await classVoteFixture();
  t.after(()=>db.close());
  const pack=await service.download(actor,request);
  assert.equal(pack.roster.length,32);
  const confirmed=await service.confirm(actor,confirmBody(pack));
  const body=voteRequest(pack,confirmed.eventId);
  const query={deliveryId:confirmed.deliveryId};
  assert.deepEqual(await service.replay(actor,query),{review:null});
  const receipt=await service.vote(actor,body);
  const s=receipt.summary;
  assert.deepEqual([s.enrolled,s.present,s.first.answered,s.fresh.answered,s.matched,s.incomplete,s.absent],[32,30,28,26,26,4,2]);
  assert.deepEqual([s.bothRight,s.improved,s.regressed,s.bothWrong,s.firstCorrect,s.freshCorrect,s.missedFresh],[16,6,1,3,17,22,4]);
  assert.equal(s.first.B,11);
  assert.equal(s.fresh.unread,1);
  assert.equal(s.independentPairs,26);
  assert.equal(s.skillTitle,'Two-digit regrouping');
  const rows=await sql`SELECT * FROM class_vote_responses`;
  assert.equal(rows.length,64);
  assert.equal(rows.filter(r=>r.correct!==null).length,54);
  assert.equal(rows.filter(r=>r.correct===false).length,15);
  assert.ok(rows.every(r=>r.source==='manual' && r.competency_id===pack.vote.first.skillId));
  assert.equal(rows.filter(r=>r.response==='absent' && r.correct===null).length,4);
  for (let i=0;i<2;i++) assert.deepEqual(await service.vote(actor,body),receipt);
  const edited=structuredClone(body);
  edited.eventId=crypto.randomUUID();
  edited.responses[22].fresh.value='C';
  edited.responses[22].fresh.help='assisted';
  await assert.rejects(service.vote(actor,edited),{code:'VOTE_CHANGED'});
  edited.baseRevision=1;
  const revised=await service.vote(actor,edited);
  assert.equal(revised.revision,2);
  assert.equal(revised.summary.freshCorrect,23);
  assert.equal(revised.summary.independentPairs,25);
  assert.deepEqual(await service.vote(actor,body),receipt);
  await assert.rejects(service.vote(actor,{...body,discussion:'compare'}),{code:'VOTE_CHANGED'});
  assert.equal((await sql`SELECT * FROM class_vote_responses`).length,64);
  const history=await sql`SELECT responses FROM class_vote_reviews ORDER BY revision`;
  assert.deepEqual(history.map(r=>r.responses[22].fresh.value),['A','C']);
  await assert.rejects(async()=>sql`DELETE FROM class_vote_reviews`,{code:'55000'});
  const manager={...actor,roles:['principal'],internal_id:crypto.randomUUID()};
  const replay=await service.replay(manager,query);
  assert.equal(replay.review.summary.freshCorrect,23);
  assert.equal(replay.canEdit,false);
  assert.doesNotMatch(JSON.stringify(replay),/Pupil|Sample pupil|enrollmentId|displayName|rollNumber/);
  await assert.rejects(service.replay(manager,{...query,detail:'1'}),{statusCode:403});
  const detail=await service.replay(actor,{...query,detail:'1'});
  assert.equal(detail.detail.roster.length,32);
  assert.equal(detail.detail.responses[22].fresh.help,'assisted');
  assert.deepEqual(detail.detail.outcomes[pack.roster[16].enrollmentId],{first:false,fresh:true});
  assert.equal(detail.detail.outcomes[pack.roster[22].enrollmentId].fresh,true);
  assert.equal(detail.detail.outcomes[pack.roster[27].enrollmentId].fresh,null);
});

test('strict HTTP boundary, pilot gates, teacher ownership, roster and question checks',async t=>{
  const {db,sql,actor,service,request}=await classVoteFixture(4);
  t.after(()=>db.close());
  let user=actor, delegated=false;
  const app=express();
  app.use(express.json(),(req,res,next)=>{req.user=user; if (delegated) req.staffPortalAccess={target_user_id:user.internal_id}; next();},curriculumTenantGuard,
    createTextbookClassroomRouter(sql,{enabled:()=>true}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url=`http://127.0.0.1:${server.address().port}/class-votes`;
  async function call(status,body,query='') {
    const r=await fetch(url+query,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
    const payload=await r.json();
    assert.equal(r.status,status,JSON.stringify(payload));
    return payload.data;
  }
  const pack=await service.download(actor,request);
  const event=confirmBody(pack);
  const body=voteRequest(pack,event.eventId);
  await call(403,body);
  const delivery=await service.confirm(actor,event);
  const q='?deliveryId='+delivery.deliveryId;
  process.env.NEXMAXX_CLASS_VOTE_ENABLED='false';
  try {
    await call(404,body);
    assert.equal((await service.download(actor,request)).vote,undefined);
  } finally { process.env.NEXMAXX_CLASS_VOTE_ENABLED='true'; }
  for(const patch of [{reviewed:false},{teacherId:crypto.randomUUID()},{image:'x'},{source:'camera'},
    {responses:[]},{responses:[body.responses[0],body.responses[0]]}]) await call(422,{...body,...patch});
  for(const patch of [{correct:true},{value:'E'},{value:'unread'},{value:'absent',help:null},{help:null}]) {
    const bad=structuredClone(body);
    Object.assign(bad.responses[0].first,patch);
    await call(422,bad);
  }
  const wrong=structuredClone(body);
  wrong.responses[0].enrollmentId=crypto.randomUUID();
  await call(409,wrong);
  await call(409,{...body,responses:body.responses.slice(1)});
  await call(409,{...body,itemDigest:'0'.repeat(64)});
  await call(409,{...body,reviewedAt:'2024-01-01T01:00:00.000Z'});
  for(const patch of [{roles:['parent']},{person_id:crypto.randomUUID()},{internal_id:crypto.randomUUID()},{permissions:[]}]) {
    user={...actor,...patch};
    await call(403,body);
    await call(403,null,q+'&detail=1');
  }
  user=actor;
  delegated=true;
  await call(403,body);
  await call(403,null,q+'&detail=1');
  delegated=false;
  user={...actor,schoolId:2};
  await call(404,body);
  await call(404,null,q);
  user={...actor,roles:['admin']};
  await call(403,body);
  await call(403,null,q+'&detail=1');
  user=actor;
  assert.equal((await call(200,null,q)).review,null);
  const saved=await call(200,body);
  assert.deepEqual(await call(200,body),saved);
  assert.equal((await call(200,null,q)).review.revision,1);
});

test('partial deliveries, expired grants, changed enrollment and interrupted batch never create partial evidence',async t=>{
  const f=await classVoteFixture(3);
  const {db,sql,actor,service,request}=f;
  t.after(()=>db.close());
  const pack=await service.download(actor,request), event=confirmBody(pack);
  const receipt=await service.confirm(actor,event);
  const body=voteRequest(pack,receipt.eventId);
  const later=days=>createClassroomService(sql,()=>new Date(Date.now()+days*86400000));
  await assert.rejects(later(8).vote(actor,body),{code:'VOTE_CHANGED'});
  await sql`UPDATE student_enrollments SET status='inactive' WHERE id=${pack.roster[0].enrollmentId}`;
  await assert.rejects(service.vote(actor,body),{code:'VOTE_ROSTER_CHANGED'});
  await sql`UPDATE student_enrollments SET status='active' WHERE id=${pack.roster[0].enrollmentId}`;
  await sql`ALTER TABLE class_vote_responses ADD CONSTRAINT test_fault CHECK (round <> 'fresh')`;
  await assert.rejects(service.vote(actor,body),{code:'23514'});
  assert.equal((await sql`SELECT * FROM class_vote_reviews`).length,0);
  assert.equal((await sql`SELECT * FROM class_vote_responses`).length,0);
  await sql`ALTER TABLE class_vote_responses DROP CONSTRAINT test_fault`;
  assert.equal((await later(1).vote(actor,body)).summary.matched,3);
});

test('a delivery of just one activity cannot attest a two-item vote',async t=>{
  const {db,service,request,actor}=await classVoteFixture(2);
  t.after(()=>db.close());
  const pack=await service.download(actor,request),event=confirmBody(pack);
  event.activities.pop();
  const receipt=await service.confirm(actor,event);
  await assert.rejects(service.vote(actor,voteRequest(pack,receipt.eventId)),{code:'VOTE_CHANGED'});
});

test('disjoint answers cannot manufacture a matched comparison, even when the raw totals agree',async t=>{
  const {db,service,request,actor}=await classVoteFixture(2);
  t.after(()=>db.close());
  const pack=await service.download(actor,request);
  const receipt=await service.confirm(actor,confirmBody(pack));
  const body=voteRequest(pack,receipt.eventId);
  Object.assign(body.responses[0].first,{value:'unread',help:null});
  Object.assign(body.responses[1].fresh,{value:'unanswered',help:null});
  const {summary}=await service.vote(actor,body);
  assert.equal(summary.first.correct,1);
  assert.equal(summary.fresh.correct,1);
  assert.equal(summary.incomplete,2);
  assert.deepEqual([summary.matched,summary.firstCorrect,summary.freshCorrect,summary.bothWrong],[0,0,0,0]);
});
