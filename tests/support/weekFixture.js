import fs from 'node:fs';
import { createClassroomService } from '../../services/curriculum/textbookClassroom.js';
import { pilotFixture } from './pilotFixture.js';

export async function weekFixture(size=32,database) {
  const f=await pilotFixture(size,database);
  const {sql,db,actor,manager,scope,second}=f;
  const migration=fs.readFileSync(new URL('../../migrations/20261220_nexmaxx_pilot_followup.sql',import.meta.url),'utf8');
  await db.exec(migration);
  await db.exec(migration);
  await sql`INSERT INTO users VALUES (${manager.internal_id})`;
  await sql`INSERT INTO calendar_events(id,school_id,title,status,event_type,start_date,end_date,timetable_enabled)
    VALUES (gen_random_uuid(),1,'Follow up','PUBLISHED','SPECIAL_WORKING_DAY',CURRENT_DATE+7,CURRENT_DATE+7,true)`;
  const open=[];
  for (const section of [scope,second]) {
    const {delivery,body}=await f.lesson(section);
    await f.service.vote(actor,body);
    open.push({...section,deliveryId:delivery.deliveryId});
  }
  const day=n=>new Date(new Date().toISOString().slice(0,10)+'T12:00:00Z').getTime()+n*86400000;
  let now=day(7);
  const clock=()=>new Date(now);
  const service=createClassroomService(sql,clock);
  const answer=(input,check)=>({...input,checkId:check.checkId,baseRevision:check.baseRevision,eventId:crypto.randomUUID(),
    reviewed:true,unseen:true,reviewedAt:clock().toISOString(),
    responses:check.roster.map(({enrollmentId},i)=>({enrollmentId,value:i<20?28:i<26?32:'absent'}))});
  const report=()=>service.pilot(manager,scope);
  const decision=({group,evidence,revision})=>({...scope,group,evidence,baseRevision:revision,eventId:crypto.randomUUID(),
    outcome:'expand',checks:{field:true,records:true,access:true,privacy:true,phone:true}});
  return {...f,clock,service,open,answer,report,decision,setDay:n=>{now=day(n);}};
}
