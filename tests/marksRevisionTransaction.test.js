import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { sqlFor } from './questionBank/fixture.js';

test('a grade revision is committed with its mark and a failed revision rolls the mark back', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = sqlFor(db);
  mock.module('../db.js', { defaultExport: sql });
  const { lockMarksExam, recordMarkRevision } = await import('../services/examOnlySubjectService.js');
  await db.exec(`
    CREATE TABLE exams (id TEXT PRIMARY KEY, school_id INT, results_published BOOLEAN, deleted_at TIMESTAMPTZ);
    CREATE TABLE marks (id TEXT PRIMARY KEY, marks_obtained INT, is_absent BOOLEAN);
    CREATE TABLE audit_logs (
      school_id INT, user_id TEXT, action TEXT, entity TEXT, entity_id TEXT,
      details JSONB CHECK ((details->>'new_mark')::INT < 90)
    );
    INSERT INTO exams VALUES ('exam', 42, false, NULL);
    INSERT INTO marks VALUES ('mark', 40, false);
  `);
  async function updateMark(next) {
    return sql.begin(async tx => {
      assert.deepEqual(await lockMarksExam(tx, 42, 'exam'), { results_published: false });
      const [previous] = await tx`SELECT marks_obtained, is_absent FROM marks WHERE id = 'mark' FOR UPDATE`;
      await tx`UPDATE marks SET marks_obtained = ${next} WHERE id = 'mark'`;
      await recordMarkRevision(tx, {
        schoolId: 42, userId: 'actor', markId: 'mark', examSubjectId: 'paper',
        enrollmentId: 'enrollment', previous, next: { marks: next, is_absent: false }, reason: 'Fixture grade update',
      });
    });
  }
  await updateMark(45);
  await assert.rejects(updateMark(95), /check constraint/);
  const { rows: [mark] } = await db.query('SELECT marks_obtained FROM marks');
  const { rows: [revision] } = await db.query('SELECT details FROM audit_logs');
  assert.equal(mark.marks_obtained, 45);
  assert.equal(revision.details.old_mark, 40);
  assert.equal(revision.details.new_mark, 45);
});
