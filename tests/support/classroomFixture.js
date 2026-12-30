import fs from 'node:fs';
import { fixture, teacher, selection } from './pageLinksFixture.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../../utils/studentStatus.js';
import { createClassroomService } from '../../services/curriculum/textbookClassroom.js';

export async function classroomFixture(database) {
  const f = await fixture(database);
  const {db,sql,books,input,publish,assign} = f;
  const actor = {...teacher,internal_id:crypto.randomUUID(),permissions:['students.view','academic_planner.progress']};
  await db.exec(`
    -- Match the fictional school's timezone even when the host has crossed midnight.
    SET TIME ZONE 'UTC';
    ALTER TABLE staff ADD PRIMARY KEY (id);
    ALTER TABLE subjects ADD PRIMARY KEY (id);
    ALTER TABLE class_sections ADD PRIMARY KEY (id);
    ALTER TABLE schools ADD timetable_mode text DEFAULT 'per_day';
    CREATE TABLE calendar_event_targets(event_id uuid, school_id int, target_type text, target_id uuid);
    CREATE TABLE calendar_events(id uuid, title text, title_te text, event_type text, holiday_type text,
      attendance_enabled boolean, timetable_enabled boolean, copy_timetable_from_day text, priority int,
      status text,start_date date, end_date date,start_datetime timestamp,end_datetime timestamp,
      recurrence_rule text, recurrence_parent_id uuid,school_id int,deleted_at timestamp,created_at timestamp);
    ALTER TABLE timetable_slots ADD id uuid DEFAULT gen_random_uuid(), ADD start_time time, ADD end_time time,
      ADD period_number int, ADD day_of_week text;
    CREATE TABLE timetable_substitutions(school_id int,timetable_slot_id uuid,substitute_teacher_id uuid,
      substitution_date date,cancelled_at timestamp);
    CREATE TABLE student_enrollments(id uuid DEFAULT gen_random_uuid(),school_id int,class_section_id uuid,student_id uuid,
      academic_year_id uuid,roll_number int,status text,start_date date,end_date date,deleted_at timestamptz);
    CREATE TABLE students(id uuid DEFAULT gen_random_uuid(),person_id uuid,school_id int,status_id int,deleted_at timestamptz);
    INSERT INTO users VALUES ('${actor.internal_id}');
    INSERT INTO school_settings VALUES (1,'school_timezone','UTC');
    INSERT INTO persons VALUES(gen_random_uuid(),'Sample pupil','Sample'),(gen_random_uuid(),'Inactive pupil','Inactive');
    INSERT INTO students(person_id,school_id,status_id) SELECT id,1,${ACTIVE_STUDENT_STATUS_ID} FROM persons WHERE first_name IS NOT NULL;
    INSERT INTO student_enrollments(school_id,class_section_id,student_id,academic_year_id,roll_number,status,start_date)
      SELECT 1,c.id,s.id,c.academic_year_id,1,CASE WHEN p.first_name='Inactive' THEN 'inactive' ELSE 'active' END,'2020-01-01'
      FROM students s JOIN persons p ON p.id=s.person_id CROSS JOIN class_sections c;
    INSERT INTO student_enrollments(school_id,class_section_id,student_id,academic_year_id,roll_number,status,start_date)
      SELECT 1,c.id,s.id,gen_random_uuid(),2,'active','2020-01-01' FROM students s CROSS JOIN class_sections c;
    INSERT INTO timetable_slots(class_section_id,subject_id,teacher_id,academic_year_id,school_id,start_time,end_time,period_number,day_of_week)
      SELECT c.class_section_id,c.subject_id,c.teacher_id,y.id,1,'00:00','23:59',1,day
      FROM class_subjects c,academic_years y,unnest(ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']) day;
  `);
  const migration=fs.readFileSync(new URL('../../migrations/20261217_nexmaxx_classroom.sql',import.meta.url),'utf8');
  await db.exec(migration);
  await db.exec(migration);
  await books.pageLinks(input);
  await publish();
  await assign();
  await sql`UPDATE school_curriculum_assignments SET effective_from=CURRENT_DATE-1`;
  await sql`INSERT INTO calendar_events(id,school_id,title,status,event_type,start_date,end_date,timetable_enabled)
    VALUES (gen_random_uuid(),1,'Pilot school day','PUBLISHED','SPECIAL_WORKING_DAY',CURRENT_DATE,CURRENT_DATE,true)`;
  const {class_section_id,subject_id} = selection;
  const scope = {class_section_id,subject_id};
  const service = createClassroomService(sql);
  const {units:[unit]} = await service.list(actor,scope);
  const request = {...scope,unitId:unit.unitId,book_id:unit.bookId};
  return {...f,actor,scope,request,service};
}

export function confirmBody(pack) {
  return {grantId:pack.periods[0].grantId, eventId:crypto.randomUUID(),confirmedAt:new Date().toISOString(),digest:pack.digest,
    activities:pack.content.pages.map(p => ({code:p.page.code,activityId:p.activities[0].id}))};
}
