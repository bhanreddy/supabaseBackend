import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { sqlFor } from './questionBank/fixture.js';
import {
  getTeacherExamMarks,
  getTeacherMarksScope,
  getTeacherStudentMarks,
  listTeacherMarksAssignments,
} from '../services/teacherMarksAnalysisService.js';
import { redactAnalyticsUrl } from '../utils/analyticsPrivacy.js';

const id = (number) => `00000000-0000-4000-a000-${String(number).padStart(12, '0')}`;
const actor = { schoolId: 1, personId: id(1) };
const scope = { ...actor, sectionId: id(20), subjectId: id(30) };
const paper = (sql, paperNumber, exam, subject, section, max, pass, schema = 'consolidated', special = false) => sql`
  INSERT INTO exam_subjects VALUES (
    ${id(paperNumber)}, 1, ${id(exam)}, ${id(subject)}, ${id(16)}, ${section ? id(section) : null},
    null, ${max}, ${pass}, ${schema}, 10, 10, 10, 20, ${special}, ${special ? 'class_teacher' : 'subject_teacher'}, null
  )`;

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE staff (id uuid PRIMARY KEY, school_id int, person_id uuid, deleted_at date);
    CREATE TABLE academic_years (id uuid PRIMARY KEY, school_id int, code text, start_date date, end_date date, deleted_at date);
    CREATE TABLE classes (id uuid PRIMARY KEY, school_id int, name text, deleted_at date);
    CREATE TABLE sections (id uuid PRIMARY KEY, school_id int, name text, deleted_at date);
    CREATE TABLE class_sections (id uuid PRIMARY KEY, school_id int, class_id uuid, section_id uuid,
      academic_year_id uuid, class_teacher_id uuid, deleted_at date);
    CREATE TABLE subjects (id uuid PRIMARY KEY, school_id int, name text, deleted_at date);
    CREATE TABLE class_subjects (school_id int, class_section_id uuid, subject_id uuid, teacher_id uuid, deleted_at date);
    CREATE TABLE timetable_slots (school_id int, class_section_id uuid, subject_id uuid, teacher_id uuid, academic_year_id uuid, deleted_at date);
    CREATE TABLE exams (id uuid PRIMARY KEY, school_id int, academic_year_id uuid, name text, exam_type text,
      start_date date, end_date date, created_at timestamptz DEFAULT now(), status text, deleted_at date);
    CREATE TABLE exam_subjects (id uuid PRIMARY KEY, school_id int, exam_id uuid, subject_id uuid, class_id uuid,
      class_section_id uuid, exam_date date, max_marks numeric, passing_marks numeric, assessment_schema text,
      participation_max_marks numeric, written_work_max_marks numeric, project_work_max_marks numeric,
      slip_test_max_marks numeric, is_exam_only boolean, marks_responsibility text, deleted_at date);
    CREATE TABLE persons (id uuid PRIMARY KEY, school_id int, display_name text);
    CREATE TABLE students (id uuid PRIMARY KEY, school_id int, person_id uuid, deleted_at date);
    CREATE TABLE student_enrollments (id uuid PRIMARY KEY, school_id int, student_id uuid, academic_year_id uuid,
      class_section_id uuid, roll_number int, start_date date, end_date date, status text, deleted_at date);
    CREATE TABLE marks (id uuid PRIMARY KEY, school_id int, exam_subject_id uuid, student_enrollment_id uuid,
      marks_obtained numeric, is_absent boolean, participation_marks numeric, written_work_marks numeric,
      project_work_marks numeric, slip_test_marks numeric);
  `);
  const sql = sqlFor(db);
  await sql`INSERT INTO staff VALUES (${id(10)}, 1, ${id(1)}, null), (${id(11)}, 1, ${id(2)}, null), (${id(12)}, 2, ${id(3)}, null)`;
  await sql`INSERT INTO academic_years VALUES (${id(15)}, 1, '2026–27', '2026-04-01', '2027-03-31', null)`;
  await sql`INSERT INTO classes VALUES (${id(16)}, 1, 'Grade 8', null)`;
  await sql`INSERT INTO sections VALUES (${id(17)}, 1, 'A', null), (${id(18)}, 1, 'B', null)`;
  await sql`INSERT INTO class_sections VALUES
    (${id(20)}, 1, ${id(16)}, ${id(17)}, ${id(15)}, ${id(10)}, null),
    (${id(21)}, 1, ${id(16)}, ${id(18)}, ${id(15)}, ${id(11)}, null)`;
  await sql`INSERT INTO subjects VALUES
    (${id(30)}, 1, 'Maths', null), (${id(31)}, 1, 'Science', null),
    (${id(32)}, 1, 'Reasoning', null), (${id(33)}, 1, 'English', null)`;
  await sql`INSERT INTO class_subjects VALUES
    (1, ${id(20)}, ${id(30)}, ${id(10)}, null), (1, ${id(21)}, ${id(30)}, ${id(11)}, null),
    (1, ${id(20)}, ${id(31)}, ${id(11)}, null)`;
  await sql`INSERT INTO timetable_slots VALUES
    (1, ${id(20)}, ${id(30)}, ${id(10)}, ${id(15)}, null),
    (1, ${id(20)}, ${id(33)}, ${id(10)}, ${id(15)}, null),
    (2, ${id(20)}, ${id(31)}, ${id(10)}, ${id(15)}, null)`;
  for (const [number, date, name, type, status = 'completed'] of [
    [40, '2026-06-01', 'FA-1', 'fa_results'], [41, '2026-09-01', 'FA-2', 'fa_results'],
    [42, '2026-10-01', 'SA-1', 'sa_results'], [43, '2026-11-01', 'Special-1', 'special'],
    [44, '2026-09-01', 'Same-day FA', 'fa_results'], [45, '2026-12-01', 'Cancelled FA', 'fa_results', 'cancelled'],
  ]) {
    await sql`INSERT INTO exams (id, school_id, academic_year_id, name, exam_type, start_date, status)
      VALUES (${id(number)}, 1, ${id(15)}, ${name}, ${type}, ${date}, ${status})`;
  }
  await paper(sql, 50, 40, 30, null, 25, 9);
  await paper(sql, 51, 41, 30, null, 100, 35);
  await paper(sql, 52, 41, 30, 20, 50, 20);
  await paper(sql, 53, 42, 30, null, 50, 20, 'component');
  await paper(sql, 54, 43, 32, null, 30, 12, 'consolidated', true);
  await paper(sql, 55, 44, 30, null, 50, 20);
  await paper(sql, 56, 45, 30, null, 50, 20);
  await paper(sql, 57, 41, 31, null, 50, 20);
  for (const [index, name, section, start, end, status] of [
    [1, 'Asha', 20, '2026-04-01', null, 'active'],
    [2, 'Bina', 20, '2026-04-01', null, 'active'],
    [3, 'Chitra', 20, '2026-04-01', null, 'active'],
    [4, 'Dev', 20, '2026-04-01', null, 'active'],
    [5, 'Eshan', 21, '2026-04-01', null, 'active'],
    [6, 'Fatima', 20, '2026-10-01', null, 'active'],
    [7, 'Gita', 20, '2026-04-01', '2026-06-30', 'completed'],
  ]) {
    await sql`INSERT INTO persons VALUES (${id(70 + index)}, 1, ${name})`;
    await sql`INSERT INTO students VALUES (${id(80 + index)}, 1, ${id(70 + index)}, null)`;
    await sql`INSERT INTO student_enrollments VALUES
      (${id(90 + index)}, 1, ${id(80 + index)}, ${id(15)}, ${id(section)}, ${index}, ${start}, ${end}, ${status}, null)`;
  }
  await sql`INSERT INTO marks VALUES
    (${id(101)}, 1, ${id(50)}, ${id(91)}, 10, false, null, null, null, null),
    (${id(102)}, 1, ${id(52)}, ${id(91)}, 35, false, null, null, null, null),
    (${id(103)}, 1, ${id(52)}, ${id(92)}, 0, false, null, null, null, null),
    (${id(104)}, 1, ${id(52)}, ${id(93)}, null, true, null, null, null, null),
    (${id(105)}, 1, ${id(51)}, ${id(95)}, 95, false, null, null, null, null),
    (${id(106)}, 1, ${id(53)}, ${id(91)}, 49, false, 8, 9, 7, 16),
    (${id(107)}, 1, ${id(55)}, ${id(91)}, 1, false, null, null, null, null),
    (${id(108)}, 2, ${id(52)}, ${id(94)}, 42, false, null, null, null, null),
    (${id(109)}, 1, ${id(54)}, ${id(91)}, 23, false, null, null, null, null)`;
  return sql;
}

test('exam analysis uses effective section papers, dated same-type comparisons, and distinct mark states', async (t) => {
  const sql = await fixture(t);
  const report = await getTeacherExamMarks(sql, scope, id(41));
  assert.equal(report.max_marks, 50);
  assert.deepEqual(report.summary, { assessed: 2, average: 35, at_pass_mark: 1, absent: 1 });
  assert.deepEqual(report.students.map(({ student_name, state, score }) => [student_name, state, score]), [
    ['Asha', 'assessed', 35], ['Bina', 'assessed', 0], ['Chitra', 'absent', null], ['Dev', 'unsubmitted', null],
  ]);
  assert.deepEqual(report.students[0].previous, { exam_name: 'FA-1', percentage: 40 });
  assert.equal(report.students[0].change, 30);
  assert.equal(report.students[1].meets_pass_mark, false);
  assert.equal(report.students[2].meets_pass_mark, null);
});

test('subject history reuses component totals and respects assigned section, subject, tenant, and special-paper ownership', async (t) => {
  const sql = await fixture(t);
  const assignments = await listTeacherMarksAssignments(sql, actor);
  assert.deepEqual(assignments.map((row) => row.subject_name).sort(), ['English', 'Maths', 'Reasoning']);
  const course = await getTeacherMarksScope(sql, scope);
  assert.deepEqual(course.exams.map((row) => row.name).sort(), ['FA-1', 'FA-2', 'SA-1', 'Same-day FA']);
  assert.equal(course.exams.find((row) => row.name === 'FA-2').has_marks, true);
  assert.equal(course.students.some((row) => row.student_name === 'Eshan'), false);
  const history = await getTeacherStudentMarks(sql, scope, id(81));
  assert.equal(history.student.student_name, 'Asha');
  assert.deepEqual(history.assessments.map((row) => row.percentage).sort((a, b) => a - b), [2, 40, 70, 80]);
  assert.deepEqual(history.assessments.at(-1).components.at(-1), { key: 'slip_test', score: 16, max_marks: 20 });

  const formative = await getTeacherStudentMarks(sql, scope, id(81), 'fa_results');
  assert.deepEqual(formative.assessments.map((row) => row.exam.name), ['FA-1', 'FA-2', 'Same-day FA']);
  assert.deepEqual(formative.assessments.map((row) => row.change), [null, 30, -38]);
  assert.equal(formative.assessments[2].previous.exam_name, 'FA-1');
  const summative = await getTeacherStudentMarks(sql, scope, id(81), 'sa_results');
  assert.deepEqual(summative.assessments.map((row) => row.exam.name), ['SA-1']);
  assert.equal(summative.assessments[0].change, null);
  const noMatches = await getTeacherStudentMarks(sql, scope, id(81), 'special');
  assert.deepEqual(noMatches.assessments, []);

  const special = await getTeacherExamMarks(sql, { ...scope, subjectId: id(32) }, id(43));
  assert.equal(special.students[0].score, 23);
  await assert.rejects(getTeacherMarksScope(sql, { ...scope, personId: id(2), subjectId: id(32) }), { status: 404 });
  await assert.rejects(getTeacherMarksScope(sql, { ...scope, subjectId: id(31) }), { status: 404 });
  await assert.rejects(getTeacherExamMarks(sql, { ...scope, sectionId: id(21) }, id(41)), { status: 404 });
  await assert.rejects(getTeacherExamMarks(sql, { ...scope, schoolId: 2 }, id(41)), { status: 404 });
  await assert.rejects(getTeacherExamMarks(sql, scope, id(45)), { status: 404 });
  await assert.rejects(getTeacherStudentMarks(sql, scope, id(85), 'fa_results'), { status: 404 });
  assert.equal(redactAnalyticsUrl('/api/v1/results/teacher-marks-analysis/student?student_id=private'), '/api/v1/results/teacher-marks-analysis/student');
});
