import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {requireSchoolId} from '../middleware/schoolId.js';

// Keep the enhanced resolver test fully local: calendarService normally imports
// notification and DB services. These cases do not exercise recurrence expansion.
mock.module('../services/calendarService.js', {namedExports:{expandRecurrenceOccurrences:()=>{throw new Error('Unexpected recurrence');}}});
const {resolveSchoolDay,resolveSchoolDays}=await import('../services/workingDayResolver.js');

function calendarFixture({enhanced=false,events=[]}={}) {
  const calls=[];
  const db=async(parts,...values)=>{
    const query=parts.join('?');calls.push({query,values});
    if(query.includes('AS targets')&&query.includes('FROM calendar_events'))return events;
    if(query.includes('FROM school_settings'))return [{value:query.includes('attendance_calendar_v2_enabled')?String(enhanced):'Asia/Kolkata'}];
    if(query.includes('FROM pg_attribute'))return [{overrides:true,correction_reason:true,policies:true,reports:true,alerts:true}];
    if(query.includes('FROM attendance_calendar_policies'))return [{effective_from:'2026-01-01',working_weekdays:[1,2,3,4,5]}];
    if(query.includes('FROM class_sections'))return [{class_id:values[0]==='section-a'?'class-a':'class-b'}];
    if(query.includes('SELECT id, override_event_ids'))return events.map(e=>({id:e.id,override_event_ids:[]}));
    if(query.includes('SELECT timetable_mode FROM schools'))return [{timetable_mode:'per_day'}];
    throw new Error('Unexpected fixture query: '+query);
  };
  return {db,calls};
}
const holiday={id:'holiday',event_type:'HOLIDAY',title:'Class A holiday',status:'PUBLISHED',start_date:'2026-11-16',end_date:'2026-11-16',targets:[{target_type:'CLASS',target_id:'class-a'}]};

test('merged single-day and window resolvers keep enhanced class scope and rollout behavior',async()=>{
  for(const [context,expectedHoliday] of [[{classSectionId:'section-a'},true],[{classSectionId:'section-b'},false],[{},false]]) {
    const f=calendarFixture({enhanced:true,events:[holiday]});
    const single=await resolveSchoolDay(12,'2026-11-16',f.db,context);
    const window=await resolveSchoolDays(12,'2026-11-16','2026-11-17',f.db,context);
    assert.equal(single.enhanced,true);assert.equal(single.isHoliday,expectedHoliday);
    assert.deepEqual(window[0],single);assert.equal(window[1].attendanceAllowed,true);
    assert.ok(f.calls.some(c=>c.query.includes('FROM attendance_calendar_policies')));
    assert.ok(f.calls.filter(c=>c.query.includes('AS targets')).every(c=>c.values[0]===12));
  }
});

test('legacy window preserves holiday boundaries, deterministic event reads and bounded query count',async()=>{
  const f=calendarFixture({events:[{...holiday,targets:[],end_date:'2026-11-17'}]});
  const days=await resolveSchoolDays(12,'2026-11-16','2026-11-18',f.db);
  assert.deepEqual(days.map(d=>d.isHoliday),[true,true,false]);
  assert.equal(f.calls.length,3,'events, school and the required rollout flag are each read once');
  assert.match(f.calls[0].query,/ORDER BY priority DESC, created_at DESC, id/);
  await assert.rejects(()=>resolveSchoolDays(12,'2026-11-16','2026-11-23',f.db),/one to seven/);
});

test('exam intelligence and private media both retain JWT-derived tenant routing',()=>{
  for(const path of ['/api/v1/results/exam-intelligence/overview','/api/v1/results/exam-analytics/summary','/api/v1/media/private']) {
    const req={path,method:'GET',query:{school_id:999},user:{schoolId:12}};
    let called=false;
    requireSchoolId(req,{status:()=>{throw new Error('Unexpected rejection');}},()=>{called=true;});
    assert.equal(called,true);assert.equal(req.schoolId,'12');
  }
});
