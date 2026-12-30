import { requirePlanTeacher } from '../services/academicScope.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import StaffAcademics from '../services/staffAcademicsService.js';
import { fixture, teacher } from './support/pageLinksFixture.js';

// Exercise the real staff SQL with the same school, year and assignments used by the textbook pilot.
test('staff workspace shows only dated lessons, verified metrics and actual completion events', async t => {
  const {db,sql,books,input,publish,assign,version} = await fixture();
  t.after(() => db.close());
  await db.exec(`
    ALTER TABLE schools ADD timetable_mode text DEFAULT 'per_day';
    CREATE TABLE calendar_event_targets(event_id uuid, school_id int, target_type text, target_id uuid);
    CREATE TABLE calendar_events(id uuid, title text, title_te text, event_type text, holiday_type text,
      attendance_enabled boolean, timetable_enabled boolean, copy_timetable_from_day text, priority int,
      status text,start_date date, end_date date,start_datetime timestamp,end_datetime timestamp,
      recurrence_rule text, recurrence_parent_id uuid,school_id int,deleted_at timestamp,created_at timestamp);
    ALTER TABLE timetable_slots ADD id uuid DEFAULT gen_random_uuid(), ADD start_time time, ADD end_time time,
      ADD room_no text, ADD period_number int, ADD day_of_week text;
    CREATE TABLE academic_plans(id uuid DEFAULT gen_random_uuid(),school_id int,academic_year_id uuid,class_id uuid,
      section_id uuid,subject_id uuid,curriculum_id uuid,status text,deleted_at timestamp,teacher_id uuid);
    CREATE TABLE curricula(id uuid DEFAULT gen_random_uuid(),school_id int,academic_year_id uuid,class_id uuid,
      subject_id uuid,version int,status text,deleted_at timestamp);
    CREATE TABLE academic_plan_metrics(academic_plan_id uuid, school_id int,actual_progress numeric,expected_progress numeric);
    CREATE TABLE academic_plan_items(id uuid DEFAULT gen_random_uuid(),school_id int,academic_plan_id uuid,sequence int,
      curriculum_topic_id uuid,status text,planned_start_date date,planned_end_date date,planned_periods int,
      actual_periods_consumed numeric,deleted_at timestamp);
    CREATE TABLE timetable_substitutions(school_id int,timetable_slot_id uuid,substitute_teacher_id uuid,
      substitution_date date,cancelled_at timestamp);
    CREATE TABLE academic_progress_events(academic_plan_id uuid,academic_plan_item_id uuid,school_id int,
      date date, status text,created_at timestamp);
    CREATE TABLE curriculum_v1_assessments(id uuid,school_id int,curriculum_id uuid,node_id uuid,title text,type text,
      total_marks int,passing_marks int,delivery_mode text,duration_minutes int,instructions text,deleted_at timestamp,status text);
    CREATE TABLE curriculum_lesson_plans(lesson_id uuid,school_id int,deleted_at timestamp,status text,version int);
    CREATE TABLE learning_outcomes(id uuid,code text,statement text,domain text,bloom_level text,sequence int,
      node_id uuid,school_id int,deleted_at timestamp,status text);
    CREATE TABLE curriculum_units(id uuid DEFAULT gen_random_uuid(),title text);
    CREATE TABLE curriculum_chapters(id uuid DEFAULT gen_random_uuid(),title text,school_id int,unit_id uuid,deleted_at timestamp);
    ALTER TABLE curriculum_topics ADD chapter_id uuid, ADD school_id int, ADD deleted_at timestamp;
  `);
  const context = () => StaffAcademics.getContext({schoolId:1,personId:teacher.person_id,roles:teacher.roles,db:sql});
  const before = await context();
  assert.equal(before.permissions.progressRecord,false);
  assert.equal(before.assignments[0].curriculumVersionId,null);
  assert.equal(before.assignments[0].academicPlanId,null);
  await books.pageLinks(input);
  await publish();
  await assign();
  const current = await context();
  const [scope] = current.assignments;
  assert.equal(scope.curriculumVersionId,version.id);
  const overview = (date='2026-12-16') => StaffAcademics.getOverview({...scope,
    staffId:current.staffId,academicYearId:current.academicYear.id,schoolId:1,date,db:sql});
  const empty = await overview();
  assert.equal(empty.today.title,null);
  assert.equal(empty.today.canComplete,false);
  assert.equal(empty.academicProgress.actualCoveragePercentage,null);
  assert.equal(empty.academicProgress.status,'UNKNOWN');
  assert.equal(empty.recoveryAlert,null);
  assert.ok(empty.thisWeek.every(item=>item.status==='UNKNOWN'));
  await db.exec(`
    INSERT INTO curricula SELECT gen_random_uuid(),1,academic_year_id,class_id,s.id,1,'ACTIVE'
      FROM class_sections,subjects s;
    INSERT INTO academic_plans SELECT gen_random_uuid(),1,y.academic_year_id,y.class_id,y.section_id,c.subject_id,c.id,'ACTIVE'
      FROM class_sections y,curricula c;
    INSERT INTO academic_plan_metrics SELECT id,1,0,0 FROM academic_plans;
    INSERT INTO curriculum_units(title) VALUES ('Numbers');
    INSERT INTO curriculum_chapters SELECT gen_random_uuid(),'Subtraction',1,id FROM curriculum_units;
    INSERT INTO curriculum_topics(id,title,chapter_id,school_id) SELECT gen_random_uuid(),'Lesson from plan',id,1 FROM curriculum_chapters;
    INSERT INTO academic_plan_items SELECT gen_random_uuid(),1,p.id,1,t.id,'NOT_STARTED','2026-12-16','2026-12-16',1,0
      FROM academic_plans p,curriculum_topics t;
  `);
  const noSlot = await overview();
  assert.equal(noSlot.academicProgress.actualCoveragePercentage,0);
  assert.equal(noSlot.today.planItemId,null);
  await sql`INSERT INTO timetable_slots(class_section_id,subject_id,teacher_id,school_id,academic_year_id,period_number,start_time,end_time,day_of_week)
    SELECT class_section_id,subject_id,teacher_id,1,${current.academicYear.id},2,'09:00','09:40','wednesday' FROM class_subjects`;
  const scheduled=await overview();
  const substitute=crypto.randomUUID();
  await requirePlanTeacher(sql,1,scheduled.today.planId,current.staffId,'2026-12-16');
  await assert.rejects(requirePlanTeacher(sql,1,scheduled.today.planId,substitute,'2026-12-16'),{code:'ACADEMIC_SCOPE_DENIED'});
  await sql`INSERT INTO timetable_substitutions SELECT 1,id,${substitute},'2026-12-16',null FROM timetable_slots`;
  await requirePlanTeacher(sql,1,scheduled.today.planId,substitute,'2026-12-16');
  await assert.rejects(requirePlanTeacher(sql,1,scheduled.today.planId,substitute,'2026-12-17'),{code:'ACADEMIC_SCOPE_DENIED'});
  assert.equal(scheduled.today.title,'Lesson from plan');
  assert.equal(scheduled.today.canComplete,true);
  assert.equal(scheduled.thisWeek[2].status,'CURRENT');
  assert.equal((await overview('2026-12-17')).thisWeek[2].status,'UNKNOWN');
  await sql`INSERT INTO academic_progress_events VALUES (${scheduled.today.planId},${scheduled.today.planItemId},
    1,'2026-12-16','COMPLETED',now())`;
  assert.equal((await overview('2026-12-17')).thisWeek[2].status,'COMPLETED');
  await sql`INSERT INTO calendar_events(school_id,title,start_date,end_date,status,event_type)
    VALUES (1,'Holiday','2026-12-16','2026-12-16','PUBLISHED','HOLIDAY')`;
  assert.equal((await overview()).today.canComplete,false);
});
