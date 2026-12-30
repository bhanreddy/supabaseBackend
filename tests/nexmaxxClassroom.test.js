import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { classroomFixture,confirmBody } from './support/classroomFixture.js';
import { createClassroomService } from '../services/curriculum/textbookClassroom.js';
import { classroomEnabled, createTextbookClassroomRouter } from '../routes/textbookClassroomRoutes.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { mapping } from './support/pageLinksFixture.js';
import { parseLinks } from '../services/curriculum/pageLinks.js';

test('the classroom requires both pilot switches', () => {
  const keys=['NEXMAXX_PAGE_LOOKUP_ENABLED','NEXMAXX_CLASSROOM_ENABLED'];
  const before=keys.map(k=>process.env[k]);
  try {
    for (const lookup of ['true','false']) for (const classroom of ['true','false']) {
      process.env[keys[0]]=lookup;
      process.env[keys[1]]=classroom;
      assert.equal(classroomEnabled(),lookup==='true' && classroom==='true');
    }
  } finally {
    keys.forEach((k,i)=>{ if (before[i]===undefined) delete process.env[k]; else process.env[k]=before[i]; });
  }
});

test('interactive content is versioned and the nonnegative two-digit model is optional', () => {
  const m=structuredClone(mapping);
  for (const change of [{minuend:9},{subtrahend:100},{subtrahend:53},{version:2},{answer:24}]) {
    m.activities[0].interactive={...mapping.activities[0].interactive,...change};
    assert.throws(()=>parseLinks(m),{code:'INVALID_PAGE_LINKS'});
  }
  delete m.activities[0].interactive;
  assert.equal(parseLinks(m).pages.length,2);
});

test('package authorization, minimal roster, immutable content and one receipt per taught period', async t => {
  const f=await classroomFixture();
  t.after(()=>f.db.close());
  const {actor,scope,request,sql,service}=f;
  let user=actor, enabled=false;
  const app=express();
  app.use(express.json(),(req,res,next)=>{req.user=user; next();},curriculumTenantGuard,
    createTextbookClassroomRouter(sql,{enabled:()=>enabled}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const packages='/published/page-links/packages', deliveries='/textbook-deliveries';
  const url=packages+'/'+request.unitId+'?'+new URLSearchParams({...scope,book_id:request.book_id});
  const results=deliveries+'?'+new URLSearchParams(scope);
  async function call(path,status=200,body) {
    const res=await fetch(`http://127.0.0.1:${server.address().port}${path}`,body ?
      {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)} : {});
    const result=await res.json();
    assert.equal(res.status,status,JSON.stringify(result));
    return result.data;
  }
  await call(url,404);
  enabled=true;
  user={...actor,schoolId:2}; await call(url,404);
  user={...actor,roles:['student']}; await call(url,403);
  user={...actor,person_id:crypto.randomUUID()}; await call(url,403);
  user={...actor,permissions:[]};
  const list=packages+'?'+new URLSearchParams(scope);
  const restricted=await call(list);
  assert.equal(restricted.rosterAllowed,false);
  assert.deepEqual(restricted.slots,[]);
  const limited=await call(url);
  assert.equal(limited.roster,null);
  assert.deepEqual(limited.periods,[]);
  user=actor;
  const pack=await call(url);
  const library=await call(list);
  assert.equal(library.rosterAllowed,true);
  assert.equal(library.slots[0].slotId,pack.periods[0].slotId);
  assert.equal(library.units[0].assignmentRevision,pack.content.assignmentRevision);
  assert.equal(pack.content.pages.length,2);
  assert.equal(pack.content.pages[1].activities[0].interactive.subtrahend,37);
  assert.equal(pack.roster.length,1);
  assert.deepEqual(Object.keys(pack.roster[0]).sort(),['displayName','enrollmentId','rollNumber']);
  assert.equal(pack.periods.length,1);
  assert.equal((await call(url)).periods[0].grantId,pack.periods[0].grantId);
  assert.equal(Date.parse(pack.expiresAt)-Date.parse(pack.downloadedAt),7*86400000);
  assert.equal((await call(results)).items.length,0);
  const body=confirmBody(pack);
  for(const changes of [{teacher_id:actor.internal_id},{activities:[]},{activities:body.activities.concat(body.activities)}]) {
    await call(deliveries,422,{...body,...changes});
  }
  user={...actor,roles:['principal']};
  const preview=await call(url);
  assert.equal(preview.preview,true);
  assert.equal(preview.roster,null);
  await call(deliveries,403,body);
  user=actor;
  await call(deliveries,409,{...body,digest:'0'.repeat(64)});
  await call(deliveries,409,{...body,activities:[{code:'NX3M43',activityId:body.activities[0].activityId}]});
  await call(deliveries,409,{...body,confirmedAt:'2020-01-01T00:00:00.000Z'});
  await call(deliveries,503,{...body,confirmedAt:new Date(Date.now()+30000).toISOString()});
  const receipt=await call(deliveries,200,body);
  assert.deepEqual(await call(deliveries,200,body),receipt);
  await call(deliveries,409,{...body,activities:body.activities.slice(1)});
  await call(deliveries,409,{...body,eventId:crypto.randomUUID()});
  const history=await call(results);
  assert.equal(history.items.length,1);
  assert.equal(history.items[0].activities.length,2);
  assert.equal(history.items[0].activities[0].skills[0].code,'NX-M3-REGROUP');
  user={roles:['admin'],schoolId:1,internal_id:crypto.randomUUID()};
  assert.deepEqual(await call(results),history);
  assert.equal((await sql`SELECT * FROM textbook_deliveries`).length,1);
  await assert.rejects(service.download(actor,{...request,subject_id:crypto.randomUUID()}),{statusCode:403});
});

test('delayed sync preserves the school date and refuses changed access, substitution, holidays and stale packages', async t => {
  const {db,sql,actor,request,scope,service}=await classroomFixture();
  t.after(()=>db.close());
  const pack=await service.download(actor,request), body=confirmBody(pack);
  const later=days=>createClassroomService(sql,()=>new Date(Date.now()+days*86400000));
  await assert.rejects(later(8).confirm(actor,body),{code:'CLASSROOM_CHANGED'});
  await assert.rejects(service.confirm({...actor,permissions:[]},body),{statusCode:403});
  await assert.rejects(service.confirm({...actor,internal_id:crypto.randomUUID()},body),{statusCode:403});
  await sql`UPDATE calendar_events SET timetable_enabled=false`;
  await assert.rejects(service.confirm(actor,body),{code:'CLASSROOM_CHANGED'});
  await sql`UPDATE calendar_events SET timetable_enabled=true`;
  await sql`INSERT INTO timetable_substitutions VALUES (1,${pack.periods[0].slotId},gen_random_uuid(),CURRENT_DATE,null)`;
  await assert.rejects(service.confirm(actor,body),{code:'CLASSROOM_CHANGED'});
  await sql`UPDATE timetable_substitutions SET cancelled_at=now()`;
  await sql`UPDATE school_curriculum_assignments SET status='ARCHIVED'`;
  await assert.rejects(service.confirm(actor,body),{statusCode:404});
  await sql`UPDATE school_curriculum_assignments SET status='ACTIVE'`;
  assert.deepEqual((await service.history(actor,{...scope,offset:0})).items,[]);
  await later(1).confirm(actor,body);
  assert.equal((await service.history(actor,{...scope,offset:0})).items[0].schoolDate,pack.schoolDate);
});

test('school midnight ends confirmation rights, revision changes invalidate offline requests and failed inserts roll back', async t => {
  const {db,sql,actor,request,service}=await classroomFixture();
  t.after(()=>db.close());
  await sql`UPDATE school_settings SET value='Asia/Kolkata' WHERE key='school_timezone'`;
  await sql`UPDATE calendar_events SET start_date=CURRENT_DATE-1,end_date=CURRENT_DATE+1`;
  const pack=await service.download(actor,request);
  const body=confirmBody(pack);
  assert.equal(pack.dayExpiresAt.slice(11),'18:30:00.000Z');
  const midnight=createClassroomService(sql,()=>new Date(pack.dayExpiresAt));
  await assert.rejects(midnight.confirm(actor,{...body,confirmedAt:pack.dayExpiresAt}),{code:'CLASSROOM_CHANGED'});
  await sql`UPDATE school_curriculum_assignments SET revision=revision+1`;
  await assert.rejects(service.confirm(actor,body),{code:'CLASSROOM_CHANGED'});
  const fresh=await service.download(actor,request);
  const event=confirmBody(fresh);
  await sql`ALTER TABLE textbook_delivery_activities ADD CONSTRAINT simulate_failure CHECK (page_code <> 'NX3M43')`;
  await assert.rejects(service.confirm(actor,event),{code:'23514'});
  assert.equal((await sql`SELECT * FROM textbook_deliveries`).length,0);
  assert.equal((await sql`SELECT * FROM textbook_delivery_activities`).length,0);
  await sql`ALTER TABLE textbook_delivery_activities DROP CONSTRAINT simulate_failure`;
  const saved=await service.confirm(actor,event);
  assert.equal(saved.eventId,event.eventId);
  await assert.rejects(async()=>sql`UPDATE textbook_delivery_activities SET snapshot='{}'`,{code:'55000'});
  await assert.rejects(async()=>sql`DELETE FROM textbook_deliveries`,{code:'55000'});
});
