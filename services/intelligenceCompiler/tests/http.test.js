import { getTeacherWorkload } from '../../../dist/intelligenceCompiler/schoolRecords.js';
import { openAILanguageProvider, prepareLanguageRequest } from '../../../dist/intelligenceCompiler/languageAssistance.js';
import { sarvamTeluguProvider } from '../../../dist/intelligenceCompiler/teluguVoice.js';
import { extendedIntents, reportsV2 } from '../../../dist/intelligenceCompiler/wireSchema.js';
import { capabilities } from '../../../dist/intelligenceCompiler/engine.js';
import { packs } from '../../../dist/intelligenceCompiler/parser.js';
import { completedPeriods } from '../../../dist/intelligenceCompiler/periods.js';
import { getFeeTrend } from '../../../dist/intelligenceCompiler/fees.js';
import { resolveScopes } from '../../../dist/intelligenceCompiler/repository.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import { createCompilerRouter } from '../../../routes/intelligenceCompilerRoutes.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const db = new PGlite();
let server;
let base;
let queryCount = 0;
const extraWireSamples = [];
const paidPrompts = [];
const voiceCalls = [];
let voiceUnavailable = false;
const fixture = name => readFile(new URL(name, import.meta.url), 'utf8');
before(async () => {
  await db.exec(await fixture('./fixtures.sql'));
  await db.exec(`INSERT INTO users SELECT fixture_id(n), 11, 'active', NULL FROM generate_series(36, 75) n;
    INSERT INTO user_roles SELECT fixture_id(n), fixture_id(12), 11, NULL FROM generate_series(36, 75) n;`);
  await db.exec(await fixture('../../../migrations/20261109_sic_conversations.sql'));
  await db.exec(await fixture('../../../migrations/20261109_sic_event_document_pages.sql'));
  await db.exec(await fixture('../../../migrations/20261109_sic_feedback.sql'));
  await db.exec(await fixture('../../../migrations/20261211_sic_language_usage.sql'));
  await db.exec(`
    INSERT INTO sic_event_document_pages (school_id, document_id, document_version, page_number, location_kind, body)
    VALUES (11, fixture_id(8111), 2, 3, 'page', 'Emergency procedures for the field trip. పాఠశాల భద్రత। स्कूल सुरक्षा।'),
           (11, fixture_id(8111), 1, 1, 'page', 'Obsolete old text'),
           (22, fixture_id(8114), 1, 1, 'page', 'Emergency other school')
  `);
  const app = express();
  app.use(express.json());
  // This supplies the production middleware's verified output contract. No live JWT is tested here.
  app.use((req, _res, next) => {
    const number = Number(req.get('x-test-user'));
    if (number) {
      const schoolId = (number === 3 || number === 15 || number === 20) ? 22 : 11;
      req.user = { internal_id: uuid(number), id: uuid(number), schoolId, roles: ['admin'] };
      req.schoolId = schoolId;
    }
    next();
  });
  app.use('/api/v1/intelligence', createCompilerRouter({
    transaction: run => db.transaction(tx => run({ query: async (text, params) => {
      queryCount++;
      return (await tx.query(text, params)).rows;
    } })),
  }, {
    androidWhisper: true,
    teluguVoiceProvider: async wav => {
      voiceCalls.push(wav.length);
      if (voiceUnavailable) throw new Error('provider timeout');
      return 'ఈరోజు 7B లో ఎంతమంది రాలేదు?';
    },
    languageProvider: async (prompt, identifiers) => {
      paidPrompts.push(prompt);
      const options = JSON.parse(prompt.match(/Options: (.*)\nQuestion:/u)[1]);
      const choice = options.find(item => item.report === 'attendance.count_absent')?.number ?? '0';
      assert.ok(identifiers.includes(choice));
      return { choice, input: 1_000, output: 100 };
    },
  }));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api/v1/intelligence`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.close();
});

async function request(path, { user = 1, method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', 'X-Test-User': String(user), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { http: res.status, body: await res.json(), headers: res.headers };
}
const ask = (text, user, extra = {}) => request('/query', { method: 'POST', user, body: { text, ...extra } });

test('anonymous, unverified context, teacher and corrupt role grants are denied', async () => {
  assert.equal((await request('/capabilities', { user: 0 })).http, 401);
  assert.equal((await request('/capabilities', { headers: { 'X-Active-Context': uuid(1) } })).http, 403);
  assert.equal((await request('/capabilities', { headers: { 'X-Staff-Portal-Id': uuid(1) } })).http, 403);
  assert.equal((await request('/capabilities', { user: 4 })).http, 403);
  assert.equal((await request('/capabilities', { user: 5 })).http, 403);
});

test('two schools and injected school IDs remain isolated through SQL', async () => {
  const text = 'attendance summary 2025-10-01';
  const a = await ask(text, 1, { school_id: 22 });
  const b = await ask(text, 3, { school_id: 11 });
  assert.equal(a.http, 200);
  assert.equal(a.body.school_id, 11);
  assert.deepEqual(a.body.data.answer.rows, [{ records: 3, present: 1, absent: 1, late: 0, half_day: 1, label: '', attendance_percentage: 50 }]);
  assert.equal(b.body.school_id, 22);
  assert.equal(b.body.data.answer.rows[0].records, 1);
  assert.equal(b.body.data.answer.rows[0].attendance_percentage, 0);
  assert.equal((await ask('attendance summary for class 7 2025-10-01', 3)).body.data.code, 'unknown_scope');
  assert.equal((await ask(`attendance summary for class ${uuid(81)} 2025-10-01`, 3)).body.data.code, 'unsupported');
  assert.equal((await ask(text, 1, { user_id: uuid(2) })).http, 400);
});

test('module-level permissions and deleted permission grants are checked live', async () => {
  assert.equal((await ask('list absent students 2025-10-01', 1)).http, 403);
  const adminList = await ask('list absent students 2025-10-01', 2);
  assert.deepEqual(adminList.body.data.answer.students, [{ name: 'Fallback Name', class_name: 'VIII', section_name: 'A' }]);
  await db.exec("UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(111)");
  assert.equal((await ask('count absent 2025-10-01', 1)).http, 403);
  await db.exec("UPDATE role_permissions SET deleted_at = NULL WHERE permission_id = fixture_id(111)");
});

test('the pipeline retains absolute date, switches language and returns chart provenance', async () => {
  const created = await request('/conversations', { method: 'POST', body: {} });
  assert.equal(created.http, 201);
  const conversation_id = created.body.data.id;
  const first = await ask('how many students were absent 2025-10-01', 1, { conversation_id });
  assert.equal(first.body.data.answer.absent, 1);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const second = await ask('౮ తరగతి సంగతి ఏమిటి?', 1, { conversation_id });
  assert.equal(second.body.data.locale, 'te-IN');
  assert.equal(second.body.data.answer.records, 2);
  const final = await ask('कक्षा 7 से तुलना करें।', 1, { conversation_id });
  assert.deepEqual(final.body.data.visualization, {
    type: 'bar', metric: 'absent', values: [{ label: 'VIII', value: 1 }, { label: 'Class 7', value: 0 }],
  });
  const direct = await ask('compare class 8 and class 7 attendance 2025-10-01');
  assert.deepEqual(direct.body.data.visualization, {
    type: 'bar', metric: 'attendance_percentage', values: [{ label: 'VIII', value: 25 }, { label: 'Class 7', value: 100 }],
  });
  assert.deepEqual(final.body.data.source.date_range, { from: '2025-10-01', to: '2025-10-01' });
  assert.equal(final.body.data.source.record_count, 3);
  const metadata = await request(`/conversations/${conversation_id}`);
  assert.equal(metadata.body.data.last_intent, 'attendance.compare_classes');
  assert.equal(metadata.body.data.state, undefined);
  for (const user of [2, 3]) {
    assert.equal((await request(`/conversations/${conversation_id}`, { user })).http, 404);
    assert.equal((await request(`/conversations/${conversation_id}`, { user, method: 'DELETE' })).http, 404);
    assert.equal((await ask('and yesterday', user, { conversation_id })).http, 404);
    assert.equal((await request('/conversations', { user })).body.data.items.length, 0);
  }
  const { rows: [row] } = await db.query('SELECT state FROM sic_conversations WHERE id = $1', [conversation_id]);
  assert.equal(row.state.time_range.from, '2025-10-01');
  assert.equal(JSON.stringify(row.state).includes('Fallback Name'), false);
  assert.equal((await request(`/conversations/${conversation_id}`, { method: 'DELETE' })).http, 200);
  assert.equal((await ask('and yesterday', 1, { conversation_id })).http, 404);
});

test('expired sessions are inaccessible and browser roles cannot read the state table', async () => {
  const { body } = await request('/conversations', { method: 'POST', body: {} });
  await db.query("UPDATE sic_conversations SET expires_at = now() - interval '1 minute' WHERE id = $1", [body.data.id]);
  assert.equal((await request(`/conversations/${body.data.id}`)).http, 404);
  await db.exec('SET ROLE authenticated');
  await assert.rejects(db.query('SELECT * FROM sic_conversations'), { code: '42501' });
  await db.exec('RESET ROLE');
});

test('unmarked scope differs from a zero-absence scope and SQL text is inert', async () => {
  const zero = await ask('count absent in class 7 2025-10-01');
  assert.equal(zero.body.data.answer.absent, 0);
  assert.equal(zero.body.data.source.record_count, 1);
  const noMarks = await ask('attendance summary 2025-10-02');
  assert.equal(noMarks.body.data.answer.rows[0].attendance_percentage, null);
  assert.equal(noMarks.body.data.source.record_count, 0);
  assert.equal((await ask("count absent 2025-10-01; SELECT * FROM users")).body.data.code, 'unsupported');
  assert.equal((await ask('count absent 2025-10-01', 1, { intent: 'users.list' })).http, 400);
});

test('absence lists return at most 50 names and keep the full count', async () => {
  await db.exec(`
    INSERT INTO persons (id, school_id, display_name, first_name)
    SELECT fixture_id(n), 11, 'Student ' || n, 'Student' FROM generate_series(1000, 1050) AS n;
    INSERT INTO students (id, school_id, person_id, admission_date)
    SELECT fixture_id(n + 1000), 11, fixture_id(n), '2025-06-01' FROM generate_series(1000, 1050) AS n;
    INSERT INTO student_enrollments (id, school_id, student_id, class_section_id, academic_year_id, start_date)
    SELECT fixture_id(n + 2000), 11, fixture_id(n + 1000), fixture_id(801), fixture_id(301), '2025-10-03'
      FROM generate_series(1000, 1050) AS n;
    INSERT INTO daily_attendance (student_enrollment_id, school_id, attendance_date, status)
    SELECT fixture_id(n + 2000), 11, '2025-10-03', 'absent' FROM generate_series(1000, 1050) AS n;
  `);
  const { body } = await ask('list absent students 2025-10-03', 2);
  assert.equal(body.data.answer.students.length, 50);
  assert.equal(body.data.answer.absent, 51);
  assert.equal(body.data.answer.incomplete, true);
  const repeat = await ask('list absent students 2025-10-03', 2);
  assert.deepEqual(repeat.body.data.answer, body.data.answer);
});

test('fee summaries preserve decimal amounts, ledger rules, tenant and day boundaries', async () => {
  assert.equal((await ask('fee collection 2025-10-01', 1)).http, 403);
  const { body, http } = await ask('fee collection 2025-10-01', 2, { school_id: 22 });
  assert.equal(http, 200);
  assert.equal(body.data.answer.total_collected, '160.70');
  assert.equal(body.data.source.record_count, 4);
  assert.deepEqual(body.data.answer.ledgers, [
    { ledger: 'arrears', total_collected: '30.40', transaction_count: 1 },
    { ledger: 'transport', total_collected: '50.25', transaction_count: 1 },
    { ledger: 'tuition', total_collected: '80.05', transaction_count: 2 },
  ]);
  assert.equal(body.data.source.module, 'fees');
  assert.equal((await ask('fee collection 2025-10-03', 2)).body.data.answer.total_collected, '0.00');
  const range = await ask('fee collection 2025-10-01 to 2025-10-02', 2);
  assert.equal(range.body.data.answer.total_collected, '190.70');
  const started = await request('/conversations', { user: 2, method: 'POST', body: {} });
  const conversation_id = started.body.data.id;
  await ask('fee collection 2025-10-01', 2, { conversation_id });
  const next = await ask('and 2025-10-02', 2, { conversation_id });
  assert.equal(next.body.data.intent, 'fees.collection_summary');
  assert.equal(next.body.data.answer.total_collected, '30.00');
});

test('overdue installments and cross-module absences use tenant-safe current balances', async () => {
  const text = 'list absent students in class 8 2025-10-01 with overdue school fees';
  assert.equal((await ask(text, 1)).http, 403);
  const response = await ask(text, 2, { school_id: 22 });
  assert.equal(response.http, 200);
  const { answer, source } = response.body.data;
  assert.equal(answer.total_due, '70.25');
  assert.equal(answer.student_count, 1);
  assert.deepEqual(answer.students, [{ name: 'Fallback Name', due: '70.25' }]);
  assert.equal(source.module, 'attendance_and_fees');
  assert.deepEqual(source.date_range, { from: '2025-10-01', to: '2025-10-01' });
  assert.notEqual(answer.as_of, source.date_range.to);
  const school = await ask('overdue school fees', 2);
  assert.equal(school.http, 200);
  assert.equal(school.body.data.answer.total_due, '100.25');
  assert.equal(school.body.data.answer.student_count, 2);
});

test('module summaries enforce scope and use owning module records', async () => {
  for (const [text, expected] of [
    ['school overview', { active_students: 56, active_staff: 1 }],
    ['transport summary', { active_routes: 1, active_buses: 1 }],
    ['admission applications 2025-10-01', { submitted_applications: 1 }],
    ['staff attendance 2025-10-01', { staff_present: 0, staff_absent: 0, staff_late: 1, staff_half_day: 0 }],
    ['published exam results 2025-10-01', { published_exams: 1 }],
    ['pending approvals', { pending_approvals: 1 }],
    ['unread notifications', { unread_notifications: 1 }],
    ['academic progress summary', { academic_plans: 1, academic_plans_at_risk: 1,
      academic_actual_progress: 40.5, academic_expected_progress: 55.5 }],
  ]) {
    const reply = await ask(text, 2, { school_id: 22 });
    assert.equal(reply.http, 200, text);
    assert.deepEqual(Object.fromEntries(reply.body.data.answer.metrics.map(({ key, value }) => [key, value])), expected, text);
  }
  assert.equal((await ask('transport summary', 1)).http, 403);
  assert.equal((await ask('pending approvals', 1)).body.data.answer.metrics[0].value, 1);
});

test('event document search enforces access level, current version and school isolation', async () => {
  const search = 'search event documents for emergency';
  const principal = await ask(search, 1, { school_id: 22 });
  assert.equal(principal.http, 200);
  const matches = principal.body.data.answer.documents;
  assert.deepEqual(matches.map(doc => doc.id), [uuid(8111), uuid(8112)]);
  assert.equal(matches[0].page, 3);
  assert.match(matches[0].excerpt, /Emergency/);
  assert.equal(matches[1].indexed, false);
  assert.equal((await ask(search, 2)).body.data.answer.documents.length, 3);
  assert.equal((await ask(search, 3)).http, 403);
  assert.deepEqual((await ask('search event documents for obsolete', 1)).body.data.answer.documents, []);
  assert.deepEqual((await ask('ఈవెంట్ పత్రాల్లో వెతుకు పాఠశాల', 1)).body.data.answer.documents.map(doc => doc.id), [uuid(8111)]);
  assert.deepEqual((await ask('कार्यक्रम के दस्तावेज़ खोजें सुरक्षा', 1)).body.data.answer.documents.map(doc => doc.id), [uuid(8111)]);
});

test('student profiles and timetables verify ownership and date overrides', async () => {
  const profile = await ask('student profile for admission number ADM-142', 2);
  assert.equal(profile.http, 200);
  assert.equal(profile.body.data.answer.student.name, 'Fallback Name');
  assert.equal((await ask('student profile for admission number ADM-144', 2)).body.data.code, 'student_not_found');
  assert.equal((await ask('student profile for admission number ADM-142', 1)).http, 403);
  assert.equal((await ask('timetable for class 8 2025-10-01', 2)).body.data.code, 'section_required');
  const timetable = await ask('timetable for class 8 A 2025-10-01', 2);
  assert.equal(timetable.http, 200);
  assert.deepEqual(timetable.body.data.answer.slots, [
    { period: 1, subject: 'Mathematics', teacher: 'Cover Teacher', starts_at: '09:00:00', ends_at: '09:45:00', room: null },
  ]);
  const workload = await ask('teacher workload 2025-10-01', 8);
  assert.equal(workload.http, 200);
  assert.deepEqual(workload.body.data.answer.teachers, [{ teacher: 'Cover Teacher', periods: 1 }]);
  assert.equal((await ask('teacher workload 2025-10-02', 8)).body.data.answer.period_count, 0);
  const holiday = await ask('timetable for class 8 A 2025-10-02', 2);
  assert.equal(holiday.body.data.answer.reason, 'Holiday fixture');
  assert.deepEqual(holiday.body.data.answer.slots, []);
});

test('feedback is owned, scoped to the latest answer and excludes raw text', async () => {
  const conversation = await request('/conversations', { method: 'POST', body: {}, user: 7 });
  const conversation_id = conversation.body.data.id;
  const first = await ask('count absent 2025-10-01', 7, { conversation_id });
  const body = { conversation_id, message_id: first.body.data.message_id, rating: 'helpful' };
  for (const user of [2, 3]) assert.equal((await request('/feedback', { method: 'POST', body, user })).http, 404);
  assert.equal((await request('/feedback', { method: 'POST', user: 7, body: { ...body, comment: 'raw text' } })).http, 400);
  assert.equal((await request('/feedback', { method: 'POST', body, user: 7 })).http, 200);
  await ask('search event documents for emergency', 7, { conversation_id });
  assert.equal((await request('/feedback', { method: 'POST', body, user: 7 })).http, 404);
  const { rows: [row] } = await db.query('SELECT state, feedback FROM sic_conversations WHERE id = $1', [conversation_id]);
  assert.deepEqual(row, { state: null, feedback: null });
});

test('attendance warning report uses the tenant rule without dispatching or defaulting', async () => {
  const warnings = await ask('attendance warnings 2025-10-01', 7);
  assert.equal(warnings.http, 200);
  assert.equal(warnings.body.data.answer.evaluated, 3);
  assert.equal(warnings.body.data.answer.warning, 1);
  assert.equal(warnings.body.data.answer.critical, 1);
  assert.equal(warnings.body.data.answer.rule.warning_threshold, 75);
  assert.equal((await ask('attendance warnings 2025-10-01', 3)).body.data.code, 'rule_unavailable');
});

test('published exam averages use the section paper and only graded tenant marks', async () => {
  const text = 'published exam performance for class 8 A 2025-10-01';
  assert.equal((await ask(text, 7)).http, 403);
  const reply = await ask(text, 8);
  assert.equal(reply.http, 200);
  assert.equal(reply.body.data.answer.exam, 'Term One');
  assert.deepEqual(reply.body.data.answer.subjects, [
    { subject: 'Mathematics', graded: 1, average_marks: 60, maximum_marks: 80, average_percentage: 75 },
  ]);
  assert.equal((await ask('published exam performance for class 8 A 2025-10-02', 8)).body.data.code, 'exam_not_found');
});

test('admission growth compares the last two complete calendar periods', async () => {
  await db.exec(`
    DELETE FROM admission_applications;
    INSERT INTO admission_applications VALUES
      (11, (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata', NULL),
      (11, (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata', NULL),
      (11, (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 month 1 day') AT TIME ZONE 'Asia/Kolkata', NULL),
      (11, date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata', NULL),
      (22, (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata', NULL)
  `);
  const reply = await ask('monthly admission application growth', 8);
  assert.equal(reply.http, 200);
  assert.equal(reply.body.data.answer.current.count, 2);
  assert.equal(reply.body.data.answer.previous.count, 1);
  assert.equal(reply.body.data.answer.growth_percentage, 100);
  const quarter = await ask('quarterly admission application growth', 8);
  assert.equal(quarter.http, 200);
  assert.equal(quarter.body.data.answer.period, 'quarter');
  assert.equal(quarter.body.data.answer.previous.from.endsWith('-01'), true);
});

test('class attendance groups a single school and keeps missing data distinct', async () => {
  const result = await ask('class attendance breakdown 2025-10-01', 9);
  assert.equal(result.http, 200);
  assert.equal(result.body.data.source.record_count, 3);
  assert.deepEqual(result.body.data.answer.classes.map(row => [row.class_name, row.records, row.attendance_percentage]),
    [['Class 7', 1, 100], ['VIII', 2, 25]]);
  const empty = await ask('class attendance breakdown 2025-10-02', 9);
  assert.deepEqual(empty.body.data.answer.classes, []);
});

test('student attendance checks both permissions, exact identity and tenant boundary', async () => {
  const text = 'attendance for admission number ADM-142 2025-10-01';
  assert.equal((await ask(text, 7)).http, 403);
  const result = await ask(text, 9, { school_id: 22 });
  assert.equal(result.http, 200);
  assert.equal(result.body.data.answer.student_name, 'Fallback Name');
  assert.equal(result.body.data.answer.records, 1);
  assert.equal(result.body.data.answer.absent, 1);
  assert.equal(result.body.data.answer.attendance_percentage, 0);
  const empty = await ask('attendance for admission number ADM-142 2025-10-02', 9);
  assert.equal(empty.body.data.answer.attendance_percentage, null);
  assert.equal((await ask('attendance for admission number ADM-144 2025-10-01', 9)).body.data.code, 'student_not_found');
});

test('quarterly fee trend makes one database round trip and retains exact ledger values', async () => {
  let statements = 0;
  const adapter = { query: async (sql, params) => {
    statements++;
    return (await db.query(sql, params)).rows;
  } };
  const result = await getFeeTrend(adapter, 11, '2026-01-10', 'quarter');
  assert.equal(statements, 1);
  assert.equal(result.previous.from, '2025-07-01');
  assert.equal(result.previous.total_collected, '10.00');
  assert.equal(result.current.total_collected, '190.70');
  assert.equal(result.change, '180.70');
  assert.equal(result.current.ledgers.length, 3);
  assert.equal((await ask('monthly fee collection trend', 7)).http, 403);
  const api = await ask('quarterly fee collection trend', 9);
  assert.equal(api.http, 200);
  assert.equal(api.body.data.answer.period, 'quarter');
});

test('batched class matching returns per-scope candidates in one database round trip', async () => {
  let statements = 0;
  const adapter = { query: async (sql, params) => {
    statements++;
    return (await db.query(sql, params)).rows;
  } };
  const result = await resolveScopes(adapter, 11, [{ grade: 8, section: 'A' }, { grade: 7 }],
    { from: '2025-10-01', to: '2025-10-01' });
  assert.equal(statements, 1);
  assert.deepEqual(result.map(matches => matches.map(match => match.label)), [['VIII / A'], ['Class 7']]);
});

test('attendance trends keep complete calendar windows and preserve empty periods', async () => {
  const { rows: [clock] } = await db.query("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today");
  const { previous, current } = completedPeriods(clock.today, 'month');
  await db.query(`
    INSERT INTO academic_years VALUES (fixture_id(8601), 11, $1, $2, NULL);
  `, [previous.from, current.to]);
  await db.query(`
    INSERT INTO class_sections VALUES (fixture_id(8602), 11, fixture_id(81), fixture_id(101), fixture_id(8601), NULL)
  `);
  await db.query(`
    INSERT INTO student_enrollments (id, school_id, student_id, class_section_id, academic_year_id, start_date)
    VALUES (fixture_id(8603), 11, fixture_id(141), fixture_id(8602), fixture_id(8601), $1)
  `, [previous.from]);
  await db.query(`
    INSERT INTO daily_attendance (student_enrollment_id, school_id, attendance_date, status)
    VALUES (fixture_id(8603), 11, $1, 'half_day')
  `, [current.from]);
  const result = await ask('monthly attendance trend for class 8 A', 9);
  assert.equal(result.http, 200);
  assert.deepEqual(result.body.data.answer.periods.map(period => period.attendance_percentage), [null, 50]);
  assert.equal(result.body.data.answer.change_pp, null);
  assert.deepEqual(result.body.data.source.date_range, { from: previous.from, to: current.to });
});

test('daily attendance preserves unmarked calendar dates and respects class scope', async () => {
  const result = await ask('2025-10-01 से 2025-10-03 कक्षा 8 की दिनवार उपस्थिति', 9);
  assert.equal(result.http, 200);
  assert.equal(result.body.data.locale, 'hi-IN');
  assert.deepEqual(result.body.data.answer.days.map(row => [row.date, row.records, row.attendance_percentage]),
    [['2025-10-01', 2, 25], ['2025-10-02', 0, null], ['2025-10-03', 51, 0]]);
});

test('fee payment methods reconcile with posted collection and preserve permissions', async () => {
  const question = 'fee collections by payment method 2025-10-01';
  assert.equal((await ask(question, 7)).http, 403);
  const result = await ask(question, 9, { school_id: 22 });
  assert.equal(result.http, 200);
  assert.deepEqual(result.body.data.answer.methods, [
    { method: 'upi', transaction_count: 2, total_collected: '80.65' },
    { method: 'cash', transaction_count: 2, total_collected: '80.05' },
  ]);
  assert.equal(result.body.data.source.record_count, 4);
});

test('operational queries: unmarked classes, staff leave, admissions pipeline, transport capacity, approval breakdown, parent meeting brief, morning briefing', async () => {
  const unmarked = await ask('unmarked attendance classes 2025-10-04', 10);
  const holiday = await ask('unmarked attendance classes 2025-10-02', 10);
  assert.equal(holiday.body.data.answer.registers_expected, false);
  assert.deepEqual(holiday.body.data.answer.classes, []);
  assert.equal(unmarked.http, 200);
  assert.equal(unmarked.body.data.intent, 'attendance.unmarked_classes');
  assert.ok(unmarked.body.data.answer.class_count >= 2);
  assert.ok(unmarked.body.data.answer.classes.some(c => c.class_name === 'Class 7'));

  const staffLeave = await ask('staff on approved leave 2025-10-01', 10);
  assert.equal(staffLeave.http, 200);
  assert.equal(staffLeave.body.data.intent, 'staff.on_leave');
  assert.equal(staffLeave.body.data.answer.staff_count, 1);
  assert.equal(staffLeave.body.data.answer.staff[0].name, 'Alpha');

  const staffLeave22 = await ask('staff on approved leave 2025-10-01', 3);
  assert.equal(staffLeave22.http, 200);
  assert.equal(staffLeave22.body.data.answer.staff_count, 1);
  assert.equal(staffLeave22.body.data.answer.staff[0].name, 'Private B');

  // Teacher is denied
  assert.equal((await ask('staff on approved leave 2025-10-01', 4)).http, 403);

  // 3. Admission stage summary
  await db.exec(`
    INSERT INTO admission_applications (school_id, submitted_at, deleted_at, status) VALUES
      (11, now(), NULL, 'UNDER_REVIEW'),
      (11, now(), NULL, 'OFFERED');
  `);
  const stages = await ask('admission applications by stage', 10);
  assert.equal(stages.http, 200);
  assert.equal(stages.body.data.intent, 'admissions.stage_summary');
  assert.ok(stages.body.data.answer.stages.length >= 2);
  assert.ok(stages.body.data.answer.total_applications >= 3);

  const transportCap = await ask('transport route capacity', 10);
  assert.equal(transportCap.http, 200);
  assert.equal(transportCap.body.data.intent, 'transport.route_capacity');
  assert.equal(transportCap.body.data.answer.route_count, 1);
  assert.equal(transportCap.body.data.answer.routes[0].route_name, 'North Route');
  assert.equal(transportCap.body.data.answer.routes[0].bus_no, 'BUS-01');
  assert.equal(transportCap.body.data.answer.routes[0].assigned_students, 2);
  assert.equal(transportCap.body.data.answer.routes[0].is_over_capacity, false);

  const approvals = await ask('pending approvals by type', 10);
  assert.equal(approvals.http, 200);
  assert.equal(approvals.body.data.intent, 'administration.approvals_breakdown');
  assert.ok(approvals.body.data.answer.types.length >= 1);
  assert.equal(approvals.body.data.answer.pending_count, 1);
  assert.equal(approvals.body.data.answer.types[0].type, 'fee_payment_deletion');
  assert.equal(approvals.body.data.answer.types[0].count, 1);

  const brief = await ask('parent meeting brief for admission number ADM-142', 10);
  assert.equal(brief.http, 200);
  assert.equal(brief.body.data.intent, 'students.parent_meeting_brief');
  assert.equal(brief.body.data.answer.student.name, 'Fallback Name');
  assert.ok('attendance' in brief.body.data.answer);
  assert.ok('exams' in brief.body.data.answer);

  const briefMissing = await ask('parent meeting brief for admission number ADM-999', 10);
  assert.equal(briefMissing.body.data.status, 'clarification');
  assert.equal(briefMissing.body.data.code, 'student_not_found');

  const morning = await ask('morning briefing 2025-10-01', 10);
  assert.equal(morning.http, 200);
  assert.equal(morning.body.data.intent, 'school.morning_briefing');
  assert.ok('student_attendance' in morning.body.data.answer);
  assert.ok('staff_attendance' in morning.body.data.answer);
  const result = morning.body.data.answer;
  assert.equal(result.registers.class_count, 0);
  assert.equal(result.student_attendance.records, 3);
  assert.equal(result.staff_attendance.metrics.find(metric => metric.key === 'staff_late').value, 1);
  assert.equal(result.approvals, null);
  assert.equal(result.historical_approvals_unavailable, true);
  assert.equal(result.exams.papers[0].subject, 'Mathematics');
  assert.equal(result.transport.routes[0].status, 'scheduled');
});

test('published exam schedule and morning routes isolate tenants, omit corrupt joins and distinguish missing records', async () => {
  const exams = 'scheduled exams 2025-10-01';
  const trips = 'morning bus departure exceptions 2025-10-01';
  const [first, other, scheduled, started] = await Promise.all([
    ask(exams, 8, { school_id: 22 }), ask(exams, 15, { school_id: 11 }),
    ask(trips, 8, { school_id: 22 }), ask(trips, 15, { school_id: 11 }),
  ]);
  assert.deepEqual(first.body.data.answer.papers, [
    { exam: 'Term One', subject: 'Mathematics', class_name: 'VIII', section_name: null, date: '2025-10-01', starts_at: '09:30:00' },
  ]);
  assert.equal(other.body.data.answer.papers[0].exam, 'Other school exam');
  assert.equal(scheduled.body.data.answer.routes[0].status, 'scheduled');
  assert.equal(started.body.data.answer.exception_count, 0);
  const missing = await ask('morning bus departure exceptions 2025-10-02', 8);
  assert.equal(missing.body.data.answer.routes[0].status, 'unrecorded');
  assert.equal(missing.body.data.source.record_count, 0);
  await db.exec('UPDATE exams SET timetable_version = 2 WHERE id = fixture_id(8501)');
  try {
    assert.equal((await ask(exams, 8)).body.data.answer.paper_count, 0);
  } finally {
    await db.exec('UPDATE exams SET timetable_version = 1 WHERE id = fixture_id(8501)');
  }
  assert.equal((await ask(exams, 19)).http, 403);
  assert.equal((await ask(trips, 19)).http, 403);
  await db.exec("INSERT INTO permissions VALUES (fixture_id(119), 11, 'exams.view', NULL); INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(119), 11, NULL)");
  try {
    const authorized = await ask('morning briefing 2025-10-01', 19);
    assert.equal(authorized.body.data.answer.exams.paper_count, 1);
    assert.equal(authorized.body.data.answer.transport, null);
    await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(119)');
    const restricted = await ask('morning briefing 2025-10-01', 19);
    assert.equal(restricted.body.data.answer.exams, null);
    assert.equal(restricted.body.data.answer.student_attendance.records, 3);
    assert.equal((await request('/capabilities', { user: 19 })).body.data.intents.includes('exams.schedule'), false);
  } finally {
    await db.exec('DELETE FROM role_permissions WHERE permission_id = fixture_id(119); DELETE FROM permissions WHERE id = fixture_id(119)');
  }
});

test('repeated absence counts distinct working days with both grants and rechecks drill-down permissions', async () => {
  await db.exec(`
    INSERT INTO daily_attendance VALUES
      (fixture_id(242), 11, '2025-10-02', 'absent', NULL),
      (fixture_id(242), 11, '2025-10-03', 'absent', NULL),
      (fixture_id(242), 11, '2025-10-05', 'absent', NULL),
      (fixture_id(244), 22, '2025-10-03', 'absent', NULL),
      (fixture_id(244), 11, '2025-10-04', 'absent', NULL);
  `);
  try {
    const askText = 'students absent at least 2 working days in Class 8 A 2025-10-01 to 2025-10-05';
    const first = await ask(askText, 23, { school_id: 22 });
    assert.equal(first.http, 200);
    assert.deepEqual(first.body.data.answer.students, [{ name: 'Fallback Name', absent_days: 2, dates: ['2025-10-01', '2025-10-03'] }]);
    assert.equal(first.body.data.answer.working_days, 3);
    assert.equal(first.body.data.answer.days_with_marks, 2);
    const other = await ask(askText, 15, { school_id: 11 });
    assert.equal(other.body.data.answer.students[0].name, 'Private B');
    assert.equal((await ask(askText, 19)).http, 403);
    const missing = await ask('students absent at least 2 working days 2025-10-07 to 2025-10-08', 23);
    assert.equal(missing.body.data.answer.days_with_marks, 0);
    assert.equal(missing.body.data.source.record_count, 0);
    const { body } = await request('/conversations', { user: 19, method: 'POST', body: {} });
    const conversation_id = body.data.id;
    await ask('count absent 2025-10-01', 19, { conversation_id });
    assert.equal((await ask('show the students behind that total', 19, { conversation_id })).http, 403);
    await db.exec('INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(112), 11, NULL)');
    try {
      const listed = await ask('show the students behind that total', 19, { conversation_id });
      assert.equal(listed.body.data.answer.students[0].name, 'Fallback Name');
      await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(112)');
      assert.equal((await ask(askText, 19)).http, 403);
    } finally {
      await db.exec('DELETE FROM role_permissions WHERE permission_id = fixture_id(112)');
    }
  } finally {
    await db.exec("DELETE FROM daily_attendance WHERE attendance_date BETWEEN '2025-10-02' AND '2025-10-05'");
  }
});

test('approval ages use elapsed time, and staff directory access does not grant school-wide leave access', async () => {
  const queue = await ask('pending approvals by type and age', 23, { school_id: 22 });
  assert.deepEqual(queue.body.data.answer.types, [
    { type: 'fee_payment_deletion', count: 1, under_one_day: 0, one_to_six_days: 0, seven_days_or_more: 1, unknown_age: 0 },
  ]);
  const other = await ask('pending approvals by type and age', 15, { school_id: 11 });
  assert.equal(other.body.data.answer.types[0].under_one_day, 1);
  await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(224)');
  try {
    assert.equal((await ask('staff on approved leave tomorrow', 3)).http, 403);
  } finally {
    await db.exec('UPDATE role_permissions SET deleted_at = NULL WHERE permission_id = fixture_id(224)');
  }
});

test('cohort comparison uses the same published subject paper, date-eligible rosters, and live result permissions', async () => {
  const question = 'compare Class 8 A and 8 B in the latest published maths exam as of 2025-10-04';
  const a = await ask(question, 23, { school_id: 22 });
  assert.equal(a.http, 200);
  assert.equal(a.body.data.answer.exam, 'Term One');
  assert.deepEqual(a.body.data.answer.cohorts.map(({ graded, absent, missing, average_percentage, pass_percentage }) =>
    [graded, absent, missing, average_percentage, pass_percentage]), [[1, 1, 1, 75, 100], [1, 0, 0, 81, 100]]);
  assert.equal(a.body.data.source.record_count, 3);
  const b = await ask(question, 15, { school_id: 11 });
  assert.equal(b.body.data.answer.exam, 'Other school exam');
  assert.deepEqual(b.body.data.answer.cohorts.map(row => row.average_percentage), [null, 44]);
  assert.equal((await ask(question, 19)).http, 403);
  await db.exec("INSERT INTO permissions VALUES (fixture_id(120), 11, 'results.view', NULL); INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(120), 11, NULL)");
  try {
    assert.equal((await ask(question, 19)).http, 200);
    await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(120)');
    assert.equal((await ask(question, 19)).http, 403);
  } finally {
    await db.exec('DELETE FROM role_permissions WHERE permission_id = fixture_id(120); DELETE FROM permissions WHERE id = fixture_id(120)');
  }
  await db.exec('UPDATE exam_subjects SET exam_date = NULL WHERE id = fixture_id(8503)');
  try {
    const unknown = await ask(question, 23);
    assert.equal(unknown.body.data.answer.cohorts[0].missing, null);
  } finally {
    await db.exec("UPDATE exam_subjects SET exam_date = '2025-10-02' WHERE id = fixture_id(8503)");
  }
  assert.equal((await ask(question.replace('2025-10-04', '2025-09-30'), 23)).body.data.code, 'exam_not_found');
});

test('management report preserves exact finance values and per-metric dates and needs all four module grants', async () => {
  await db.exec("INSERT INTO admission_applications (school_id, submitted_at, status) VALUES (11, '2025-10-01 07:00+05:30', 'SUBMITTED')");
  const question = 'management report 2025-10-01';
  const { body } = await request('/conversations', { user: 24, method: 'POST', body: {} });
  const conversation_id = body.data.id;
  const first = await ask(question, 24, { conversation_id, school_id: 22 });
  assert.equal(first.http, 200);
  assert.equal(first.body.data.answer.current.fees.total_collected, '160.70');
  assert.equal(first.body.data.answer.current.attendance.attendance_percentage, 50);
  assert.equal(first.body.data.answer.current.admissions.submitted, 1);
  assert.equal(first.body.data.answer.academics.source.record_count, 1);
  assert.notEqual(first.body.data.answer.academics.source.date_range.from, '2025-10-01');
  const next = await ask('compare with last year', 24, { conversation_id });
  assert.equal(next.body.data.answer.previous.attendance.attendance_percentage, null);
  assert.equal(next.body.data.answer.previous.fees.total_collected, '0.00');
  assert.deepEqual(next.body.data.answer.previous.fees.source.date_range, { from: '2024-10-01', to: '2024-10-01' });
  const leap = await ask('management report 2024-02-29', 24, { conversation_id });
  assert.equal(leap.http, 200);
  const leapComparison = await ask('compare with last year', 24, { conversation_id });
  assert.deepEqual(leapComparison.body.data.answer.previous.fees.source.date_range, { from: '2023-02-28', to: '2023-02-28' });
  const other = await ask(question, 15, { school_id: 11 });
  assert.equal(other.body.data.answer.current.attendance.absent, 1);
  assert.equal(other.body.data.answer.academics.source.record_count, 0);
  assert.equal((await ask(question, 19)).http, 403);
  await db.exec(`
    INSERT INTO permissions VALUES (fixture_id(121), 11, 'fees.view', NULL),
      (fixture_id(122), 11, 'admissions.view', NULL), (fixture_id(123), 11, 'academic_planner.risk', NULL);
    INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(121), 11, NULL),
      (fixture_id(11), fixture_id(122), 11, NULL), (fixture_id(11), fixture_id(123), 11, NULL);
  `);
  try {
    assert.equal((await ask(question, 19)).http, 200);
    await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(121)');
    assert.equal((await ask(question, 19)).http, 403);
    assert.equal((await request('/capabilities', { user: 19 })).body.data.intents.includes('school.management_report'), false);
  } finally {
    await db.exec('DELETE FROM role_permissions WHERE permission_id IN (fixture_id(121), fixture_id(122), fixture_id(123)); DELETE FROM permissions WHERE id IN (fixture_id(121), fixture_id(122), fixture_id(123))');
  }
});

test('parent briefs honor term windows, ambiguous names, verified identity, and results grants', async () => {
  const question = 'parent meeting brief for admission number ADM-141 this term';
  const a = await ask(question, 23, { school_id: 22 });
  assert.equal(a.http, 200);
  assert.equal(a.body.data.answer.period_name, 'Current term');
  assert.equal(a.body.data.answer.exams.average_exam_percentage, 80);
  assert.equal(a.body.data.answer.exams.papers[0].exam, 'Current exam');
  assert.equal(a.body.data.answer.interventions.interventions[0].action_type, 'PARENT_COMMUNICATION');
  assert.equal(a.body.data.answer.interventions.record_count, 1);
  assert.equal((await ask(question, 15)).body.data.code, 'student_not_found');
  const b = await ask('parent meeting brief for student named Private B', 15, { school_id: 11 });
  assert.equal(b.body.data.answer.interventions.interventions[0].action_type, 'TEACHER_REVIEW');
  const last = await ask(question.replace('this term', 'last term'), 23);
  assert.equal(last.body.data.answer.period_name, 'Previous term');
  assert.equal(last.body.data.answer.exams.exam_papers_graded, 0);
  assert.equal(last.body.data.answer.interventions.interventions[0].action_type, 'ADDITIONAL_PRACTICE');
  await db.exec("UPDATE persons SET display_name = 'Alpha' WHERE id = fixture_id(43)");
  try {
    const duplicate = await ask('parent meeting brief for student named Alpha', 23);
    assert.equal(duplicate.body.data.code, 'student_ambiguous');
    assert.equal(duplicate.body.data.answer, undefined);
  } finally {
    await db.exec("UPDATE persons SET display_name = 'Gamma' WHERE id = fixture_id(43)");
  }
  assert.equal((await ask(question, 7)).http, 403);
  await db.exec(`
    INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(112), 11, NULL);
    INSERT INTO permissions VALUES (fixture_id(120), 11, 'results.view', NULL);
    INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(120), 11, NULL);
  `);
  try {
    assert.equal((await ask(question, 7)).body.data.answer.exams.exam_papers_graded, 1);
    await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(120)');
    const restricted = await ask(question, 7);
    assert.equal(restricted.body.data.answer.exams, null);
    assert.equal(restricted.body.data.answer.interventions.record_count, 1);
  } finally {
    await db.exec('DELETE FROM role_permissions WHERE permission_id IN (fixture_id(112), fixture_id(120)); DELETE FROM permissions WHERE id = fixture_id(120)');
  }
  assert.equal((await ask('parent meeting brief for admission number ADM-144 last term', 15)).body.data.code, 'academic_period_unavailable');
});

test('approved expenses are exact and gated, while route capacity uses the current verified assigned vehicle', async () => {
  const question = 'approved expenses by category 2025-10-01';
  const a = await ask(question, 23, { school_id: 22 });
  assert.equal(a.body.data.answer.total, '31.55');
  assert.deepEqual(a.body.data.answer.categories[0], { category: 'Supplies', amount: '30.30', approved_count: 1, paid_count: 1 });
  assert.equal(a.body.data.source.record_count, 3);
  assert.equal((await ask(question, 15, { school_id: 11 })).body.data.answer.total, '30.33');
  assert.equal((await ask('approved expenses 2025-10-02', 23)).body.data.source.record_count, 0);
  assert.equal((await ask(question, 19)).http, 403);
  await db.exec("INSERT INTO permissions VALUES (fixture_id(124), 11, 'expenses.view', NULL); INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(124), 11, NULL)");
  try {
    assert.equal((await ask(question, 19)).http, 200);
    await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(124)');
    assert.equal((await ask(question, 19)).http, 403);
  } finally {
    await db.exec('DELETE FROM role_permissions WHERE permission_id = fixture_id(124); DELETE FROM permissions WHERE id = fixture_id(124)');
  }
  const route = await ask('transport capacity for Route 4', 15, { school_id: 11 });
  assert.equal(route.body.data.answer.routes[0].assigned_students, 1);
  assert.equal((await ask('transport capacity for Route 4', 23)).body.data.code, 'route_not_found');
  await db.exec('UPDATE transport_routes SET bus_id = fixture_id(8712) WHERE id = fixture_id(8701)');
  try {
    const unknown = await ask('transport capacity for North Route', 23);
    assert.deepEqual(unknown.body.data.answer.routes[0], {
      route_name: 'North Route', bus_no: null, capacity: null, assigned_students: 2, is_over_capacity: null,
    });
  } finally {
    await db.exec('UPDATE transport_routes SET bus_id = fixture_id(8711) WHERE id = fixture_id(8701)');
  }
});

test('approved plan gaps use stored progress, isolate class data, and respect the planner flag and grants', async () => {
  const question = 'which subjects in Class 8 are behind the approved teaching plan and by how much';
  const a = await ask(question, 32, { school_id: 22 });
  assert.equal(a.http, 200);
  assert.equal(a.body.data.answer.plan_count, 2);
  assert.equal(a.body.data.answer.tracked_count, 1);
  assert.equal(a.body.data.answer.behind_count, 1);
  assert.equal(a.body.data.answer.plans[0].gap_pp, 15);
  assert.equal(a.body.data.answer.plans[0].projected_delay_days, 4);
  const b = await ask(question, 15, { school_id: 11 });
  assert.equal(b.body.data.answer.plan_count, 1);
  assert.equal(b.body.data.answer.tracked_count, 0);
  assert.equal(b.body.data.answer.plans.length, 0);
  assert.equal((await ask(question, 7)).http, 403);
  await db.exec("INSERT INTO permissions VALUES (fixture_id(123), 11, 'academic_planner.risk', NULL); INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(123), 11, NULL)");
  try {
    assert.equal((await ask(question, 7)).http, 200);
    await db.exec("INSERT INTO school_settings VALUES (11, 'academic_planner_enabled', 'off')");
    assert.equal((await ask(question, 32)).http, 403);
    assert.equal((await request('/capabilities', { user: 32 })).body.data.intents.includes('academics.plans_behind'), false);
    assert.equal((await ask('count absent 2025-10-01', 32)).http, 200);
  } finally {
    await db.exec("DELETE FROM school_settings WHERE school_id = 11 AND key = 'academic_planner_enabled'; DELETE FROM role_permissions WHERE permission_id = fixture_id(123); DELETE FROM permissions WHERE id = fixture_id(123)");
  }
});

test('coverage reports ignore cancelled and corrupt cover, and keep half-day leave uncertain', async () => {
  await db.exec(`
    INSERT INTO timetable_slots VALUES
      (fixture_id(8580), 11, fixture_id(801), fixture_id(301), fixture_id(8202), fixture_id(8001),
        'monday', 3, '10:30', '11:15', NULL, NULL),
      (fixture_id(8581), 22, fixture_id(802), fixture_id(302), fixture_id(8204), fixture_id(8002),
        'monday', 3, '10:30', '11:15', NULL, NULL);
    INSERT INTO timetable_substitutions (timetable_slot_id, school_id, academic_year_id, substitution_date,
      substitute_teacher_id, cancelled_at, absent_teacher_id, period_number)
    VALUES (fixture_id(8580), 11, fixture_id(301), '2025-10-01', fixture_id(8003), now(), fixture_id(8001), 3),
      (fixture_id(8580), 11, fixture_id(301), '2025-10-01', fixture_id(8002), NULL, fixture_id(8001), 3);
    UPDATE leave_applications SET half_day = true WHERE id = fixture_id(8603);
  `);
  const question = 'which periods still need cover 2025-10-01';
  try {
    const a = await ask(question, 34, { school_id: 22 });
    assert.equal(a.http, 200);
    assert.equal(a.body.data.answer.scheduled_count, 2);
    assert.deepEqual(a.body.data.answer.slots.map(slot => [slot.period, slot.coverage]), [[3, 'uncovered']]);
    const b = await ask(question, 20, { school_id: 11 });
    assert.equal(b.body.data.answer.uncovered_count, 0);
    assert.equal(b.body.data.answer.slots[0].coverage, 'half_day_unknown');
    const holiday = await ask('which periods still need cover 2025-10-02', 34);
    assert.equal(holiday.body.data.answer.reason, 'Holiday fixture');
    assert.equal((await ask(question, 7)).http, 403);
    await db.exec("INSERT INTO permissions VALUES (fixture_id(125), 11, 'academics.manage', NULL); INSERT INTO role_permissions VALUES (fixture_id(11), fixture_id(125), 11, NULL)");
    try {
      assert.equal((await ask(question, 7)).http, 200);
      await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE permission_id = fixture_id(125)');
      assert.equal((await ask(question, 7)).http, 403);
    } finally {
      await db.exec('DELETE FROM role_permissions WHERE permission_id = fixture_id(125); DELETE FROM permissions WHERE id = fixture_id(125)');
    }
  } finally {
    await db.exec(`
      DELETE FROM timetable_substitutions WHERE timetable_slot_id = fixture_id(8580);
      DELETE FROM timetable_slots WHERE id IN (fixture_id(8580), fixture_id(8581));
      UPDATE leave_applications SET half_day = false WHERE id = fixture_id(8603);
    `);
  }
});

test('partial registers include missing marks and isolate tenant and eligibility', async () => {
  // Only one of two eligible Class 8 pupils marked. Future admission and ended enrollments must not enter the denominator.
  await db.exec("UPDATE daily_attendance SET deleted_at = now() WHERE student_enrollment_id = fixture_id(241) AND school_id = 11 AND attendance_date = '2025-10-01'");
  try {
    const answers = [];
    for (const question of ['which classes have incomplete attendance 2025-10-01',
      '2025-10-01 హాజరు నమోదు అసంపూర్తిగా ఉన్న తరగతులు', '2025-10-01 किन कक्षाओं की उपस्थिति अधूरी है']) {
      const result = await ask(question, 36, { school_id: 22 });
      assert.equal(result.http, 200);
      answers.push(result.body.data.answer);
      extraWireSamples.push({ question, data: result.body.data });
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.deepEqual(answers[0], answers[2]);
    assert.deepEqual(answers[0].classes.find(c => c.class_name === 'VIII'),
      { class_name: 'VIII', section_name: 'A', enrolled_count: 2, marked_count: 1, missing_count: 1 });
    assert.equal((await ask('unmarked classes 2025-10-01', 36)).body.data.answer.classes.some(c => c.class_name === 'VIII'), false);
    assert.equal((await ask('which classes have incomplete attendance 2025-10-02', 36)).body.data.answer.registers_expected, false);
    assert.equal((await ask('which classes have incomplete attendance 2025-10-01', 3)).body.data.answer.class_count, 0);
  } finally {
    await db.exec("UPDATE daily_attendance SET deleted_at = NULL WHERE student_enrollment_id = fixture_id(241) AND school_id = 11 AND attendance_date = '2025-10-01'");
  }
});

test('fee threshold is strict, exact, permission checked, and retained on class narrowing', async () => {
  for (const [question, expected] of [['overdue school fees above 70.24', 1], ['overdue school fees above 70.25', 0],
    ['౭౦.౨౪ కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు', 1], ['७०.२४ से अधिक बकाया स्कूल फीस', 1]]) {
    const result = await ask(question, 37, { school_id: 22 });
    assert.equal(result.http, 200);
    assert.equal(result.body.data.answer.student_count, expected);
    assert.equal(result.body.data.answer.total_due, expected ? '70.25' : '0.00');
  }
  assert.equal((await ask('overdue school fees above 70.24', 1)).http, 403);
  const other = await ask('overdue school fees above 70.24', 15, { school_id: 11 });
  assert.equal(other.body.data.answer.total_due, '400.00');
  const { body } = await request('/conversations', { user: 37, method: 'POST', body: {} });
  const conversation_id = body.data.id;
  await ask('overdue school fees above 70.24', 37, { conversation_id });
  const narrowed = await ask('Class 8 A', 37, { conversation_id });
  assert.equal(narrowed.body.data.answer.student_count, 0);
  assert.equal(narrowed.body.data.answer.minimum_due, '70.24');
});

test('ledger and payment method groups reconcile exact refunds and exclude voids in all languages', async () => {
  const expected = [
    { ledger: 'tuition', method: 'cash', transaction_count: 2, total_collected: '80.05' },
    { ledger: 'transport', method: 'upi', transaction_count: 1, total_collected: '50.25' },
    { ledger: 'arrears', method: 'upi', transaction_count: 1, total_collected: '30.40' },
  ];
  for (const question of ['fee collections by ledger and payment method 2025-10-01',
    '2025-10-01 లెడ్జర్ మరియు చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు',
    '2025-10-01 खाते और भुगतान विधि के अनुसार फीस संग्रह']) {
    const result = await ask(question, 38, { school_id: 22 });
    assert.equal(result.http, 200);
    assert.deepEqual(result.body.data.answer.methods, expected);
    assert.equal(result.body.data.source.record_count, 4);
  }
  assert.equal((await ask('fee collections by ledger and payment method 2025-10-01', 1)).http, 403);
  const foreign = await ask('fee collections by ledger and payment method 2025-10-01', 15);
  assert.equal(foreign.body.data.answer.methods.length, 1);
  assert.equal(foreign.body.data.answer.methods[0].total_collected, '999.99');
});

test('weekly workload ranks across holidays and substitutions with fixed query count and isolation', async () => {
  const expected = [{ teacher: 'Alpha', periods: 4 }, { teacher: 'Cover Teacher', periods: 1 }];
  for (const question of ['teacher workload 2025-09-29 to 2025-10-05',
    '2025-09-29 నుంచి 2025-10-05 ఉపాధ్యాయుల పీరియడ్ల సంఖ్య',
    '2025-09-29 से 2025-10-05 शिक्षकों के निर्धारित पीरियड']) {
    const before = queryCount;
    const { http, body } = await ask(question, 39, { school_id: 22 });
    assert.equal(http, 200);
    assert.equal(queryCount - before, 5); // includes one calendar policy read for the week
    assert.deepEqual(body.data.answer.teachers, expected);
    assert.equal(body.data.answer.calendar_days, 7);
    assert.equal(body.data.answer.scheduled_days, 5);
    assert.equal(body.data.source.record_count, 5);
  }
  assert.equal((await ask('teacher workload 2025-09-29 to 2025-10-05', 15)).body.data.answer.period_count, 0);
  assert.equal((await ask('teacher workload 2025-09-29 to 2025-10-05', 1)).http, 403);
  await db.exec(`INSERT INTO calendar_events (id, school_id, event_type, attendance_enabled, timetable_enabled, copy_timetable_from_day,
    priority, status, start_date, end_date) VALUES
    (fixture_id(9851), 11, 'SPECIAL_WORKING_DAY', true, true, 'monday', 5, 'PUBLISHED', '2025-10-05', '2025-10-05'),
    (fixture_id(9852), 22, 'HOLIDAY', false, false, NULL, 9, 'PUBLISHED', '2025-09-29', '2025-10-05'),
    (fixture_id(9853), 11, 'HOLIDAY', false, false, NULL, 9, 'DRAFT', '2025-09-29', '2025-10-05');`);
  try {
    const result = await ask('teacher workload 2025-09-29 to 2025-10-05', 39);
    assert.equal(result.body.data.answer.period_count, 6);
    assert.equal(result.body.data.answer.scheduled_days, 6);
    await db.exec("UPDATE timetable_substitutions SET cancelled_at = now() WHERE timetable_slot_id = fixture_id(8301)");
    assert.deepEqual((await ask('teacher workload 2025-09-29 to 2025-10-05', 39)).body.data.answer.teachers, [{ teacher: 'Alpha', periods: 6 }]);
  } finally {
    await db.exec("DELETE FROM calendar_events WHERE id IN (fixture_id(9851), fixture_id(9852), fixture_id(9853)); UPDATE timetable_substitutions SET cancelled_at = NULL WHERE timetable_slot_id = fixture_id(8301)");
  }
});

test('new report variants recheck revoked permissions and never trust a client owner role', async () => {
  await db.exec(`INSERT INTO roles VALUES (fixture_id(9861), 11, 'principal', NULL);
    UPDATE user_roles SET role_id = fixture_id(9861) WHERE user_id = fixture_id(40);
    INSERT INTO permissions VALUES (fixture_id(9862), 11, 'academics.view', NULL), (fixture_id(9863), 11, 'staff.view', NULL);
    INSERT INTO role_permissions VALUES (fixture_id(9861), fixture_id(9862), 11, NULL), (fixture_id(9861), fixture_id(9863), 11, NULL);`);
  const question = 'teacher workload 2025-09-29 to 2025-10-05';
  assert.equal((await ask(question, 40)).http, 200);
  await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE role_id = fixture_id(9861) AND permission_id = fixture_id(9863)');
  assert.equal((await ask(question, 40)).http, 403);
  assert.equal((await request('/capabilities', { user: 40 })).body.data.intents.includes('academics.teacher_workload'), false);
  assert.equal((await ask(question, 40, { roles: ['owner'] })).http, 400);
  await db.exec("UPDATE roles SET code = 'owner' WHERE id = fixture_id(9861)");
  assert.equal((await request('/capabilities', { user: 40 })).http, 403);
});

test('batched weekly workload matches daily totals with fewer SQL statements', async t => {
  const range = { from: '2025-09-29', to: '2025-10-05' };
  const durations = { daily: [], batch: [] };
  const counts = {};
  for (let sample = 0; sample < 30; sample++) {
    for (const mode of sample % 2 ? ['batch', 'daily'] : ['daily', 'batch']) {
      let count = 0;
      const adapter = { query: async (sql, params) => { count++; return (await db.query(sql, params)).rows; } };
      const start = performance.now();
      let total = 0;
      if (mode === 'batch') total = (await getTeacherWorkload(adapter, 11, range, 50)).period_count;
      else for (let i = 0; i < 7; i++) {
        const date = new Date(Date.parse(range.from) + i * 86400000).toISOString().slice(0, 10);
        total += (await getTeacherWorkload(adapter, 11, { from: date, to: date }, 50)).period_count;
      }
      assert.equal(total, 5);
      durations[mode].push(performance.now() - start);
      counts[mode] = count;
    }
  }
  assert.equal(counts.batch, 4);
  assert.equal(counts.daily, 26); // three calendar reads per date + five active-date aggregates
  for (const mode of ['daily', 'batch']) {
    durations[mode].sort((a, b) => a - b);
    const percentile = p => durations[mode][Math.ceil(30 * p) - 1].toFixed(2);
    t.diagnostic(`Workload ${mode}: n=30 p50=${percentile(.5)} p95=${percentile(.95)} p99=${percentile(.99)} ms; SQL=${counts[mode]}`);
  }
});

test('library overdue loans enforce the library grant, live revocation and all relationship tenants', async () => {
  await db.exec(`INSERT INTO roles VALUES (fixture_id(9971), 11, 'principal', NULL);
    UPDATE user_roles SET role_id = fixture_id(9971) WHERE user_id = fixture_id(54);
    INSERT INTO permissions VALUES (fixture_id(9972), 11, 'library.view', NULL);
    INSERT INTO role_permissions VALUES (fixture_id(9971), fixture_id(9972), 11, NULL)`);
  for (const phrase of ['Which library loans are overdue?', 'గడువు దాటిన గ్రంథాలయ పుస్తకాల రుణాలు', 'पुस्तकालय की अतिदेय पुस्तकें']) {
    const before = queryCount;
    const result = await ask(phrase, 54, { school_id: 22 });
    assert.equal(result.http, 200);
    assert.equal(queryCount - before, 2);
    assert.equal(result.body.data.answer.loan_count, 1);
    assert.equal(result.body.data.answer.borrower_count, 1);
    assert.equal(result.body.data.answer.loans[0].title, 'Mathematics Stories');
    assert.equal(result.body.data.answer.loans[0].overdue_days, 3);
    assert.equal(result.body.data.source.record_count, 1);
  }
  await db.exec('UPDATE user_roles SET role_id = fixture_id(11) WHERE user_id = fixture_id(57)');
  assert.equal((await ask('Overdue library loans', 57)).http, 403);
  const foreign = await ask('Overdue library loans', 15, { school_id: 11 });
  assert.equal(foreign.body.data.answer.loans[0].title, 'Private School Book');
  assert.equal(foreign.body.data.answer.loan_count, 1);
  await db.exec('UPDATE role_permissions SET deleted_at = now() WHERE role_id = fixture_id(9971)');
  assert.equal((await ask('Overdue library loans', 54)).http, 403);
  assert.equal((await request('/capabilities', { user: 54 })).body.data.intents.includes('library.overdue_loans'), false);
});

test('library reports retain totals with bounded, deterministic output and distinguish an empty current snapshot', async () => {
  await db.exec(`INSERT INTO library_copies SELECT fixture_id(n), 11, fixture_id(9901), 'EXTRA-' || n FROM generate_series(11000, 11024) n;
    INSERT INTO library_loans (id, school_id, copy_id, borrower_person_id, due_date)
      SELECT fixture_id(n), 11, fixture_id(n), fixture_id(41), current_date - 5 FROM generate_series(11000, 11024) n`);
  try {
    const first = await ask('Overdue library loans', 55);
    const second = await ask('Overdue library loans', 55);
    assert.deepEqual(first.body.data.answer, second.body.data.answer);
    extraWireSamples.push({ question: 'Overdue library loans', data: first.body.data });
    assert.equal(first.body.data.answer.loan_count, 26);
    assert.equal(first.body.data.answer.borrower_count, 1);
    assert.equal(first.body.data.answer.loans.length, 20);
    assert.equal(first.body.data.answer.incomplete, true);
  } finally {
    await db.exec('DELETE FROM library_loans WHERE id >= fixture_id(11000); DELETE FROM library_copies WHERE id >= fixture_id(11000)');
  }
  await db.exec('UPDATE library_loans SET returned_at = now() WHERE id = fixture_id(9921)');
  const empty = await ask('Overdue library loans', 55);
  assert.equal(empty.body.data.answer.loan_count, 0);
  assert.equal(empty.body.data.answer.oldest_due_date, null);
  assert.deepEqual(empty.body.data.answer.loans, []);
  await db.exec('UPDATE library_loans SET returned_at = NULL WHERE id = fixture_id(9921)');
});

test('permission errors use deterministic Telugu and Hindi text without echoing the question', async () => {
  for (const [locale, expected] of [['te-IN', 'ఈ కార్యాచరణకు మీకు అనుమతి లేదు.'], ['hi-IN', 'आपको इस कार्य की अनुमति नहीं है।']]) {
    const result = await ask('Overdue library loans', 57, { locale });
    assert.equal(result.http, 403);
    assert.equal(result.body.code, 'FORBIDDEN');
    assert.equal(result.body.error, expected);
    assert.equal(JSON.stringify(result.body).includes('library'), false);
  }
});

test('confirmed enrollments use dated linked conversions with exact school-local boundaries and distinct students', async () => {
  await db.exec(`INSERT INTO admission_applications (school_id, status, converted_at, converted_student_id) VALUES
  (11, 'CONVERTED_TO_STUDENT', '2025-10-01 00:00+05:30', fixture_id(141)),
  (11, 'CONVERTED_TO_STUDENT', '2025-10-01 23:59:59+05:30', fixture_id(142)),
  (11, 'CONVERTED_TO_STUDENT', '2025-10-01 12:00+05:30', fixture_id(142)),
  (11, 'CONVERTED_TO_STUDENT', '2024-10-01 12:00+05:30', fixture_id(143)),
  (11, 'ADMISSION_CONFIRMED', '2025-10-01 12:00+05:30', fixture_id(143)),
  (11, 'CONVERTED_TO_STUDENT', NULL, fixture_id(143)),
  (11, 'CONVERTED_TO_STUDENT', '2025-10-01 12:00+05:30', fixture_id(144)),
  (11, 'CONVERTED_TO_STUDENT', '2025-10-02 00:00+05:30', fixture_id(143)),
  (22, 'CONVERTED_TO_STUDENT', '2025-10-01 12:00+05:30', fixture_id(144));
`);
  for (const question of ['compare confirmed enrollments 2025-10-01 with last year',
    '2025-10-01 విద్యార్థులుగా మారిన ప్రవేశాలను గత సంవత్సరంతో పోల్చండి',
    '2025-10-01 हुए पुष्ट नामांकन की पिछले वर्ष से तुलना करें']) {
    const before = queryCount;
    const { http, body } = await ask(question, 58, { school_id: 22 });
    assert.equal(http, 200);
    assert.equal(queryCount - before, 2);
    assert.deepEqual(body.data.answer.current, { from: '2025-10-01', to: '2025-10-01', count: 2 });
    assert.deepEqual(body.data.answer.previous, { from: '2024-10-01', to: '2024-10-01', count: 1 });
    assert.equal(body.data.answer.change, 1);
    assert.equal(body.data.answer.current_source.record_count, 2);
    extraWireSamples.push({ question, data: body.data });
  }
  assert.equal((await ask('compare confirmed enrollments 2025-10-01 with last year', 57)).http, 403);
  assert.equal((await ask('compare confirmed enrollments 2025-10-01 with last year', 15)).body.data.answer.current.count, 1);
  const leap = await ask('compare confirmed enrollments 2024-02-29 with last year', 58);
  assert.deepEqual(leap.body.data.answer.previous, { from: '2023-02-28', to: '2023-02-28', count: 0 });
  const { body } = await request('/conversations', { user: 58, method: 'POST', body: {} });
  await ask('transport capacity for North Route', 58, { conversation_id: body.data.id });
  const { rows: [row] } = await db.query('SELECT state FROM sic_conversations WHERE id = $1', [body.data.id]);
  assert.equal(row.state, null);
});

test('voice clarification completes only the missing slot and respects current scope and access', async () => {
  const user = 60;
  const conversation_id = (await request('/conversations', { user, method: 'POST', body: {} })).body.data.id;
  const options = { conversation_id };
  const stored = async () => (await db.query('SELECT state FROM sic_conversations WHERE id = $1', [conversation_id])).rows[0].state;
  const run = async (question, expected) => {
    const { http, body } = await ask(question, user, options);
    assert.equal(http, 200);
    assert.equal(body.data.intent ?? body.data.code, expected);
    extraWireSamples.push({ question, data: body.data });
    return body.data;
  };
  await run('Class ate A attendance', 'date_required');
  assert.deepEqual(await stored(), { awaiting: 'date_required', intent: 'attendance.summary', locale: 'en-IN', filters: [{ grade: 8, section: 'A' }] });
  const answer = await run('२०२५-१०-०१', 'attendance.summary');
  assert.equal(answer.locale, 'hi-IN');
  assert.deepEqual(answer.source.date_range, { from: '2025-10-01', to: '2025-10-01' });
  await run('Class eight A or B attendance 2025-10-01', 'section_required');
  await run('సెక్షన్ ఏ', 'attendance.summary');
  assert.deepEqual((await stored()).filters, [{ grade: 8, section: 'A' }]);
  await run('overdue school fees above fifteen or fifty thousand', 'amount_required');
  assert.equal((await stored()).minimum_due, undefined);
  await run('पंद्रह हजार', 'fees.overdue_school_fees');
  assert.equal((await stored()).minimum_due, '15000.00');
  await run('Only Class eight A', 'fees.overdue_school_fees');
  await run('पिछले महीने का दिखाओ', 'unsupported');
  assert.equal((await stored()).minimum_due, '15000.00');
  const polished = await run('Um, Class ate A attendence 2025-10-01 please', 'attendance.summary');
  assert.deepEqual(polished.answer, answer.answer);
  await run('compare Class 8 A and 8 B in the latest published maths exam as of 2025-10-04', 'exams.compare_sections');
  assert.deepEqual(Object.keys((await stored()).subject), ['subject_id']);
  const exam = await run('2025-10-04', 'exams.compare_sections');
  assert.equal(exam.answer.subject, 'Mathematics');
  assert.equal(exam.answer.subject_id, undefined);
  await db.exec('UPDATE user_roles SET role_id = fixture_id(11) WHERE user_id = fixture_id(61)');
  const restricted = await ask('list absnet students 2025-10-01', 61);
  assert.equal(restricted.http, 200);
  assert.equal(restricted.body.data.code, 'unsupported');
  assert.equal(restricted.body.data.suggestion, undefined);
});

test('measure bounded query counts and latency on newly added report paths', async t => {
  for (const [name, question, user, expected] of [
    ['confirmed enrollments', 'compare confirmed enrollments 2025-10-01 with last year', 59, 2],
    ['overdue library loans', 'Overdue library loans', 56, 2],
    ['weekly teacher workload', 'teacher workload 2025-09-29 to 2025-10-05', 41, 5],
    ['partial registers', 'which classes have incomplete attendance 2025-10-01', 42, 2],
    ['fee threshold', 'overdue school fees above 70.24', 43, 2],
    ['ledger methods', 'fee collections by ledger and payment method 2025-10-01', 44, 2],
    ['published exam schedule', 'scheduled exams 2025-10-01', 25, 2],
    ['morning departures', 'morning bus departure exceptions 2025-10-01', 26, 2],
    ['class repeated absences', 'students absent at least 2 working days in Class 8 A 2025-10-01 to 2025-10-05', 27, 3],
    ['section exam comparison', 'compare Class 8 A and 8 B in the latest published maths exam as of 2025-10-04', 29, 3],
    ['management report', 'management report 2025-10-01', 24, 5],
    ['approved plan gaps', 'subjects behind the approved teaching plan in Class 8', 32, 3],
    ['uncovered periods', 'which periods still need cover 2025-10-01', 34, 6],
    ['morning briefing', 'morning briefing today', 35, 7],
    ['approved expenses', 'approved expenses by category 2025-10-01', 30, 2],
    ['parent meeting brief', 'parent meeting brief for admission number ADM-141 this term', 28, 6],
  ]) {
    assert.equal((await ask(question, user)).http, 200);
    const first = queryCount;
    const elapsed = [];
    const sizes = [];
    const phases = [];
    for (let i = 0; i < 20; i++) {
      const started = performance.now();
      const sample = await ask(question, user);
      assert.equal(sample.body.data.status, 'answer');
      sizes.push(Buffer.byteLength(JSON.stringify(sample.body)));
      phases.push(sample.body.data.execution);
      elapsed.push(performance.now() - started);
    }
    assert.equal(queryCount - first, expected * elapsed.length);
    elapsed.sort((a, b) => a - b);
    t.diagnostic(`${name} n=20 p50=${elapsed[9].toFixed(2)} p95=${elapsed[18].toFixed(2)} p99=${elapsed[19].toFixed(2)} ms; SQL=${expected}; max_bytes=${Math.max(...sizes)}; mean_parser_ms=${(phases.reduce((n, x) => n + x.parser_ms, 0) / 20).toFixed(2)}; mean_db_ms=${(phases.reduce((n, x) => n + (x.database_ms ?? 0), 0) / 20).toFixed(2)}`);
  }
});

test('local cross-module HTTP timing sample', async t => {
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const result = await ask('list absent students in class 8 2025-10-01 with overdue school fees', 8);
    assert.equal(result.http, 200);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`Local cross-module HTTP p95 (${samples.length} samples): ${samples[18].toFixed(2)} ms`);
});

test('local HTTP timing sample and verified-actor rate limit', async t => {
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const result = await ask('attendance summary 2025-10-01', 31);
    assert.equal(result.http, 200);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`Local sequential attendance summary HTTP p95 (${samples.length} samples): ${samples[18].toFixed(2)} ms`);
  for (let i = 0; i < 30; i++) await request('/capabilities', { user: 6 });
  const limited = await request('/capabilities', { user: 6 });
  assert.equal(limited.http, 429);
  assert.ok(limited.headers.get('retry-after'));
});


const v2Headers = { Accept: reportsV2 };
const v2Ask = (text, user = 2, extra = {}, requestId) => request('/query', {
  user, method: 'POST', body: { text, ...extra },
  headers: { ...v2Headers, ...(requestId ? { 'Idempotency-Key': requestId } : {}) },
});
const reportMetrics = answer => Object.fromEntries(answer.metrics.map(metric => [metric.key, metric.value]));

test('v2 keeps legacy clients compatible and exposes eight school-scoped reports', async () => {
  await db.exec(`
    INSERT INTO users VALUES (fixture_id(76),11,'active',NULL);
    INSERT INTO user_roles VALUES (fixture_id(76),fixture_id(11),11,NULL);
    ALTER TABLE academic_years ADD COLUMN code text DEFAULT '2025-2026';
    CREATE TABLE notices (school_id integer, target_class_id uuid, publish_at timestamptz, expires_at timestamptz);
    CREATE TABLE issued_certificates (school_id integer, student_id uuid, type text, issued_at timestamptz);
    CREATE TABLE diary_entries (id uuid PRIMARY KEY, school_id integer, class_section_id uuid, entry_date date, deleted_at timestamptz);
    CREATE TABLE syllabus_chapters (id uuid PRIMARY KEY, school_id integer, academic_year_id uuid, class_id uuid, subject_id uuid);
    CREATE TABLE syllabus_topics (id uuid PRIMARY KEY, school_id integer, chapter_id uuid, status text, target_date date);
    CREATE TABLE curriculum_v1_assessments (id uuid PRIMARY KEY, school_id integer, status text, deleted_at timestamptz);
    CREATE TABLE assessment_assignments (id uuid PRIMARY KEY, school_id integer, assessment_id uuid, class_id uuid,
      section_ids text[] NOT NULL DEFAULT '{}', student_ids uuid[] NOT NULL DEFAULT '{}', due_at timestamptz);
    CREATE TABLE assessment_attempts (school_id integer, assignment_id uuid, student_id uuid, status text, submitted_at timestamptz);
    INSERT INTO school_settings VALUES (11, 'sic_android_whisper_enabled', 'true');
    INSERT INTO notices VALUES
      (11, NULL, now() - interval '1 day', now() + interval '2 days'),
      (11, NULL, now() + interval '1 day', now() + interval '4 days'),
      (22, NULL, now() - interval '1 day', now() + interval '1 day'),
      (11, fixture_id(83), now() - interval '1 day', NULL);
    INSERT INTO issued_certificates VALUES (11,fixture_id(141),'TC','2025-10-01T07:00:00Z'),
      (22,fixture_id(141),'BONAFIDE','2025-10-01T07:00:00Z');
    INSERT INTO classes VALUES (fixture_id(9966),11,'Class 12','12',NULL);
    INSERT INTO class_sections VALUES (fixture_id(9962),11,fixture_id(9966),fixture_id(101),fixture_id(8401),NULL);
    INSERT INTO student_enrollments (id,school_id,student_id,class_section_id,academic_year_id,start_date,status)
      VALUES (fixture_id(9963),11,fixture_id(141),fixture_id(9962),fixture_id(8401),current_date-4,'active');
    INSERT INTO diary_entries VALUES
      (fixture_id(9950),11,fixture_id(9962),current_date,NULL),
      (fixture_id(9964),22,fixture_id(9962),current_date,NULL);
    INSERT INTO calendar_events (id,school_id,title,event_type,attendance_enabled,timetable_enabled,status,start_date,end_date)
      VALUES (fixture_id(9965),11,'Special working day','SPECIAL_WORKING_DAY',true,true,'PUBLISHED',current_date,current_date);
    INSERT INTO calendar_events (id,school_id,title,title_te,event_type,status,start_date,end_date,recurrence_rule)
      VALUES
        (fixture_id(9951),11,'School sports','క్రీడలు','SPORTS','PUBLISHED',current_date,current_date,NULL),
        (fixture_id(9952),11,'Recurring assembly',NULL,'SCHOOL_EVENT','PUBLISHED',current_date,current_date,'{"frequency":"DAILY","count":2}'),
        (fixture_id(9953),22,'Private assembly',NULL,'SCHOOL_EVENT','PUBLISHED',current_date,current_date,NULL),
        (fixture_id(9954),11,'Unpublished assembly',NULL,'SCHOOL_EVENT','DRAFT',current_date,current_date,NULL);
    INSERT INTO syllabus_chapters VALUES (fixture_id(9955),11,fixture_id(8401),fixture_id(81),fixture_id(8202));
    INSERT INTO syllabus_topics VALUES (fixture_id(9956),11,fixture_id(9955),'COMPLETED',current_date-1),
      (fixture_id(9957),11,fixture_id(9955),'IN_PROGRESS',current_date-1),
      (fixture_id(9958),22,fixture_id(9955),'COMPLETED',current_date-1);
    INSERT INTO curriculum_v1_assessments VALUES (fixture_id(9959),11,'published',NULL);
    INSERT INTO assessment_assignments VALUES
      (fixture_id(9960),11,fixture_id(9959),fixture_id(81),'{}',ARRAY[fixture_id(141),fixture_id(142)],'2025-10-01T07:00:00Z'),
      (fixture_id(9961),22,fixture_id(9959),fixture_id(81),'{}',ARRAY[fixture_id(141)],'2025-10-01T07:00:00Z');
    INSERT INTO assessment_attempts VALUES
      (11,fixture_id(9960),fixture_id(141),'submitted','2025-10-01T06:00:00Z'),
      (11,fixture_id(9960),fixture_id(141),'graded','2025-10-01T06:10:00Z'),
      (22,fixture_id(9960),fixture_id(142),'graded','2025-10-01T06:10:00Z');
  `);
  const old = await request('/capabilities', { user: 66 });
  assert.equal(old.body.data.intents.length, 51);
  assert.equal(old.body.data.android_whisper, undefined);
  assert.equal((await ask('notice status', 66)).body.data.code, 'unsupported');
  const current = await request('/capabilities', { user: 66, headers: v2Headers });
  assert.equal(current.http, 200);
  assert.equal(current.body.data.intents.length, 59);
  assert.equal(current.body.data.android_whisper, true);
  assert.equal(current.body.data.language_assistance, false);
  assert.ok(extendedIntents.every(intent => current.body.data.intents.includes(intent)));
  const restricted = await request('/capabilities', { user: 76, headers: v2Headers });
  assert.ok(!restricted.body.data.intents.includes('certificates.issued'));
  assert.equal((await v2Ask('issued certificates 2025-10-01', 76)).http, 403);
  assert.equal((await v2Ask('How many certificates did we issue 2025-10-01?', 76)).http, 403);
  assert.equal((await v2Ask('What’s coming up on the school calendar?', 66)).body.data.intent, 'calendar.upcoming');

  const cases = [
    ['notice status', 'notices.status', { active: 1, expiring: 1, scheduled: 1 }],
    ['issued certificates 2025-10-01', 'certificates.issued', { issued: 1, tc: 1, bonafide: 0 }],
    ['diary coverage', 'diary.coverage', { covered: 1, uncovered: 1 }],
    ['diary coverage class 12 section A', 'diary.coverage', { covered: 1, uncovered: 0 }],
    ['upcoming school events', 'calendar.upcoming', { events: 4 }],
    ['missing marks for Term One', 'exams.missing_marks', undefined],
    ['syllabus coverage', 'academics.syllabus_coverage', { topics: 2, completed: 1, overdue: 1 }],
    ['assignment completion 2025-10-01', 'academics.assignment_completion', { assigned: 2, submitted: 1, pending: 1 }],
    ['student intervention status', 'students.intervention_status', undefined],
  ];
  for (const [question, intent, counts] of cases) {
    const result = await v2Ask(question, 66, { school_id: 22 });
    assert.equal(result.http, 200, JSON.stringify(result.body));
    const answer = result.body.data;
    assert.equal(answer.intent, intent, JSON.stringify(answer));
    if (counts) assert.deepEqual(reportMetrics(answer.answer), counts);
    extraWireSamples.push({ question, data: answer });
  }
  for (const [question, locale] of [['ప్రకటనల స్థితి', 'te-IN'], ['सूचना स्थिति', 'hi-IN'], ['class 8 సిలబస్ పురోగతి', 'te-IN']]) {
    const result = await v2Ask(question, 66, { locale });
    assert.equal(result.body.data.status, 'answer', JSON.stringify(result.body));
    assert.equal(result.body.data.locale, locale);
    extraWireSamples.push({ question, data: result.body.data });
  }
  const started = await request('/conversations', { user: 66, method: 'POST', body: {}, headers: v2Headers });
  const conversation_id = started.body.data.id;
  assert.equal((await v2Ask('missing marks', 66, { conversation_id })).body.data.code, 'exam_required');
  assert.equal((await v2Ask('Term One', 66, { conversation_id })).body.data.intent, 'exams.missing_marks');
  assert.equal((await request(`/conversations/${conversation_id}`, { user: 66 })).body.data.last_intent, null);
  assert.equal((await v2Ask('fee collection 2025-10-01', 66, { conversation_id })).body.data.answer.total_collected, '160.70');
  const compared = await v2Ask('compare with 2025-10-02', 66, { conversation_id });
  assert.equal(compared.body.data.answer.comparison.total_collected, '30.00');
  assert.equal(compared.body.data.answer.comparison.from, '2025-10-02');
});

test('Luna gets a masked Telugu question and a ranked list of authorized reports', async () => {
  const today = '2026-12-11';
  const question = 'ఈరోజు 7B లో బడికి ఎన్ని పిల్లలు రాలేదు చెప్పగలరా?';
  const access = { roles: ['principal'], permissions: ['attendance.view'] };
  const prepared = prepareLanguageRequest(question, today, 'te-IN', access);
  assert.ok(prepared);
  assert.match(prepared.maskedText, /\[date\] \[class\]/u);
  assert.doesNotMatch(prepared.maskedText, /7b|ఈరోజు/iu);
  assert.equal(prepared.candidates[0].intent, 'attendance.count_absent');
  assert.deepEqual(prepared.candidates[0].filters, [{ grade: 7, section: 'B' }]);
  assert.ok(prepared.candidates.every(candidate => !candidate.intent.includes('fees')));
  assert.equal(prepareLanguageRequest('ఈరోజు 7B లేదా 7D లో బడికి ఎన్ని పిల్లలు రాలేదు?', today, 'te-IN', access), null);
  assert.equal(prepareLanguageRequest(question, today, 'te-IN', { roles: ['admin'], permissions: [] }).candidates[0].intent, 'attendance.count_absent');

  const provider = openAILanguageProvider('test-only-key', async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.store, false);
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema.properties.choice.enum, ['0', '1']);
    assert.equal(body.input, prepared.maskedText);
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"choice":"1"}' }] }],
      usage: { input_tokens: 100, output_tokens: 10 } });
  });
  assert.deepEqual(await provider(prepared.maskedText, ['0', '1']), { choice: '1', input: 100, output: 10 });
});

test('cloud interpretation masks question text and spends once under a concurrent monthly cap', async () => {
  const question = 'How many kids did not turn up in class 8 yesterday, Rajesh?';
  const prepared = prepareLanguageRequest(question, '2026-12-11', 'en-IN', { roles: ['admin'], permissions: [] });
  assert.ok(prepared);
  assert.doesNotMatch(prepared.maskedText, /rajesh|8|yesterday/i);
  assert.ok(prepared.candidates.some(candidate => candidate.intent === 'attendance.count_absent' && candidate.filters[0]?.grade === 8));
  assert.equal(prepareLanguageRequest('Attendance for phone 9988776655', '2026-12-11', 'en-IN', { roles: ['admin'], permissions: [] }), null);
  await db.exec(`
    INSERT INTO school_settings VALUES (11, 'sic_language_assistance_enabled', 'true');
    INSERT INTO sic_language_usage (owner_id, request_id, month_start, micro_rupees, settled)
      VALUES (fixture_id(64),fixture_id(9970), date_trunc('month',timezone('Asia/Kolkata',now()))::date,7960000,true);
  `);
  const start = await request('/conversations', { user: 64, method: 'POST', body: {}, headers: v2Headers });
  const conversation_id = start.body.data.id;
  const requests = await Promise.all([
    v2Ask(question, 64, { conversation_id }, uuid(9971)),
    v2Ask(question, 64, { conversation_id }, uuid(9972)),
    v2Ask(question, 64, { conversation_id }, uuid(9971)),
  ]);
  assert.equal(paidPrompts.length, 1);
  assert.doesNotMatch(paidPrompts[0], /rajesh/i);
  assert.ok(requests.some(response => response.body.data?.intent === 'attendance.count_absent'), JSON.stringify(requests.map(response => response.body)));
  assert.ok(requests.some(response => response.body.data?.code === 'unsupported'));
  const [usage] = (await db.query('SELECT sum(micro_rupees)::int AS total FROM sic_language_usage WHERE owner_id = $1', [uuid(64)])).rows;
  assert.equal(usage.total, 7_975_000);
  await db.exec("DELETE FROM school_settings WHERE school_id = 11 AND key = 'sic_language_assistance_enabled'");
});

test('every operation returns a validated HTTP reply in three languages and exports optional Expo fixtures', async () => {
  const catalog = capabilities({ roles: ['admin'], permissions: [], today: '2026-11-11' });
  const replies = [];
  const byIntent = new Map();
  const factual = value => Array.isArray(value) ? value.map(factual) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'retrieved_at' && key !== 'limitations' && !(key === 'label' && 'key' in value)).map(([key, entry]) => [key, factual(entry)])) : value;
  for (const [languageIndex, language] of catalog.languages.entries()) {
    const yesterday = Object.keys(packs[languageIndex].dates).find(key => packs[languageIndex].dates[key] === 'yesterday');
    for (const [index, example] of language.examples.entries()) {
      const question = example.replace(yesterday, '2025-10-01').replace('ADM-123', 'ADM-141');
      const intent = catalog.intents[index];
      const user = 45 + languageIndex * 2 + Math.floor(index / 25);
      const { http, body } = await ask(question, user, { locale: language.locale });
      assert.equal(http, 200, intent);
      assert.equal(body.data.status, 'answer', `${intent}: ${body.data.code}`);
      assert.equal(body.data.intent, intent);
      assert.ok(body.data.source.tables.length, intent);
      if (byIntent.has(intent)) assert.deepEqual(factual(body.data.answer), byIntent.get(intent), intent);
      else byIntent.set(intent, factual(body.data.answer));
      replies.push({ question, data: body.data });
    }
  }
  for (const [languageIndex, pack] of packs.entries()) {
    for (const report of catalog.reports) for (const question of report.examples?.[pack.locale] ?? []) {
      const { http, body } = await ask(question, 51 + languageIndex);
      assert.equal(http, 200, question);
      assert.equal(body.data.status, 'answer', question);
      replies.push({ question, data: body.data });
    }
  }
  assert.equal(byIntent.size, catalog.intents.length);
  if (process.env.SIC_COPILOT_WIRE_FIXTURES) await writeFile(process.env.SIC_COPILOT_WIRE_FIXTURES, JSON.stringify([...replies, ...extraWireSamples]));
});

function pcmWav(seconds = 10) {
  const pcm = Buffer.alloc(44 + 32000 * seconds);
  pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.write('WAVEfmt ', 8); pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(16000, 24);
  pcm.writeUInt32LE(32000, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36); pcm.writeUInt32LE(pcm.length - 44, 40);
  return pcm;
}

test('Telugu provider uses Saaras v4 with a fixed language, code-mix and static vocabulary', async () => {
  const provider = sarvamTeluguProvider('fixture-key', async (url, options) => {
    assert.equal(url, 'https://api.sarvam.ai/speech-to-text');
    assert.equal(options.headers['api-subscription-key'], 'fixture-key');
    assert.equal(options.body.get('model'), 'saaras:v4');
    assert.equal(options.body.get('language_code'), 'te-IN');
    assert.equal(options.body.get('mode'), 'codemix');
    assert.ok(JSON.parse(options.body.get('keyterms')).includes('fee collection'));
    assert.equal(options.body.get('file').size, pcmWav().length);
    return Response.json({ transcript: 'పోయిన నెల fee collection ఎంత?' });
  });
  assert.equal(await provider(pcmWav(), new AbortController().signal), 'పోయిన నెల fee collection ఎంత?');
});

test('Telugu voice checks tenant access, WAV structure, shared spend, duplicates and timeouts', async () => {
  async function transcribe(user, requestId, wav = pcmWav(), fields = {}) {
    const audio = new FormData();
    audio.set('audio', new Blob([wav], { type: 'audio/wav' }), 'voice.wav');
    for (const [key, value] of Object.entries(fields)) audio.set(key, value);
    const response = await fetch(`${base}/voice/transcribe`, {
      method: 'POST', body: audio, headers: { ...v2Headers, 'X-Test-User': String(user), 'Idempotency-Key': uuid(requestId) },
    });
    return { status: response.status, body: await response.json() };
  }
  const adminVoiceUser = 70;
  const principalVoiceUser = 7;
  const otherSchoolVoiceUser = 15;
  assert.equal((await transcribe(adminVoiceUser, 9900)).status, 403);
  await db.exec("INSERT INTO school_settings VALUES (11, 'sic_telugu_voice_enabled', 'true'), (11, 'sic_language_assistance_enabled', 'true')");
  try {
    const caps = await request('/capabilities', { user: principalVoiceUser, headers: v2Headers });
    assert.equal(caps.body.data.telugu_voice, true);
    assert.equal((await request('/capabilities', { user: otherSchoolVoiceUser, headers: v2Headers })).body.data.telugu_voice, false);
    for (const [user, status] of [[0, 401], [otherSchoolVoiceUser, 403], [4, 403]]) {
      assert.equal((await transcribe(user, 9900)).status, status);
    }
    const overDuration = pcmWav(16);
    const malformed = pcmWav();
    malformed.writeUInt32LE(8000, 24);
    assert.equal((await transcribe(adminVoiceUser, 9900, overDuration)).status, 400);
    assert.equal((await transcribe(adminVoiceUser, 9900, malformed)).status, 400);
    assert.equal((await transcribe(adminVoiceUser, 9900, pcmWav(), { school_id: '22' })).status, 400);
    assert.equal(voiceCalls.length, 0);

    const principal = await transcribe(principalVoiceUser, 9900);
    assert.equal(principal.status, 200);
    assert.equal(principal.body.school_id, 11);
    assert.deepEqual(principal.body.data, { transcript: 'ఈరోజు 7B లో ఎంతమంది రాలేదు?', locale: 'te-IN' });
    const duplicates = await Promise.all([transcribe(adminVoiceUser, 9900), transcribe(adminVoiceUser, 9900)]);
    assert.deepEqual(duplicates.map(result => result.status).sort(), [200, 409]);
    assert.equal(duplicates.find(result => result.status === 409).body.code, 'VOICE_DUPLICATE');

    await db.exec(`INSERT INTO sic_language_usage (owner_id, request_id, month_start, micro_rupees, settled)
      VALUES (fixture_id(63), fixture_id(9901), date_trunc('month', timezone('Asia/Kolkata', now()))::date, 7900000, true)`);
    const capped = await Promise.all([transcribe(63, 9902), transcribe(63, 9903)]);
    assert.deepEqual(capped.map(result => result.status).sort(), [200, 409]);
    assert.equal(capped.find(result => result.status === 409).body.code, 'VOICE_BUDGET_EXHAUSTED');
    const conversation = await request('/conversations', { user: 63, method: 'POST', body: {}, headers: v2Headers });
    const attempts = paidPrompts.length;
    await v2Ask('How many kids did not turn up in class 8 yesterday?', 63, { conversation_id: conversation.body.data.id }, uuid(9904));
    assert.equal(paidPrompts.length, attempts, 'Sarvam charges also reduce the language model budget');

    voiceUnavailable = true;
    assert.equal((await transcribe(adminVoiceUser, 9905)).status, 503);
    assert.equal((await transcribe(adminVoiceUser, 9905)).body.code, 'VOICE_DUPLICATE');
    assert.equal(voiceCalls.length, 4);
  } finally {
    voiceUnavailable = false;
    await db.exec("DELETE FROM school_settings WHERE key IN ('sic_telugu_voice_enabled', 'sic_language_assistance_enabled')");
  }
});
