import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { rescueFixture, wrong } from './support/rescueFixture.js';
import { voteRequest } from './support/classVoteFixture.js';
import { createTextbookClassroomRouter } from '../routes/textbookClassroomRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';

const enable='NEXMAXX_MISSED_LESSON_RESCUE_ENABLED', vote='NEXMAXX_CLASS_VOTE_ENABLED';
const previous={...process.env};
before(()=>{process.env[enable]='true';process.env[vote]='true';});
after(()=>{for (const k of [enable,vote]) {
  if (previous[k]===undefined) delete process.env[k]; else process.env[k]=previous[k];
}});
async function fixture(t) {
  const f=await rescueFixture();
  t.after(()=>f.db.close());
  return f;
}
const stale={code:'RESCUE_CHANGED'};
const practice='Trade a ten for ten sticks. Rebuild the number.';
async function draft(f,i=0) {
  await f.step('confirm',{},i);
  await f.step('check',wrong,i);
  return f.get(i);
}
async function approve(f,i=0) {
  const item=await draft(f,i);
  await f.send(item,'approve',{practice:item.practice});
  return f.get(i);
}

test('only independent wrong answers create practice, passing closes with no task, declined and skipped decisions persist',async t=>{
  const f=await fixture(t);
  const {step,get,sql}=f;
  assert.equal((await f.list()).items.length,4);
  await step('confirm');
  for (const answer of [{kind:'skipped'},{kind:'unanswered'},{...wrong.answer,kind:'assisted'}]) {
    await step('check',{question:'pv52-v1',answer});
    const item=await get();
    assert.equal(item.state,'checking');
    assert.equal(item.assessment.correct,null);
    assert.equal(item.practice,null);
    await assert.rejects(f.send(item,'approve',{practice}),stale);
  }
  const result=await step('check',{question:'pv74-v1',answer:{kind:'independent',tens:6,ones:14}});
  assert.equal(result.state,'passed');
  assert.equal(await get(),undefined);
  await step('skip',{},1);
  await step('confirm',{},2);
  await step('decline',{},2);
  await draft(f,3);
  await step('decline',{},3);
  assert.equal((await f.list()).items.length,0);
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescues WHERE practice IS NOT NULL`).length,0);
  await assert.rejects(sql`DELETE FROM textbook_lesson_rescue_events`,{code:'55000'});
});

test('one approval, edited task, completion and one independent recheck with no extra tasks on failure',async t=>{
  const f=await fixture(t);
  const {get,send,sql,actor,service}=f;
  const item=await draft(f);
  assert.match(item.practice,/52/);
  await send(item,'edit',{practice});
  await assert.rejects(send(item,'approve',{practice:item.practice}),stale);
  const edited=await get();
  await assert.rejects(send(edited,'approve',{practice:'Unsaved change'}),stale);
  const request=f.command(edited,'approve',{practice});
  const receipt=await service.rescueAction(actor,request);
  assert.deepEqual(await service.rescueAction(actor,request),receipt);
  await assert.rejects(service.rescueAction(actor,{...request,practice:'Changed'}),stale);
  await assert.rejects(service.rescueAction(actor,{...request,eventId:crypto.randomUUID()}),stale);
  await assert.rejects(f.step('recheck',{answer:wrong.answer}),stale);
  await f.step('complete');
  const ready=await get();
  assert.equal((await send(ready,'recheck',{answer:{kind:'independent',tens:5,ones:13}})).state,'recovered');
  await assert.rejects(send(ready,'recheck',{answer:wrong.answer}),stale);
  await approve(f,1);
  await f.step('complete',{},1);
  assert.equal((await f.step('recheck',{answer:wrong.answer},1)).state,'support');
  const cases=await sql`SELECT * FROM textbook_lesson_rescues`;
  assert.equal(cases.length,2);
  assert.ok(cases.every(c=>c.rechecked_at && c.assessed_at && c.recheck.question==='pv63-v1'));
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescue_events WHERE action='approve'`).length,2);
  assert.equal((await sql`SELECT * FROM daily_attendance WHERE morning_status='absent'`).length,4);
});

test('session corrections, clear day, restore and old offline requests cannot silently resurrect work',async t=>{
  const f=await fixture(t);
  const {get,ids,sql,send}=f;
  const item=await draft(f);
  await sql`UPDATE daily_attendance SET remarks='corrected',afternoon_status='late' WHERE student_enrollment_id=${ids[0]}`;
  assert.deepEqual(await get(),item);
  await sql`UPDATE daily_attendance SET morning_status='present' WHERE student_enrollment_id=${ids[0]}`;
  assert.equal(await get(),undefined);
  await sql`UPDATE daily_attendance SET morning_status='absent' WHERE student_enrollment_id=${ids[0]}`;
  assert.equal((await get()).state,'candidate');
  await assert.rejects(send(item,'approve',{practice:item.practice}),stale);
  await assert.rejects(send(item,'edit',{practice}),stale);
  const approved=await approve(f,1);
  await draft(f,2);
  await sql`UPDATE daily_attendance SET deleted_at=now()`;
  assert.equal((await get(1)).state,'review');
  assert.equal(await get(2),undefined);
  await assert.rejects(send(approved,'complete'),stale);
  await sql`UPDATE daily_attendance SET deleted_at=NULL`;
  assert.equal((await get(1)).state,'review');
  await f.step('dismiss',{},1);
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescues WHERE state='cancelled' AND practice IS NULL`).length,2);
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescues WHERE approved_at IS NOT NULL AND state='dismissed'`).length,1);
});

test('return must be later, cannot override absent, missing marks allow attestation, withdrawn return invalidates assessments',async t=>{
  const f=await fixture(t);
  const {get,ids,sql,step}=f;
  const now=f.clock();
  f.setClock(new Date(f.pack.schoolDate+'T12:44:00Z'));
  await step('confirm');
  assert.equal((await get()).canConfirmReturn,false);
  await assert.rejects(step('check',wrong),stale);
  f.setClock(now);
  assert.equal((await get()).returned.session,'afternoon');
  await sql`UPDATE daily_attendance SET afternoon_status='absent'`;
  await assert.rejects(step('return'),stale);
  await sql`UPDATE daily_attendance SET afternoon_status=NULL`;
  await step('return');
  assert.equal((await get()).returned.manual,true);
  await step('check',wrong);
  await sql`UPDATE daily_attendance SET afternoon_status='absent' WHERE student_enrollment_id=${ids[0]}`;
  assert.equal((await get()).state,'checking');
  assert.equal((await get()).practice,null);
  await sql`UPDATE daily_attendance SET afternoon_status='late'`;
  await step('check',wrong);
  assert.equal((await get()).state,'draft');
  await approve(f,1);
  await sql`UPDATE daily_attendance SET afternoon_status=NULL`;
  assert.equal((await get(1)).state,'review');
  assert.equal((await get()).state,'checking');
  f.setClock(new Date(+now+86400000));
  await sql`INSERT INTO daily_attendance(school_id,student_enrollment_id,attendance_date,morning_status)
      VALUES(1,${ids[0]},CURRENT_DATE+1,'present')`;
  assert.equal((await get()).returned.session,'morning');
  await sql`DELETE FROM daily_attendance WHERE attendance_date=CURRENT_DATE+1`;
  assert.equal((await get()).canConfirmReturn,true);
});

test('vote answers block checks and invalidate approved work. A vote absence alone has no effect',async t=>{
  const f=await fixture(t);
  const {actor,service,sql,get,pack,delivery}=f;
  await approve(f);
  await draft(f,1);
  const body=voteRequest(pack,delivery.eventId);
  f.setClock(new Date(Math.max(+f.clock(),Date.now())));
  await service.vote(actor,body);
  assert.equal((await get()).state,'review');
  assert.equal((await get(1)).state,'conflict');
  await assert.rejects(f.step('confirm',{},1),stale);
  for (const row of body.responses) for (const round of ['first','fresh']) {
    row[round].value='absent';row[round].help=null;
  }
  await service.vote(actor,{...body,eventId:crypto.randomUUID(),baseRevision:1});
  assert.equal((await get(1)).state,'candidate');
  await sql`UPDATE daily_attendance SET morning_status='present'`;
  assert.equal(await get(1),undefined);
  assert.equal((await get()).state,'review');
});

test('calendar, pupil trips, cancelled slots, ambiguous links and wrong half-days fail closed',async t=>{
  const f=await fixture(t);
  const {sql,list,get,ids}=f;
  await sql`UPDATE daily_attendance SET morning_status='present',afternoon_status='absent'`;
  assert.equal((await list()).items.length,0);
  await sql`UPDATE daily_attendance SET morning_status='absent',afternoon_status='present'`;
  await sql`UPDATE competency_prerequisites SET is_active=false`;
  assert.match((await list()).warning,/skill link/);
  await sql`UPDATE competency_prerequisites SET is_active=true`;
  await sql`UPDATE timetable_slots SET deleted_at=now()`;
  assert.equal((await list()).items.length,0);
  await sql`UPDATE timetable_slots SET deleted_at=NULL`;
  const item=await draft(f);
  await sql`INSERT INTO calendar_events(id,school_id,title,status,event_type,start_date,end_date,timetable_enabled)
    VALUES(gen_random_uuid(),1,'Field trip','PUBLISHED','TRIP',CURRENT_DATE,CURRENT_DATE,false)`;
  await sql`INSERT INTO calendar_event_targets SELECT c.id,1,'STUDENT',e.student_id FROM calendar_events c,student_enrollments e
    WHERE c.event_type='TRIP' AND e.id=${ids[0]}`;
  assert.equal((await get()).state,'review');
  assert.equal((await get(1)).state,'candidate');
  await assert.rejects(f.send(item,'approve',{practice:item.practice}),stale);
  await sql`UPDATE calendar_events SET start_datetime=CURRENT_DATE+time '14:00',end_datetime=CURRENT_DATE+time '15:00' WHERE event_type='TRIP'`;
  assert.equal((await get()).state,'draft');
  await sql`UPDATE calendar_events SET timetable_enabled=false WHERE event_type='SPECIAL_WORKING_DAY'`;
  assert.equal(await get(1),undefined);
  await sql`UPDATE calendar_events SET event_type='HOLIDAY' WHERE event_type='SPECIAL_WORKING_DAY'`;
  assert.equal(await get(1),undefined);
});

test('multiple taught periods share a check, only its owner can read it, and unrelated edits preserve remaining evidence',async t=>{
  const f=await fixture(t);
  const {sql,scope,service,actor,get,request}=f;
  await sql`INSERT INTO periods VALUES (1,0,false,'Earlier','00:00','00:01')`;
  await sql`INSERT INTO timetable_slots(class_section_id,subject_id,teacher_id,academic_year_id,school_id,start_time,end_time,period_number,day_of_week)
    SELECT class_section_id,subject_id,teacher_id,academic_year_id,school_id,start_time,end_time,0,day_of_week FROM timetable_slots`;
  const {confirmBody}=await import('./support/classroomFixture.js');
  const pack=await service.download(actor,request);
  assert.equal((await get()).sources.length,1);
  await service.confirm(actor,{...confirmBody(pack),confirmedAt:f.clock().toISOString()});
  const candidate=await get();
  assert.equal(candidate.sources.length,2);
  await f.send(candidate,'confirm');
  await assert.rejects(f.send(candidate,'confirm'),stale);
  const item=await get();
  assert.equal(item.sources.length,2);
  const other={...actor,internal_id:crypto.randomUUID()};
  assert.equal((await service.rescues(other,scope)).items.length,0);
  await assert.rejects(service.rescueAction(other,f.command(item,'check',wrong)),stale);
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescues`).length,1);
  assert.equal((await sql`SELECT * FROM textbook_lesson_rescue_sources`).length,2);
});

test('strict private HTTP endpoints enforce feature, session, school, teacher, grade, assignment and permissions',async t=>{
  const f=await fixture(t);
  const {sql,actor,scope,clock}=f;
  const app=express();
  let user=actor,delegated=false;
  app.use(express.json(),(req,res,next)=>{req.user=user;req.staffPortalAccess=delegated;next();},curriculumTenantGuard,
    createTextbookClassroomRouter(sql,{enabled:()=>true,clock}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/lesson-rescues';
  async function call(status,body) {
    const res=await fetch(url+(body ? '/actions':'?'+new URLSearchParams(scope)),body ?
      {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
    const result=await res.json();
    assert.equal(res.status,status,JSON.stringify(result));
    if (status===200) assert.match(res.headers.get('cache-control'),/no-store/);
    return result.data;
  }
  process.env[enable]='false';await call(404);
  process.env[enable]='true';process.env[vote]='false';
  for (const roles of [['student'],['parent'],['admin'],['principal'],['admin','teacher']]) {
    user={...actor,roles};await call(403);
  }
  user={...actor,schoolId:2};await call(404);
  for (const permission of actor.permissions) {
    user={...actor,permissions:actor.permissions.filter(p=>p!==permission)};await call(403);
  }
  user={...actor,person_id:crypto.randomUUID()};await call(403);
  user=actor;delegated=true;await call(403);delegated=false;
  await sql`UPDATE classes SET code='C4',name='Class 4'`;
  await call(403);
  await sql`UPDATE classes SET code='C3',name='Class 3'`;
  const candidate=(await call(200)).items[0];
  const command=f.command(candidate,'confirm');
  await call(422,{...command,state:'approved'});
  await call(200,command);
  const item=(await call(200)).items[0];
  const check=f.command(item,'check',wrong);
  await call(422,{...check,correct:true});
  await call(422,f.command(item,'recheck',{answer:{...wrong.answer,kind:'assisted'}}));
  assert.equal((await call(200,check)).state,'draft');
  await call(409,{...check,eventId:crypto.randomUUID()});
  await sql`UPDATE class_subjects SET deleted_at=now()`;
  await sql`UPDATE timetable_slots SET deleted_at=now()`;
  await call(403,check);
});

test('restoring a withdrawn return cannot revive an old offline answer, even before the first upload',async t=>{
  const f=await fixture(t);
  await f.step('confirm');
  const original=await f.get();
  const offline=f.command(original,'check',wrong);
  await f.sql`UPDATE daily_attendance SET afternoon_status='absent' WHERE student_enrollment_id=${f.ids[0]}`;
  await f.sql`UPDATE daily_attendance SET afternoon_status='present' WHERE student_enrollment_id=${f.ids[0]}`;
  assert.ok((await f.get()).revision>original.revision);
  await assert.rejects(f.service.rescueAction(f.actor,offline),stale);
  assert.equal((await f.get()).practice,null);
  await f.step('check',wrong);
  assert.equal((await f.get()).state,'draft');
});

test('a 12:45 period uses afternoon attendance and a substitute cannot create a second check or see the result',async t=>{
  const f=await fixture(t);
  const {sql,actor,scope,service,request,ids,clock}=f;
  const alternate={...actor,internal_id:crypto.randomUUID(),person_id:crypto.randomUUID()};
  await sql`INSERT INTO users VALUES (${alternate.internal_id})`;
  await sql`INSERT INTO persons(id,display_name) VALUES(${alternate.person_id},'Substitute')`;
  const [staff]=await sql`INSERT INTO staff(id,person_id,school_id) VALUES(gen_random_uuid(),${alternate.person_id},1) RETURNING id`;
  await sql`INSERT INTO class_subjects SELECT class_section_id,subject_id,${staff.id},1,NULL FROM class_subjects LIMIT 1`;
  await sql`INSERT INTO timetable_slots(class_section_id,subject_id,teacher_id,academic_year_id,school_id,start_time,end_time,period_number,day_of_week)
    SELECT class_section_id,subject_id,teacher_id,academic_year_id,school_id,'12:45','14:00',3,day_of_week FROM timetable_slots`;
  await sql`INSERT INTO timetable_substitutions SELECT 1,id,${staff.id},CURRENT_DATE,NULL FROM timetable_slots WHERE period_number=3`;
  const {confirmBody}=await import('./support/classroomFixture.js');
  const pack=await service.download(alternate,request);
  assert.equal(pack.periods[0].period,3);
  await service.confirm(alternate,{...confirmBody(pack),confirmedAt:clock().toISOString()});
  const other=()=>service.rescues(alternate,scope);
  assert.equal((await other()).items.length,0);
  await sql`UPDATE daily_attendance SET afternoon_status='absent' WHERE student_enrollment_id=${ids[0]}`;
  const [candidate]=(await other()).items;
  assert.equal(candidate.sources[0].session,'afternoon');
  await f.step('confirm');
  assert.equal((await other()).items.length,0);
  await assert.rejects(service.rescueAction(alternate,f.command(candidate,'confirm')),stale);
  f.setClock(new Date(+clock()+86400000));
  await sql`INSERT INTO daily_attendance(school_id,student_enrollment_id,attendance_date,morning_status)
      VALUES(1,${ids[0]},CURRENT_DATE+1,'late')`;
  await f.step('check',{question:'pv52-v1',answer:{kind:'independent',tens:4,ones:12}});
  assert.equal((await service.rescues(actor,scope)).results[0].state,'passed');
  assert.deepEqual((await other()).results,[]);
  assert.equal((await other()).items.length,0);
});

test('two-pupil rehearsal covers pass, corrected draft, completed practice and post-approval review',async t=>{
  const f=await fixture(t);
  const {sql,ids,step,get,list}=f;
  await sql`UPDATE daily_attendance SET morning_status='present' WHERE student_enrollment_id=ANY(${ids.slice(2)}::uuid[])`;
  assert.equal((await list()).items.length,2);
  await step('confirm');
  await step('check',{question:'pv52-v1',answer:{kind:'independent',tens:4,ones:12}});
  assert.equal(await get(),undefined);
  await draft(f,1);
  await sql`UPDATE daily_attendance SET morning_status='present' WHERE student_enrollment_id=${ids[1]}`;
  assert.equal((await list()).items.length,0);
  await sql`UPDATE daily_attendance SET morning_status='absent' WHERE student_enrollment_id=${ids[1]}`;
  await approve(f,1);
  await step('complete',{},1);
  await step('recheck',{answer:{kind:'independent',tens:5,ones:13}},1);
  const {results}=await list();
  assert.deepEqual(results.map(r=>r.state).sort(),['passed','recovered']);
  assert.ok(results.find(r=>r.state==='recovered').recheckedAt);
  await sql`UPDATE daily_attendance SET morning_status='present' WHERE student_enrollment_id=${ids[1]}`;
  assert.equal((await get(1)).state,'review');
  assert.deepEqual((await list()).results.map(r=>r.state),['passed']);
});
