import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import sharp from 'sharp';
import { sqlFor } from './questionBank/fixture.js';
import { calculateTemplateGeometry, inkBubblesIntoSvg } from '../services/omr/omrTemplateEngine.js';
import { evaluateAnswers } from '../services/omr/omrScoring.js';
import { processOmrImage, sampleBubbleFill } from '../services/omr/omrVisionEngine.js';

const id = (n) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const actor = id(1),
  exam = id(2),
  paper = id(3),
  student = id(4),
  c = id(7),
  sect = id(8),
  p = id(9);
const read = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const code = 'A4_25Q_4OPT_V1';

test('25 ABCD layout, unknown preset, fill bands, blank and multiple corrections', () => {
  const g = calculateTemplateGeometry({ code });
  assert.deepEqual(
    g.questions.map((q) => q.column),
    [...Array(13).fill(0), ...Array(12).fill(1)],
  );
  assert(g.questions.every((q) => q.labelX + 6 < q.bubbles[0].cx - q.bubbles[0].radius));
  assert.deepEqual(g.options, ['A', 'B', 'C', 'D']);
  assert.throws(() => calculateTemplateGeometry({ code: 'bogus' }));
  for (const [ratio, state] of [
    [0.22, 'EMPTY'],
    [0.5, 'AMBIGUOUS'],
    [0.75, 'FILLED'],
  ]) {
    const a = Buffer.alloc(160 * 160, 240),
      disk = [];
    for (let i = -30; i <= 30; i++)
      for (let j = -30; j <= 30; j++) if (i * i + j * j <= 900) disk.push((80 + i) * 160 + 80 + j);
    for (const index of disk.slice(0, Math.round(ratio * disk.length))) a[index] = 10;
    assert.equal(sampleBubbleFill(a, 160, 160, 80, 80, 30).status, state);
  }
  for (const detectedOption of ['MULTIPLE', 'BLANK', 'A']) {
    const result = evaluateAnswers({
      answerKeyQuestions: [{ question_number: 8, correct_option: 'C' }],
      detectedAnswers: [
        {
          questionNumber: 8,
          detectedOption,
          isBlank: detectedOption === 'BLANK',
          isMultiple: detectedOption === 'MULTIPLE',
          manualOverrideOption: 'C',
        },
      ],
    });
    assert.equal(result.totalScore, 1);
    assert.equal(result.multipleCount + result.blankCount, 0);
  }
});

test('HTTP from paper creation through print, review, offline replay, posting and audit', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = sqlFor(db);
  const query = async (str) => (await db.query(str)).rows;
  await db.exec(`
create table schools(id int primary key,name text);
insert into schools values (1,'QA');
create table users(id uuid primary key);
insert into users values ('${actor}');
create table exams(id uuid primary key, school_id int, results_published boolean,name text,academic_year_id uuid);
insert into exams values ('${exam}',1,false,'ST-7','${id(11)}');
create table classes(id uuid primary key,name text);
insert into classes values ('${c}','10');
create table subjects(id uuid primary key,name text);
insert into subjects values ('${id(10)}','English');
create table exam_subjects(id uuid primary key,school_id int,exam_id uuid,max_marks numeric,passing_marks numeric,class_id uuid,class_section_id uuid,is_exam_only boolean,marks_responsibility text,subject_id uuid);
insert into exam_subjects values ('${paper}',1,'${exam}',25,9,'${c}','${sect}',false,'subject_teacher','${id(10)}');
create table student_enrollments(id uuid primary key,student_id uuid,roll_number int,class_section_id uuid,school_id int,status text,deleted_at date,academic_year_id uuid);
create table class_sections(id uuid,school_id int,class_id uuid);
create table persons(id uuid,first_name text,last_name text);
create table students(id uuid,school_id int,person_id uuid,admission_no text,deleted_at date);
insert into class_sections values ('${sect}',1,'${c}'),('${id(21)}',1,'${c}');
insert into persons values ('${p}','QA','A'),('${id(22)}','QA','B');
insert into students values ('${id(12)}',1,'${p}','123456',null),('${id(23)}',1,'${id(22)}','9000123456',null);
insert into student_enrollments values ('${student}','${id(12)}',1,'${sect}',1,'active',null,'${id(11)}'),('${id(24)}','${id(23)}',1,'${id(21)}',1,'active',null,'${id(11)}');
create table marks(school_id int,exam_subject_id uuid,student_enrollment_id uuid,marks_obtained numeric,consolidated_marks_obtained numeric,is_absent boolean,remarks text,entered_by uuid,updated_at timestamptz, unique(school_id,exam_subject_id,student_enrollment_id));
insert into marks values(1,'${paper}','${student}',12,12,false,null,'${actor}',now());
`);
  await db.exec(read('migrations/20260913_v436_premium_omr_engine.sql').split('-- 11. SEED')[0]);
  await db.exec(read('migrations/20260913_v437_omr_engine_hardening.sql').split('-- 8. Grant')[0]);

  await db.exec(`
    CREATE TABLE academic_years(id uuid,school_id int,code text);
    INSERT INTO academic_years VALUES ('${id(11)}',1,'2026-27');
    ALTER TABLE exams ADD COLUMN exam_type text DEFAULT 'slip_test', ADD COLUMN status text DEFAULT 'ongoing',
      ADD COLUMN deleted_at date, ADD COLUMN start_date date DEFAULT '2026-12-27';
    ALTER TABLE exam_subjects ADD COLUMN assessment_schema text DEFAULT 'consolidated',ADD COLUMN deleted_at date,ADD COLUMN exam_date date;
    ALTER TABLE classes ADD COLUMN school_id int DEFAULT 1;
    ALTER TABLE subjects ADD COLUMN school_id int DEFAULT 1;
    ALTER TABLE persons ADD COLUMN school_id int DEFAULT 1;
    ALTER TABLE users ADD COLUMN person_id uuid;
    ALTER TABLE class_sections ADD COLUMN section_id uuid DEFAULT '${id(31)}',ADD COLUMN deleted_at date,
      ADD COLUMN academic_year_id uuid DEFAULT '${id(11)}';
    CREATE TABLE sections(id uuid,school_id int,name text);
    INSERT INTO sections VALUES ('${id(31)}',1,'A'),('${id(32)}',1,'B');
    UPDATE class_sections SET section_id='${id(32)}' WHERE id='${id(21)}';
    CREATE TABLE school_settings(school_id int,key text,value text);
    INSERT INTO persons VALUES ('${id(42)}','QA','Long',1);
    INSERT INTO students VALUES ('${id(43)}',1,'${id(42)}','9000123456',null);
    INSERT INTO student_enrollments VALUES ('${id(44)}','${id(43)}',2,'${sect}',1,'active',null,'${id(11)}');
  `);
  // Upgrade an unscanned legacy 50-row draft, then free this fixture paper for the HTTP flow.
  await db.exec(`INSERT INTO omr_templates(id,school_id,code,name,total_questions,options_per_question)
    VALUES ('${id(66)}',1,'A4_50Q_4OPT_V1','Old 50Q',50,4);
    INSERT INTO omr_exams (id,school_id,exam_subject_id,template_id)
    VALUES ('${id(67)}',1,'${paper}','${id(66)}');`);
  for (let run = 0; run < 2; run++) await db.exec(read('migrations/20261229_omr_slip_tests.sql'));
  assert.equal(
    (await query('SELECT code FROM omr_templates t JOIN omr_exams oe ON oe.template_id=t.id'))[0].code,
    code,
  );
  await db.exec(`DELETE FROM omr_exams WHERE id='${id(67)}'`);
  mock.module(new URL('../db.js', import.meta.url), { exports: { default: sql } });
  const middleware = (req, res, next) => next();
  mock.module(new URL('../middleware/auth.js', import.meta.url), {
    exports: {
      requireAuth(req, res, next) {
        req.schoolId = 1;
        req.user = { internal_id: actor };
        next();
      },
      requirePermission: (code) => (req, res, next) =>
        req.headers.deny === code ? res.sendStatus(403) : next(),
      requireAnyPermission: () => middleware,
    },
  });
  const { default: router } = await import('../routes/omrRoutes.js');
  const app = express();
  app.use(express.json({ limit: '12mb' }), router);
  app.use((err, req, res, next) => {
    console.error(err.message);
    res.status(500).json({ error: err.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const root = `http://127.0.0.1:${server.address().port}`;
  async function call(path, body, expected = 200, headers = {}) {
    const res = await fetch(root + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    assert.equal(res.status, expected, path + ' ' + raw.slice(0, 300));
    if (expected === 403) return;
    const json = JSON.parse(raw);
    return json.data ?? json;
  }
  assert.equal((await call('/papers'))[0].section_name, 'A');
  const templates = await call('/templates');
  const tpl = templates.find((x) => x.code === code);
  const config = { exam_subject_id: paper, template_id: tpl.id, question_count: 25, title: 'English ST-7' };
  await call('/exams', { ...config, question_count: 50 }, 422);
  await call('/exams', { ...config, template_id: id(66), question_count: 50, positive_marks: 0.5 }, 422);
  const omr = (await call('/exams', config, 201)).id;
  const url = '/exams/' + omr;
  const key = url + '/answer-key';
  const questions = Array.from({ length: 25 }, (_, i) => ({ question_number: i + 1, correct_option: 'C' }));
  await call(key, { questions, publish_immediately: true }, 403, { deny: 'omr.publish_answer_key' });
  const draft = await call(key, { questions: questions.slice(0, 24) }, 201);
  assert.equal(draft.status, 'draft');
  await call(key + '/publish', { version: 1 }, 422);
  await call(key, { questions: [...questions, questions[0]] }, 422);
  await call(key, { questions: [{ question_number: 26, correct_option: 'A' }] }, 422);
  await call(key, { questions: [{ question_number: 1, correct_option: 'F' }] }, 422);
  const published = await call(key, { questions, publish_immediately: true }, 201);
  assert.equal(published.status, 'published');
  assert.equal((await call(key)).status, 'published');
  const listed = (await call('/exams'))[0];
  assert.equal(listed.key_published, true);
  assert.equal(listed.question_count, 25);
  const pack = await call(url + '/offline');
  assert.equal(pack.roster.length, 2);
  const print = await call(url + '/print-html');
  assert.equal(print.page_count, 2);
  assert(!print.html.includes('QA B'));
  assert(print.html.includes('9000123456'));
  const svgs = print.html.match(/<svg[^]*?<\/svg>/g);
  const geom = calculateTemplateGeometry({ code });
  const raster = async (index, answers, extra = {}, rotate = 0) => {
    let svg = inkBubblesIntoSvg(svgs[index], geom, { answers });
    svg = inkBubblesIntoSvg(svg, geom, { answers: extra });
    return sharp(Buffer.from(svg)).rotate(rotate, { background: 'white' }).png().toBuffer();
  };
  const correct = Object.fromEntries(questions.map((row) => [row.question_number, 'C']));
  const clean = await raster(0, correct);
  const rotated = await processOmrImage(await raster(0, correct, {}, 3), { templateCode: code });
  assert.equal(rotated.stats.answeredCount, 25);
  assert(rotated.qrPayload);
  const imageBase64 = clean.toString('base64');
  assert.equal(Object.keys((await call(key + '/scan', { imageBase64 })).detected_key).length, 25);
  const one = { omr_exam_id: omr, imageBase64, client_scan_id: 'online-1' };
  await call('/scan', { ...one, sheet_id: 'wrong' }, 422);
  await call('/scan', { ...one, imageBase64: 'AAAA' }, 422);
  const first = await call('/scan', one);
  assert.equal(first.evaluation.totalScore, 25);
  assert.equal(first.evaluation.percentage, 100);
  await call('/scan', { ...one, client_scan_id: 'another' }, 409);
  const replacement = await call('/scan', { ...one, client_scan_id: 'replacement', replace_existing: true });
  assert.notEqual(replacement.scanId, first.scanId);
  const archived = await call('/scans/' + first.scanId);
  assert.equal(archived.status, 'SUPERSEDED');
  assert.equal(archived.raw_capture.sheetId, first.sheetId);
  assert.equal((await call('/scans?exam_id=' + omr)).length, 1);
  const changed = await call(
    key,
    {
      questions: questions.map((q, i) => (i === 0 ? { ...q, correct_option: 'D' } : q)),
      change_reason: 'Test key revision',
      publish_immediately: true,
    },
    201,
  );
  assert.equal(Number((await call('/scans/' + replacement.scanId)).total_score), 24);
  const latest = await call(
    key,
    { questions, change_reason: 'Restore verified key', publish_immediately: true },
    201,
  );
  assert.equal(latest.version, 3);
  assert.equal(Number((await call('/scans/' + replacement.scanId)).total_score), 25);
  const second = await raster(
    1,
    { 1: 'C', 2: 'C', 3: 'C', 4: 'C', 5: 'C', 6: 'C', 7: 'C', 8: 'C', 9: 'C' },
    { 8: 'B' },
  );
  const two = {
    imageBase64: second.toString('base64'),
    client_scan_id: 'offline-2',
    answer_key_id: latest.id,
  };
  const stale = await call('/batch-scan', {
    omr_exam_id: omr,
    scans: [{ ...two, answer_key_id: changed.id }],
  });
  assert.equal(stale[0].code, 'KEY_CHANGED');
  const retry = await call('/batch-scan', { omr_exam_id: omr, scans: [one, two] });
  assert.equal(retry[0].scanId, first.scanId);
  assert.equal(retry[1].status, 'REVIEW_REQUIRED', JSON.stringify(retry));
  const again = await call('/batch-scan', { omr_exam_id: omr, scans: [two] });
  assert.equal(again[0].scanId, retry[1].scanId);
  assert.equal((await query('select distinct student_enrollment_id from omr_scans')).length, 2);
  const scanPath = '/scans/' + retry[1].scanId;
  const details = await call(scanPath);
  assert.equal(Number(details.total_score), 8);
  assert(details.answers[7].evidence_crop.startsWith('data:image/jpeg'));
  await call(url + '/finalize', {}, 409);
  const edit = { question_number: 8, override_option: 'C', reason: 'Double mark confirmed' };
  await call(scanPath + '/override', { ...edit, reason: '   ' }, 422);
  await db.exec('UPDATE omr_settings SET evidence_retention_days=14');
  const policy = await fetch(root + '/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ require_pass_change_approval: true }),
  });
  assert.equal(policy.status, 200);
  assert.equal((await call('/settings')).evidence_retention_days, 14);
  assert.equal((await call('/settings')).require_pass_change_approval, true);
  const result = await call(scanPath + '/override', edit);
  assert.equal(result.before.score, 8);
  assert.equal(result.after.score, 9);
  const fixed = await call(scanPath);
  assert.equal(fixed.raw_capture.score, 8);
  assert.equal(fixed.status, 'VERIFIED');
  assert.equal(fixed.multiple_count, 0);
  assert.equal(fixed.exception_resolved, true);
  assert.equal(fixed.answers[7].detected_option, 'MULTIPLE');
  assert.equal(fixed.answers[7].is_correct, true);
  assert.equal(Number(fixed.answers[7].marks_awarded), 1);
  const stats = await call(url + '/analytics');
  assert.equal(stats.summary.average_score, 68);
  assert.equal(stats.summary.passPercentage, 100);
  assert.equal(stats.question_statistics[7].correct_percentage, 100);
  assert.equal((await call('/exceptions')).length, 0);
  await call(url + '/finalize', {}, 409);
  assert.equal((await call(url + '/finalize', { reason: 'Reviewed pass correction' })).marks_posted, 2);
  const marks = await query(
    'SELECT marks_obtained,consolidated_marks_obtained FROM marks ORDER BY marks_obtained DESC',
  );
  assert.deepEqual(
    marks.map((r) => [+r.marks_obtained, +r.consolidated_marks_obtained]),
    [
      [25, 25],
      [9, 9],
    ],
  );
  const audit = (await call('/audit')).find((r) => r.action === 'OVERRIDE_ANSWER');
  assert.equal(audit.old_values.score, 8);
  assert.equal(audit.new_values.score, 9);
  assert.equal(audit.user_id, actor);
  await assert.rejects(db.exec("UPDATE omr_scans SET raw_capture='{}'::jsonb"), /immutable/);
  await call(key, { questions, publish_immediately: true }, 409);
  const blank = await call(scanPath + '/override', {
    ...edit,
    override_option: 'BLANK',
    reason: 'Verify a blank correction',
  });
  assert.equal(blank.after.score, 8);
  assert.equal((await call(url + '/finalize', { reason: 'Approved review' })).marks_posted, 1);
  assert.equal(Number((await query('SELECT min(consolidated_marks_obtained) AS m FROM marks'))[0].m), 8);
  await call(scanPath + '/override', edit);
  await call(url + '/finalize', { reason: 'Confirmed C' });
  if (process.env.OMR_APP_TEST === '1') {
    const { exerciseApp } = await import('../../SchoolIMS-Frontend/scripts/omr-integration.mjs');
    await exerciseApp({
      root,
      db,
      id,
      omr,
      scanPath,
      geom,
      inkBubblesIntoSvg,
      sharp,
      audit,
      details,
      fixed,
      second,
      clean,
    });
  }
  await db.exec('UPDATE exams SET results_published=true');
  await call(scanPath + '/override', edit, 409);
});
