import { classVoteFixture, voteRequest } from './classVoteFixture.js';
import { confirmBody } from './classroomFixture.js';

export async function pilotFixture(size=32,database) {
  const f=await classVoteFixture(size,database);
  const {sql,actor,scope,service,request}=f;
  const sectionId=crypto.randomUUID();
  const [section]=await sql`INSERT INTO sections(school_id,name,code) VALUES(1,'B','B') RETURNING id`;
  await sql`INSERT INTO class_sections SELECT ${sectionId},1,class_id,${section.id},academic_year_id FROM class_sections`;
  await sql`INSERT INTO class_subjects SELECT ${sectionId},subject_id,teacher_id,school_id FROM class_subjects`;
  await sql`INSERT INTO timetable_slots(class_section_id,teacher_id,subject_id,academic_year_id,school_id,
    start_time,end_time,period_number,day_of_week)
    SELECT ${sectionId},teacher_id,subject_id,academic_year_id,school_id,start_time,end_time,2,day_of_week FROM timetable_slots`;
  await sql`INSERT INTO persons(id,first_name,display_name)
      SELECT gen_random_uuid(),'Second','Section B learner '||i FROM generate_series(1,${size}::int) i`;
  await sql`INSERT INTO students(person_id,school_id,status_id)
    SELECT id,1,(SELECT status_id FROM students LIMIT 1) FROM persons WHERE first_name='Second'`;
  await sql`INSERT INTO student_enrollments(school_id,class_section_id,student_id,academic_year_id,roll_number,status,start_date)
    SELECT 1,c.id,s.id,c.academic_year_id,split_part(p.display_name,' ',4)::int,'active','2020-01-01'
    FROM students s JOIN persons p ON p.id=s.person_id CROSS JOIN class_sections c
    WHERE p.first_name='Second' AND c.id=${sectionId}`;
  const second={...scope,class_section_id:sectionId};
  async function lesson(context=scope) {
    const pack=await service.download(actor,{...request,...context});
    const delivery=await service.confirm(actor,confirmBody(pack));
    const body=voteRequest(pack,delivery.eventId);
    body.pilot={entryCorrections:0,interrupted:false,usualPrepSeconds:600,lessonPrepSeconds:300,firstMs:100,freshMs:200,reviewMs:50,
      feedback:'use-again',issue:'none',observations:[]};
    return {pack,delivery,body};
  }
  return {...f,second,lesson,manager:{...actor,roles:['principal'],internal_id:crypto.randomUUID()}};
}
