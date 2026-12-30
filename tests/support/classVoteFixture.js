import fs from 'node:fs';
import { classroomFixture } from './classroomFixture.js';

export async function classVoteFixture(size=32,database) {
  const f=await classroomFixture(database);
  await f.db.exec(`
    ALTER TABLE student_enrollments ADD PRIMARY KEY (id);
    ALTER TABLE competencies ADD PRIMARY KEY (id);
    INSERT INTO persons(id,first_name,display_name)
      SELECT gen_random_uuid(),'Learner','Pupil '||i FROM generate_series(2,${size}) i;
    INSERT INTO students(person_id,school_id,status_id)
      SELECT p.id,1,(SELECT status_id FROM students LIMIT 1) FROM persons p WHERE first_name='Learner';
    INSERT INTO student_enrollments(school_id,class_section_id,student_id,academic_year_id,roll_number,status,start_date)
      SELECT 1,c.id,s.id,c.academic_year_id,split_part(p.display_name,' ',2)::int,'active','2020-01-01'
      FROM students s JOIN persons p ON p.id=s.person_id CROSS JOIN class_sections c WHERE p.first_name='Learner';
  `);
  const migration=fs.readFileSync(new URL('../../migrations/20261218_nexmaxx_class_votes.sql',import.meta.url),'utf8');
  await f.db.exec(migration);
  await f.db.exec(migration);
  return f;
}

// 16 both, six improved, one regressed, three both wrong, two first-only, two missing, two absent.
export function voteRequest(pack,deliveryEventId) {
  const capturedAt=new Date().toISOString();
  const cell=value=>({value,help:value.length===1?'independent':null,capturedAt});
  const responses=pack.roster.map(({enrollmentId},i)=>({
    enrollmentId,
    first:cell(i>=30?'absent':i>=28?'unanswered':i<16 || i===22?'A':'B'),
    fresh:cell(i>=30?'absent':i===27?'unread':i>=26?'unanswered':i<22?'C':'A')
  }));
  return {deliveryEventId,eventId:crypto.randomUUID(),baseRevision:0,reviewed:true,reviewedAt:capturedAt,
    itemDigest:pack.vote.digest,discussion:'exchange',responses};
}
