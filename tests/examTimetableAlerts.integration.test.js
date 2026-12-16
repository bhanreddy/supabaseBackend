import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import express from 'express';
import postgres from 'postgres';
import { previousSpecialExamTotals } from '../services/specialExamProgress.js';

const url = process.env.EXAMS_TEST_DATABASE_URL;
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Run only against an explicitly selected local test cluster. All schema
// changes and HTTP requests use a new, disposable database in that cluster.
test('exam timetable delivery and Special Exam comparison', { skip: !url }, async t => {
  const local = new URL(url);
  assert.ok(['127.0.0.1', 'localhost'].includes(local.hostname) && local.pathname.endsWith('_test'));
  const root = postgres(url, { ssl: false, max: 1 });
  const scratch = `exam_alerts_${process.pid}_${Date.now()}_test`;
  await root`CREATE DATABASE ${root(scratch)}`;
  local.pathname = '/' + scratch;
  const db = postgres(local.href, { ssl: false, prepare: false, onnotice: () => {} });
  t.after(async () => {
    await db.end();
    await root`DROP DATABASE ${root(scratch)}`;
    await root.end();
  });
  const migration = async name => db.unsafe(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  await db.unsafe(`
    CREATE TABLE schools(id integer PRIMARY KEY);
    CREATE TABLE academic_years(id uuid PRIMARY KEY);
    CREATE TABLE classes(id uuid PRIMARY KEY, name text);
    CREATE TABLE sections(id uuid PRIMARY KEY, name text);
    CREATE TABLE school_settings(school_id integer, key text, value text);
    CREATE TABLE class_sections(id uuid PRIMARY KEY, class_id uuid, academic_year_id uuid, school_id integer, section_id uuid, deleted_at timestamptz);
    CREATE TABLE users(id uuid PRIMARY KEY, person_id uuid, school_id integer, account_status text DEFAULT 'active', deleted_at timestamptz);
    CREATE TABLE students(id uuid PRIMARY KEY, person_id uuid, school_id integer, status_id integer DEFAULT 1, deleted_at timestamptz);
    CREATE TABLE student_enrollments(id uuid PRIMARY KEY, student_id uuid, class_section_id uuid, school_id integer, academic_year_id uuid, status text DEFAULT 'active', deleted_at timestamptz);
    CREATE TABLE parents(id uuid PRIMARY KEY, person_id uuid, school_id integer, deleted_at timestamptz);
    CREATE TABLE student_parents(student_id uuid, parent_id uuid, school_id integer, deleted_at timestamptz);
    CREATE TABLE subjects(id uuid PRIMARY KEY, school_id integer, name text, deleted_at timestamptz);
    CREATE TYPE exam_status_enum AS ENUM ('scheduled', 'completed', 'cancelled');
    CREATE TABLE exams(id uuid PRIMARY KEY, name text, school_id integer, academic_year_id uuid, start_date date, end_date date,
      exam_type text DEFAULT 'special', status exam_status_enum DEFAULT 'scheduled', created_at timestamptz DEFAULT now(),
      timetable_published boolean DEFAULT false, timetable_published_at timestamptz, deleted_at timestamptz);
    CREATE TABLE exam_subjects(id uuid PRIMARY KEY, school_id integer, exam_id uuid REFERENCES exams(id) ON DELETE CASCADE,
      class_id uuid, class_section_id uuid, subject_id uuid, exam_date date, start_time time, end_time time,
      assessment_schema text DEFAULT 'consolidated', max_marks numeric DEFAULT 100, deleted_at timestamptz);
    CREATE TABLE marks(id uuid DEFAULT gen_random_uuid(), school_id integer, exam_subject_id uuid, student_enrollment_id uuid,
      marks_obtained numeric, is_absent boolean DEFAULT false, participation_marks numeric, written_work_marks numeric, project_work_marks numeric, slip_test_marks numeric);
    CREATE TABLE notification_preferences(school_id integer, user_id uuid, event_type text, channel text, is_enabled boolean, deleted_at timestamptz);
    INSERT INTO schools VALUES(1);
    INSERT INTO academic_years VALUES('${id(1)}');
    INSERT INTO classes VALUES('${id(2)}', '8');
    INSERT INTO sections VALUES('${id(3)}','A'),('${id(4)}','B');
    INSERT INTO class_sections VALUES('${id(5)}','${id(2)}','${id(1)}',1,'${id(3)}'),('${id(6)}','${id(2)}','${id(1)}',1,'${id(4)}');
    INSERT INTO users VALUES('${id(11)}','${id(21)}',1), ('${id(12)}','${id(22)}',1), ('${id(13)}','${id(23)}',1);
    INSERT INTO students VALUES('${id(31)}','${id(21)}',1), ('${id(32)}','${id(22)}',1);
    INSERT INTO student_enrollments VALUES('${id(41)}','${id(31)}','${id(5)}',1,'${id(1)}'), ('${id(42)}','${id(32)}','${id(6)}',1,'${id(1)}');
    INSERT INTO parents VALUES('${id(33)}','${id(23)}',1);
    INSERT INTO student_parents VALUES('${id(31)}','${id(33)}',1), ('${id(32)}','${id(33)}',1);
    INSERT INTO subjects VALUES('${id(51)}',1,'Math'), ('${id(52)}',1,'English');
    INSERT INTO exams VALUES('${id(61)}','Special 1',1,'${id(1)}','2099-01-05'), ('${id(62)}','Special 2',1,'${id(1)}','2099-02-01');
    INSERT INTO exam_subjects VALUES
      ('${id(71)}',1,'${id(61)}','${id(2)}',NULL,'${id(51)}','2099-01-05','09:00','10:00'),
      ('${id(72)}',1,'${id(61)}','${id(2)}','${id(5)}','${id(51)}','2099-01-05','10:00','11:00'),
      ('${id(73)}',1,'${id(62)}','${id(2)}',NULL,'${id(51)}','2099-02-01','09:30','12:30'),
      ('${id(74)}',1,'${id(62)}','${id(2)}','${id(5)}','${id(52)}','2099-02-01','14:30','16:00'),
      ('${id(75)}',1,'${id(62)}','${id(2)}','${id(6)}','${id(52)}','2099-02-02','11:00','12:00');
    INSERT INTO marks (school_id,exam_subject_id,student_enrollment_id,marks_obtained) VALUES
      (1,'${id(71)}','${id(41)}',11), (1,'${id(72)}','${id(41)}',82.25), (1,'${id(71)}','${id(42)}',0);
    UPDATE exams SET timetable_published = true WHERE id = '${id(61)}';
  `);
  await migration('20260912_v427_academic_calendar_engine.sql');
  await migration('20260912_v428_academic_calendar_hardening.sql');
  await migration('20260924_exam_timetable_publish_governance.sql');
  // The local cluster need not have the deployment's Supabase roles.
  const ddl = await readFile(new URL('../migrations/20261216_exam_timetable_alerts.sql', import.meta.url), 'utf8');
  await db.unsafe(ddl.replace(/^(REVOKE|GRANT).*$/gm, ''));
  const messages = [];
  const notify = async (users, type, params, context) => messages.push({ users, type, params, context });
  mock.module('../db.js', { defaultExport: db, namedExports: { supabase: {}, supabaseAdmin: {}, createRequestAuthClient: () => {} } });
  mock.module('../services/notificationService.js', { namedExports: { sendNotificationToUsers: notify, sendNotificationToUsersWithReport: notify } });
  const { processExamTimetableAlerts } = await import('../services/examTimetableAlerts.js');
  const { processPendingReminders } = await import('../services/calendarNotificationService.js');
  const { default: results } = await import('../routes/resultsRoutes.js');
  const app = express();
  app.use(express.json(), (req, res, next) => { req.user = { roles: ['admin'] }; req.schoolId = 1; next(); }, results);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  const request = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/exams/${id(62)}${path}`,
      { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).data;
  };
  const publish = published => request('POST', '/timetable/publish', { published });
  const tick = time => processExamTimetableAlerts({ db, notify, now: new Date(time) });
  const audience = () => messages.flatMap(m => m.users).sort();
  const everyone = [id(11), id(12), id(13)];
  const totals = await previousSpecialExamTotals(db, 1, { id: id(62), academic_year_id: id(1) }, [id(5), id(6)]);
  assert.equal(totals.get(`${id(5)}:${id(31)}`), 82.25);
  assert.equal(totals.get(`${id(6)}:${id(32)}`), 0);
  const backfilled = await db`SELECT * FROM exam_timetable_alerts`;
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].kind, 'REMINDER');
  // Match the catalog guards used by schools with the enhanced calendar.
  await db.unsafe(`
    ALTER TABLE calendar_events ADD COLUMN override_event_ids uuid[], ADD COLUMN override_reason text;
    CREATE TABLE daily_attendance(correction_reason text);
    CREATE TABLE attendance_report_finalizations(id uuid);
    CREATE TABLE attendance_calendar_alerts(id uuid);
    CREATE TABLE attendance_calendar_policies(school_id integer, effective_from date, revision int, notify_exams boolean, quiet_start time, quiet_end time);
    INSERT INTO school_settings VALUES(1,'attendance_calendar_v2_enabled','true');
    INSERT INTO attendance_calendar_policies VALUES(1,'2099-01-01',1,true,'22:00','10:00');
  `);
  await publish(true);
  await publish(true);
  assert.deepEqual(audience(), everyone);
  assert.ok(messages.every(m => m.type === 'EXAM_TIMETABLE_PUBLISHED' && /9:30 AM–12:30 PM.*IST/.test(m.params.message)));
  assert.equal((await db`SELECT * FROM calendar_events`).length, 3);
  assert.equal((await db`SELECT * FROM calendar_event_reminders`).length, 0);
  messages.length = 0;
  await db`INSERT INTO calendar_event_reminders (school_id, event_id, remind_at)
    SELECT school_id, id, now() - interval '1 minute' FROM calendar_events`;
  assert.equal(await processPendingReminders({ db, notify }), 3);
  assert.equal((await db`SELECT * FROM calendar_event_reminders WHERE status = 'CANCELLED'`).length, 3);
  assert.deepEqual(messages, [], 'legacy per-paper reminders are retired without dispatch');
  await tick('2099-01-31T03:59:59Z');
  assert.deepEqual(messages, []);
  await tick('2099-01-31T04:00Z');
  assert.deepEqual(messages, [], 'quiet hours postpone the reminder');
  const [deferred] = await db`SELECT due_at FROM exam_timetable_alerts WHERE exam_date = '2099-02-01'`;
  assert.equal(deferred.due_at.toISOString(), '2099-01-31T04:30:00.000Z');
  await Promise.all([tick('2099-01-31T04:30Z'), tick('2099-01-31T04:30Z')]);
  assert.deepEqual(audience(), everyone);
  assert.ok(messages.every(m => m.type === 'EXAM_TIMETABLE_REMINDER' && m.context.deliverOnce));
  assert.match(messages.find(m => m.users.includes(id(13))).params.message, /1 Feb 2099.*Math.*English.*2:30 PM–4:00 PM.*IST/);
  assert.doesNotMatch(messages.find(m => m.users.includes(id(12))).params.message, /English/);
  messages.length = 0;
  await db`UPDATE school_settings SET value = 'false' WHERE key = 'attendance_calendar_v2_enabled'`;
  await publish(false);
  await publish(false);
  assert.deepEqual(audience(), everyone);
  assert.ok(messages.every(m => m.type === 'EXAM_TIMETABLE_CANCELLED' && m.params.title === 'Special 2 timetable withdrawn'));
  messages.length = 0;
  await publish(true);
  assert.deepEqual(audience(), everyone);
  messages.length = 0;
  await tick('2099-01-31T05:00Z');
  assert.deepEqual(messages, [], 'republishing cannot repeat a sent reminder');
  await db`INSERT INTO notification_preferences VALUES (1,${id(11)},'EXAM_TIMETABLE_PUBLISHED','PUSH',false)`;
  await request('PUT', '', { status: 'cancelled' });
  await request('PUT', '', { status: 'cancelled' });
  assert.deepEqual(audience(), [id(12), id(13)]);
  assert.ok(messages.every(m => m.params.title === 'Special 2 cancelled' && !/English|Math/.test(m.params.message)));
  messages.length = 0;
  await tick('2099-02-01T05:30Z');
  assert.deepEqual(messages, [], 'cancelled exam must not remind');
  await request('PUT', '', { status: 'scheduled' });
  await publish(true);
  messages.length = 0;
  await request('PUT', '', { name: 'Special 2 (revised)' });
  assert.deepEqual(messages, [], 'draft cleanup is silent');
  await publish(true);
  messages.length = 0;
  await request('DELETE', '?force=true');
  assert.deepEqual(audience(), [id(12), id(13)]);
  assert.ok(messages.every(m => m.params.title === 'Special 2 (revised) cancelled'));
  await tick('2099-02-01T06:00Z');
  assert.deepEqual(audience(), [id(12), id(13)], 'deletion leaves no active reminders');
});
