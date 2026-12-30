import fs from 'node:fs';
import { classVoteFixture } from './classVoteFixture.js';
import { confirmBody } from './classroomFixture.js';
import { createClassroomService } from '../../services/curriculum/textbookClassroom.js';

export async function rescueFixture(database) {
  const f=await classVoteFixture(4,database);
  const {db,actor,sql,scope}=f;
  actor.permissions.push('attendance.view');
  await db.exec(`
    ALTER TABLE students ADD PRIMARY KEY (id);
    CREATE TYPE attendance_status_enum AS ENUM ('present','absent','late','half_day');
    ALTER TABLE calendar_events ADD is_all_day boolean NOT NULL DEFAULT false;
    ALTER TABLE calendar_events ALTER COLUMN start_datetime TYPE timestamptz,
      ALTER COLUMN end_datetime TYPE timestamptz;
    CREATE TABLE periods(school_id int,sort_order int,is_break boolean,name text,start_time time,end_time time);
    INSERT INTO periods VALUES (1,1,false,'First','00:00','11:59'),(1,2,true,'Lunch','12:00','12:45'),
      (1,3,false,'Second','12:45','14:00');
    CREATE TABLE daily_attendance (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,
      student_enrollment_id uuid REFERENCES student_enrollments(id),attendance_date date,deleted_at timestamptz,
      status attendance_status_enum DEFAULT 'half_day',morning_status attendance_status_enum,
      afternoon_status attendance_status_enum,remarks text,
      UNIQUE(school_id,student_enrollment_id,attendance_date));
    UPDATE timetable_slots SET end_time='11:59';
  `);
  const migration=fs.readFileSync(new URL('../../migrations/20261219_nexmaxx_lesson_rescues.sql',import.meta.url),'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const pack=await f.service.download(actor,f.request);
  const delivery=await f.service.confirm(actor,confirmBody(pack));
  const ids=pack.roster.map(r=>r.enrollmentId);
  await sql`INSERT INTO daily_attendance(school_id,student_enrollment_id,attendance_date,morning_status,afternoon_status)
    SELECT 1,id,CURRENT_DATE,'absent','present' FROM student_enrollments WHERE id=ANY(${ids}::uuid[])`;
  let now=new Date(pack.schoolDate+'T18:00:00Z');
  const clock=()=>now;
  const service=createClassroomService(sql,clock);
  const list=()=>service.rescues(actor,scope);
  const get=async(i=0)=>(await list()).items.find(item=>item.enrollmentId===ids[i]);
  const command=(item,action,data={})=>({...scope,action,enrollmentId:item.enrollmentId,eventId:crypto.randomUUID(),
    token:item.token,revision:item.revision,...(item.id ? {caseId:item.id}:{deliveryIds:item.sources.map(s=>s.deliveryId)}),...data});
  const send=(item,action,data)=>service.rescueAction(actor,command(item,action,data));
  const step=async(action,data,i)=>send(await get(i),action,data);
  return {...f,pack,delivery,ids,service,clock,setClock:date=>{now=date;},list,get,step,send,command};
}

export const wrong={question:'pv52-v1',answer:{kind:'independent',tens:5,ones:2}};
