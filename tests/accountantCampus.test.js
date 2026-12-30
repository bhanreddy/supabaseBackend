import assert from 'node:assert/strict';
import express from 'express';
import { test, mock } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { sqlFor } from './questionBank/fixture.js';
import { createFeeRecoveryFixture } from './support/feeRecoveryDatabase.js';

test('the campus, recovery roster and due slips all honour the selected class', async t => {
  const pg = new PGlite({ extensions: { btree_gist } });
  t.after(() => pg.close());
  const sql = sqlFor(pg);
  sql.unsafe = query => sql([query]);
  await createFeeRecoveryFixture({ unsafe: query => pg.exec(query) });
  await pg.exec(`
    ALTER TABLE academic_years ADD COLUMN status text DEFAULT 'ACTIVE', ADD COLUMN name text;
    ALTER TABLE fee_types ADD COLUMN name_te text;
    CREATE TABLE school_settings (school_id int, key text, value text);
    CREATE TABLE automation_execution_logs (school_id int, rule_key text, status text, entity_id text, executed_at timestamptz, stage text, channel text);
    CREATE TABLE student_transport (school_id int, student_id uuid, route_id uuid, stop_id uuid, academic_year_id uuid, is_active boolean);
    CREATE TABLE transport_stops (id uuid, name text, deleted_at timestamptz);
    CREATE TABLE transport_routes (id uuid, name text, deleted_at timestamptz);
    CREATE TABLE transport_fee (id uuid, school_id int, stop_id uuid, route_id uuid, fee_amount numeric, academic_year text, is_active boolean);
    CREATE TABLE transport_fee_payments (school_id int, student_id uuid, academic_year text, amount numeric);
    CREATE TABLE fee_adjustments (school_id int, student_id uuid, student_fee_id uuid, transport_fee_id uuid, adjustment_type text, amount numeric);
    CREATE TABLE fines (school_id int, student_id uuid, outstanding_amount numeric, status text);
    INSERT INTO schools (id,name,code) VALUES (42,'Campus','TEST');
    INSERT INTO genders (id,name) VALUES (1,'Female');
    INSERT INTO student_statuses (id,code) VALUES (1,'active');
  `);
  mock.module('../db.js', { defaultExport: sql });
  const { getFeeRecoveryOverview, getFeeDefaultersList } = await import('../services/feeRecoveryService.js');
  const { getStudentsWithDueFees } = await import('../services/feeDueCalculationService.js');
  const [year] = await sql`INSERT INTO academic_years (school_id,code,start_date,end_date) VALUES (42,'2026','2026-04-01','2027-03-31') RETURNING id`;
  const [section] = await sql`INSERT INTO sections (school_id,name) VALUES (42,'A') RETURNING id`;
  const [type] = await sql`INSERT INTO fee_types (school_id,name) VALUES (42,'Tuition') RETURNING id`;
  const classIds = [];
  const studentIds = [];
  for (const n of [1, 2]) {
    const [grade] = await sql`INSERT INTO classes (school_id,name) VALUES (42,${'Class '+n}) RETURNING id`;
    classIds.push(grade.id);
    const [cs] = await sql`INSERT INTO class_sections (school_id,class_id,section_id,academic_year_id)
      VALUES (42,${grade.id},${section.id},${year.id}) RETURNING id`;
    const [person] = await sql`INSERT INTO persons (school_id,first_name,display_name,gender_id)
      VALUES (42,'Test',${'Student '+n},1) RETURNING id`;
    const [student] = await sql`INSERT INTO students (school_id,person_id,admission_no,admission_date,status_id)
      VALUES (42,${person.id},${'ADM'+n},'2026-04-01',1) RETURNING id`;
    studentIds.push(student.id);
    await sql`INSERT INTO student_enrollments (school_id,student_id,academic_year_id,class_section_id,start_date,roll_number)
      VALUES (42,${student.id},${year.id},${cs.id},'2026-04-01',123)`;
    const [structure] = await sql`INSERT INTO fee_structures (school_id,academic_year_id,class_id,fee_type_id,amount)
      VALUES (42,${year.id},${grade.id},${type.id},${100*n}) RETURNING id`;
    await sql`INSERT INTO student_fees (school_id,student_id,fee_structure_id,amount_due)
      VALUES (42,${student.id},${structure.id},${100*n})`;
  }
  const totals = await getFeeRecoveryOverview(42);
  assert.equal(totals.summary.total_outstanding, 300);
  assert.equal(totals.class_breakdown.length, 2);
  for (const classId of classIds) {
    const { data } = await getFeeDefaultersList(42, { classId, limit: 3 });
    assert.equal(data.length, 1);
    assert.equal(data[0].class_id, classId);
    const { students } = await getStudentsWithDueFees(42, { class_id: classId, section_id: section.id, search: '123' });
    assert.equal(students.length, 1);
    assert.equal(students[0].student_id, data[0].student_id);
    assert.equal(students[0].due_amount, data[0].total_outstanding);
  }

  const pass = (req, res, next) => { req.schoolId = 42; next(); };
  mock.module('../middleware/auth.js', { namedExports: { requireAuth: pass, requireAnyPermission: () => pass } });
  const { default: routes } = await import('../routes/feeDueSlipsRoutes.js');
  const app = express();
  app.use('/api/v1/fee-due-slips', express.json(), routes);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/fee-due-slips`;

  for (const [index, classId] of classIds.entries()) {
    const query = new URLSearchParams({ class_id: classId, fee_status: 'Pending', page: '1', limit: '50' });
    const response = await fetch(`${baseUrl}/students?${query}`);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.deepEqual(data.students.map(student => student.student_id), [studentIds[index]]);
    assert.equal(data.summary.total_students, 1);
    assert.equal(data.summary.total_due, 100 * (index + 1));
  }

  const preview = classId => fetch(`${baseUrl}/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ class_id: classId, student_ids: studentIds, use_sample_data: false }),
  });
  const response = await preview();
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.student_count, 2);
  assert.match(data.html, /Student 1/);
  assert.match(data.html, /Student 2/);
  assert.equal((await preview(classIds[0])).status, 409);
});
