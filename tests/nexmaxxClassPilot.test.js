import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createTextbookClassroomRouter } from '../routes/textbookClassroomRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { scanQuality, sectionReport } from '../services/curriculum/classPilot.js';
import { voteBody } from '../services/curriculum/classVote.js';
import { pilotFixture } from './support/pilotFixture.js';

const flags=['NEXMAXX_CLASS_VOTE_ENABLED','NEXMAXX_CARD_QA_ENABLED'];
const old=flags.map(key=>process.env[key]);
beforeEach(()=>{process.env[flags[0]]='true';process.env[flags[1]]='false';});
after(()=>flags.forEach((key,index)=>{
  if (old[index]===undefined) delete process.env[key]; else process.env[key]=old[index];
}));
const observe=(body,i,read,round='first')=>({enrollmentId:body.responses[i].enrollmentId,
  round,read,manual:body.responses[i][round].value});

test('A and B share the frozen unit, with separate confirmed measurements, anonymous results and idempotent retry',async t=>{
  const f=await pilotFixture();
  const {db,actor,scope,second,service,manager,sql}=f;
  t.after(()=>db.close());
  const first=await f.lesson(),other=await f.lesson(second);
  assert.ok(first.pack.pilot && other.pack.pilot);
  assert.equal(first.pack.vote.digest,other.pack.vote.digest);
  assert.equal((await service.list(actor,scope)).cardQaEnabled,false);
  process.env[flags[1]]='true';
  assert.equal((await service.list(actor,scope)).cardQaEnabled,true);
  assert.equal((await service.list(manager,scope)).cardQaEnabled,false);
  assert.deepEqual((await service.pilot(manager,scope)).groups,[]);
  const {body}=first;
  body.pilot.observations=['A','B','unread','rejected'].map((read,i)=>observe(body,i,read));
  body.pilot.observations.push({...observe(body,0,'C','fresh'),manual:'A'});
  assert.equal(voteBody.safeParse(body).success,true);
  const receipt=await service.vote(actor,body);
  for (let i=0;i<2;i++) assert.deepEqual(await service.vote(actor,body),receipt);
  const single=await service.pilot(manager,scope);
  assert.equal(single.groups[0].sections.length,1);
  assert.deepEqual(single.quality,{opportunities:5,accepted:2,misread:1,unread:1,rejected:1,changed:1,
    excluded:0,accuracy:0.5,status:'insufficient'});
  other.body.pilot.feedback='adjust';
  other.body.pilot.lessonPrepSeconds=0;
  other.body.responses[0].fresh.value='B';
  await service.vote(actor,other.body);
  const report=await service.pilot(manager,scope);
  assert.equal(report.groups.length,1);
  const group=report.groups[0];
  assert.deepEqual(group.sections.map(section=>section.name),['A','B']);
  assert.ok(group.questions.every(item=>item.version===1 && item.activityRevision===1));
  const [a,b]=group.sections.map(section=>section.lessons[0]);
  assert.deepEqual([a.matched,a.firstCorrect,a.freshCorrect,a.firstOnly,a.freshOnly,a.neither,a.incomplete,a.missedFresh],
    [26,17,22,2,0,2,4,4]);
  assert.equal(b.freshCorrect,21);
  assert.equal(b.metrics.feedback,'adjust');
  assert.equal(b.metrics.lessonPrepSeconds,0);
  assert.equal(a.metrics.firstMs,100);
  assert.equal((await service.pilot(actor,scope)).groups[0].sections.length,1);
  assert.doesNotMatch(JSON.stringify(report),/Sample pupil|Pupil 2|Section B learner|enrollmentId|displayName|observations|rollNumber|capturedAt/);
  const correction={...structuredClone(body),eventId:crypto.randomUUID(),baseRevision:1};
  await assert.rejects(service.vote(actor,correction),{code:'INVALID_PILOT'});
  delete correction.pilot;
  correction.responses[0].first.value='B';
  await service.vote(actor,correction);
  const latest=await service.pilot(manager,scope);
  assert.equal(latest.groups[0].sections[0].lessons[0].metrics.corrections,1);
  assert.equal(latest.groups[0].sections[0].lessons[0].firstCorrect,16);
  assert.equal(latest.quality.excluded,5);
  assert.equal(latest.quality.accuracy,null);
  assert.equal((await sql`SELECT * FROM class_vote_responses`).length,128);
  assert.equal((await sql`SELECT * FROM class_vote_reviews`).length,3);
  assert.deepEqual(await service.vote(actor,body),receipt);
});

test('QA never accepts image or arbitrary text, duplicate cards, invalid clocks, another roster or forged totals',async t=>{
  const f=await pilotFixture(3);
  t.after(()=>f.db.close());
  const {body}=await f.lesson();
  const obs=observe(body,0,'A');
  for (const patch of [{firstMs:-1},{feedback:'name of pupil'},{accuracy:1},{photo:'base64'},{issue:'free text'},
    {observations:[obs,obs]},{observations:[{...obs,frame:'private'}]},{observations:[{...obs,read:'unknown'}]}]) {
    assert.equal(voteBody.safeParse({...body,pilot:{...body.pilot,...patch}}).success,false);
  }
  await assert.rejects(f.service.vote(f.actor,{...body,pilot:{...body.pilot,firstMs:60000}}),{code:'INVALID_PILOT_TIME'});
  const other=await f.lesson(f.second);
  body.pilot.observations=[observe(other.body,0,'B')];
  await assert.rejects(f.service.vote(f.actor,body),{code:'INVALID_CARD_REFERENCE'});
  assert.equal((await f.sql`SELECT * FROM class_vote_reviews`).length,0);
});

test('gate measures accepted comparisons only and never treats missing scans as correct',()=>{
  const sample=(accepted,misread)=>scanQuality([{corrections:0,scans:{first:{
    opportunities:accepted+9,accepted,misread,rejected:6,unread:3,changed:0}}}]);
  assert.equal(sample(0,0).accuracy,null);
  assert.equal(sample(499,0).status,'insufficient');
  assert.equal(sample(500,5).status,'target-met');
  assert.equal(sample(500,6).status,'stop');
});

test('HTTP report uses school, active assignment, direct session and vote switch',async t=>{
  const f=await pilotFixture(3);
  t.after(()=>f.db.close());
  const {actor,manager,scope}=f;
  const {body}=await f.lesson();
  await f.service.vote(actor,body);
  let user=manager,delegated=false;
  const app=express();
  app.use((req,res,next)=>{req.user=user;req.staffPortalAccess=delegated;next();},curriculumTenantGuard,
    createTextbookClassroomRouter(f.sql,{enabled:()=>true}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/class-votes/pilot?'+new URLSearchParams(scope);
  const report=await fetch(url);
  assert.equal(report.status,200);
  assert.match(report.headers.get('cache-control'),/no-store/);
  assert.equal((await report.json()).data.groups.length,1);
  assert.equal((await fetch(url+'&detail=1')).status,422);
  for (const patch of [{roles:['student']},{roles:['parent']},{permissions:[]},{person_id:crypto.randomUUID()}]) {
    user={...actor,...patch};assert.equal((await fetch(url)).status,403);
  }
  user={...actor,schoolId:2};assert.equal((await fetch(url)).status,404);
  user=actor;delegated=true;assert.equal((await fetch(url)).status,403);
  delegated=false;process.env[flags[0]]='false';
  assert.equal((await fetch(url)).status,404);
});

test('a kill switch during an outage excludes card checks and preserves confirmed manual responses',async t=>{
  const f=await pilotFixture(3);
  t.after(()=>f.db.close());
  const {body}=await f.lesson();
  body.pilot.observations=[observe(body,0,'B')];
  const receipt=await f.service.vote(f.actor,body);
  assert.equal(receipt.summary.firstCorrect,3);
  assert.equal(receipt.summary.pilot.scansExcluded,true);
  process.env.NEXMAXX_CARD_QA_ENABLED='true';
  assert.deepEqual(await f.service.vote(f.actor,body),receipt);
  const report=await f.service.pilot(f.manager,f.scope);
  assert.equal(report.quality.excluded,1);
  assert.equal(report.quality.accepted,0);
});

test('sections using a different release, activity or unit cannot be pooled',()=>{
  const context={class_id:'3',subject_id:'math'};
  const rows=['A','B'].map(name=>({...context,class_section_id:name,section_name:name}));
  const scope={context,manager:true,rows};
  const counts={opportunities:0,accepted:0,misread:0,rejected:0,unread:0,changed:0};
  const items={digest:'original',first:{version:1},fresh:{version:1}};
  const a={class_section_id:'A',curriculum_version_id:'1',book_id:'math',unit_id:'regroup',items,
    summary:{pilot:{scans:{first:counts,fresh:counts}},matched:0,present:0,first:{answered:0},fresh:{answered:0}}};
  for (const patch of [{curriculum_version_id:'2'},{book_id:'new'},{unit_id:'another'},
    {items:{...items,digest:'revised',first:{version:2}}}]) {
    const report=sectionReport(scope,[a,{...a,...patch,class_section_id:'B'}]);
    assert.equal(report.groups.length,2);
    assert.deepEqual(report.groups.map(g=>g.sections.length),[1,1]);
  }
});

test('a synthetic 494/500 stops comparisons across sections and leaves manual entry available',async t=>{
  const f=await pilotFixture(125);
  t.after(()=>f.db.close());
  process.env.NEXMAXX_CARD_QA_ENABLED='true';
  for (const scope of [f.scope,f.second]) {
    const {body}=await f.lesson(scope);
    body.pilot.entryCorrections=3;
    body.responses.forEach((row,i)=>{
      row.first={value:'A',help:'independent',capturedAt:body.reviewedAt};
      row.fresh={value:'C',help:'independent',capturedAt:body.reviewedAt};
      body.pilot.observations.push(observe(body,i,i<3?'B':'A'),observe(body,i,'C','fresh'));
    });
    assert.equal(voteBody.safeParse(body).success,true);
    const review=await f.service.vote(f.actor,body);
    assert.equal(review.summary.pilot.entryCorrections,3);
    assert.equal(review.summary.firstCorrect,125);
  }
  const report=await f.service.pilot(f.manager,f.scope);
  assert.equal(report.quality.status,'stop');
  assert.equal(report.quality.accepted,500);
  for (const scope of [f.scope,f.second]) {
    const list=await f.service.list(f.actor,scope);
    assert.equal(list.cardQaEnabled,false);
    assert.equal(list.votesEnabled,true);
  }
});
