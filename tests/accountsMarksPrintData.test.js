import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { sendSuccess } from '../utils/apiResponse.js';
import { isSecondaryAssessmentClass, usesSummativeMarksRegister, summativeFormativeKeys } from '../services/summativeMarksPrintService.js';
import { resolveFormativePrintPapers } from '../services/assessmentPrintPapersService.js';
import { assessmentPrintSubjects } from '../services/assessmentPrintMarksService.js';
import { summarizeStudentMarks, displayAssessmentPapers } from '../services/marksTotalsService.js';
import { previousSpecialExamTotals } from '../services/specialExamProgress.js';
import { classifyMarksResult } from '../utils/resultWorkbooks.js';
import { rankResultRows } from '../services/resultRankingService.js';
import { buildSpecialMarksPrint, SPECIAL_MARKS_PDF_LAYOUTS, SPECIAL_MARKS_PDF_ORDERS } from '../utils/specialMarksPrint.js';

// Exercise the actual route handler with an in-memory SQL boundary. Loading
// the application router would initialize production infrastructure; this
// harness never imports db.js and rejects every non-SELECT database operation.
const source = readFileSync(new URL('../routes/resultsRoutes.js', import.meta.url), 'utf8');
const start = source.indexOf("router.get('/accounts/exams/:examId/marks/export'");
const end = source.indexOf('\n/**', start);
const selectionSource = readFileSync(new URL('../services/examTimetableService.js', import.meta.url), 'utf8');
const selectionStart = selectionSource.indexOf('export function selectEffectiveSectionPapers');
const selectionEnd = selectionSource.indexOf('\n/**', selectionStart);
const schoolId = '11111111-1111-4111-8111-111111111111';
const examId = '22222222-2222-4222-8222-222222222222';

test('Special Exam export ranks across the full class before applying section and verdict filters', async () => {
  const sectionA = '33333333-3333-4333-8333-333333333333';
  const sections = [
    { id: '8A', class_id: '8', section_id: sectionA, class_name: '8', section_name: 'A' },
    { id: '8B', class_id: '8', section_id: 'section-b', class_name: '8', section_name: 'B' },
    { id: '9A', class_id: '9', section_id: sectionA, class_name: '9', section_name: 'A' },
  ];
  const papers = ['8', '9'].map((class_id) => ({ class_id, subject_id: 'math', subject_name: 'Math',
    exam_subject_id: `math-${class_id}`, assessment_schema: 'consolidated', max_marks: '100' }));
  const marks = [['8A', 'Fails', 24], ['8A', 'Passes', 91], ['8B', 'Unranked', null], ['8B', 'Other section', 98], ['9A', 'Other class', 100]]
    .map(([class_section_id, student_name, marks_obtained]) => ({
      class_section_id, student_id: student_name, student_name, marks_obtained, mark_id: marks_obtained == null ? null : student_name,
      exam_subject_id: `math-${class_section_id[0]}`, max_marks: '100', passing_marks: '35',
    }));
  const sql = (strings, ...values) => {
    const query = strings.join('?').trim();
    if (!query || query.startsWith('AND ')) {
      if (values.includes(sectionA)) assert.match(query, /exam\.exam_type = 'special' OR/);
      return { fragment: query, values };
    }
    assert.match(query, /^(SELECT|WITH effective_papers)\b/);
    assert.ok(values.includes(schoolId));
    if (query.startsWith('WITH effective_papers')) {
      assert.ok(values.includes(schoolId) && values.includes(examId) && values.includes('year'));
      assert.match(query, /e.exam_type = 'special' AND e.status <> 'cancelled'/);
      return [
        { ...marks[0], marks_obtained: '10.25' },
        { ...marks[1], marks_obtained: 0 },
        { ...marks[1], exam_subject_id: 'pending', mark_id: null },
      ];
    }
    if (query.includes('exam.id, exam.name')) return [{ id: examId, name: 'Special', exam_type: 'special', academic_year_id: 'year' }];
    if (query.includes('COALESCE(NULLIF(teacher_person')) return sections;
    if (query.includes('subject.name AS subject_name')) return papers;
    if (query.includes('mark.id AS mark_id')) return marks;
    if (query.includes('attendance_percentage')) return [];
    if (query.includes('SELECT name FROM schools')) return [{ name: 'School' }];
    throw new Error(`Unexpected read: ${query}`);
  };
  let handler;
  const context = {
    router: { get: (_path, ...handlers) => { handler = handlers.at(-1); } },
    requireAuth: () => {}, requireRole: () => () => {}, asyncHandler: (fn) => fn,
    UUID_RE: /^[0-9a-f-]{36}$/i, ACTIVE_STUDENT_STATUS_ID: 'active', sql,
    ASSESSMENT_PRINT_MARKS_MODES: ['original', 'passing_criteria'], getRequestedRankingMethod: async () => 'competition',
    usesSummativeMarksRegister, assessmentPrintSubjects, summarizeStudentMarks, classifyMarksResult,
    previousSpecialExamTotals, rankResultRows, displayAssessmentPapers, sendSuccess, buildSpecialMarksPrint, SPECIAL_MARKS_PDF_LAYOUTS, SPECIAL_MARKS_PDF_ORDERS,
    buildSchoolMarksWorkbook: ({ sections: exportSections }) => exportSections,
  };
  vm.runInNewContext(selectionSource.slice(selectionStart, selectionEnd).replace('export ', '')
    + '\n' + source.slice(start, end), context);
  const res = { status: () => res, json: (body) => body, setHeader: () => {}, send: (body) => body };
  const query = { section_id: sectionA, result_status: 'fail' };
  const selected = await handler({ schoolId, params: { examId }, query }, res);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].students.length, 1);
  assert.equal(selected[0].students[0].rank, 2);
  assert.equal(selected[0].students[0].previous_special_total, 10.25);
  assert.equal(selected[0].students[0].complete_class_rank, 3);
  assert.equal(selected[1].students.length, 0);
  const print = async (filters) => (await handler({ schoolId, params: { examId }, query: { format: 'print', ...filters } }, res)).data;
  const { html, pdf_orientation: orientation } = await print({ ...query, pdf_order: 'rank_asc', pdf_layout: 'combined' });
  assert.equal(orientation, 'portrait');
  assert.match(html, /class="progress">\+13\.75</);
  assert.match(html, /<td class="rank">2<\/td><td class="rank">3<\/td>.*<td class="verdict outcome">Fail<\/td>/);
  assert.doesNotMatch(html, /Other section|>Passes<|>Unranked</);

  const cases = [
    [{}, 3, ['Fails', 'Passes', 'Unranked', 'Other section', 'Other class']],
    [{ pdf_order: 'rank_asc' }, 3, ['Passes', 'Fails', 'Other section', 'Unranked', 'Other class']],
    [{ pdf_layout: 'combined' }, 2, ['Fails', 'Passes', 'Unranked', 'Other section', 'Other class']],
    [{ pdf_order: 'rank_asc', pdf_layout: 'combined' }, 2, ['Other section', 'Passes', 'Fails', 'Unranked', 'Other class']],
  ];
  for (const [filters, pageCount, names] of cases) {
    const data = await print(filters);
    assert.equal(data.page_count, pageCount);
    assert.equal(data.student_count, names.length);
    assert.deepEqual([...data.html.matchAll(/<td class="student">([^<]+)<\/td>/g)].map(([, name]) => name), names);
    assert.equal(data.html.includes('Special (8TH - All sections)'), filters.pdf_layout === 'combined');
  }
  const passed = await print({ result_status: 'pass', pdf_order: 'rank_asc', pdf_layout: 'combined' });
  assert.match(passed.html, /Other section.*class="section">B<.*class="rank">1<\/td><td class="rank">1<\/td>/);
  assert.match(passed.html, /Passes.*class="progress">—</);
  assert.match(passed.html, /Passes.*class="section">A<.*class="rank">1<\/td><td class="rank">2<\/td>/);
  assert.doesNotMatch(passed.html, />Fails<|>Unranked</);
});

for (const summative of [false, true]) {
  test(`client ${summative ? 'SA' : 'FA'} print payload preserves saved precision and every cohort row without any writes`, async () => {
    const exam = { id: examId, name: summative ? 'SA-1' : 'FA-1', exam_type: summative ? 'sa_results' : 'fa_results', academic_year_id: 'year' };
    const sections = [{ id: 'section', class_id: 'class', class_name: '8', section_name: 'A', teacher_name: 'Teacher' }];
    const papers = [{ exam_subject_id: 'paper', subject_id: 'english', subject_name: 'English', class_id: 'class',
      class_section_id: null, assessment_schema: 'component', max_marks: '50', slip_test_max_marks: '20' }];
    const marks = Object.freeze(['student-1', 'student-2'].map((student_id) => Object.freeze({
      class_section_id: 'section', student_id, student_name: student_id, exam_subject_id: 'paper',
      max_marks: '50', mark_id: `mark-${student_id}`, marks_obtained: '43.27',
      participation_marks: '7.2', written_work_marks: '7.3', project_work_marks: '7.7', slip_test_marks: '1.23',
    })));
    const formativeRows = Object.freeze([{ student_id: 'student-1', class_section_id: 'section', marks_obtained: '18.29', slip_test_marks: '7.23' }]);
    const original = JSON.stringify({ marks, formativeRows });
    const queries = [];
    const sql = (strings, ...values) => {
      const query = strings.join('?').trim();
      if (!query || query.startsWith('AND ')) return { fragment: query, values };
      assert.match(query, /^SELECT\b/);
      assert.ok(values.includes(schoolId), 'every read must include the authenticated school');
      queries.push(query);
      if (query.includes('formative.name AS exam_name')) return Promise.resolve(formativeRows);
      if (query.includes('exam.id, exam.name')) return Promise.resolve([exam]);
      if (query.includes('COALESCE(NULLIF(teacher_person')) return Promise.resolve(sections);
      if (query.includes('subject.name AS subject_name')) return Promise.resolve(papers);
      if (query.includes('mark.id AS mark_id')) return Promise.resolve(marks);
      if (query.includes('attendance_percentage')) return Promise.resolve([]);
      if (query.includes('SELECT name FROM schools')) return Promise.resolve([{ name: 'School' }]);
      throw new Error(`Unexpected read: ${query}`);
    };
    sql.array = (values) => values;
    let handler;
    const forbiddenCalculation = () => { throw new Error('Client print must not run server print calculations'); };
    const context = {
      router: { get: (_path, ...handlers) => { handler = handlers.at(-1); } },
      requireAuth: () => {}, requireRole: () => () => {}, asyncHandler: (fn) => fn,
      UUID_RE: /^[0-9a-f-]{36}$/i, ACTIVE_STUDENT_STATUS_ID: 'active', sql,
      ASSESSMENT_PRINT_MARKS_MODES: ['original', 'passing_criteria'],
      getRequestedRankingMethod: async () => 'competition', sendSuccess,
      usesSummativeMarksRegister, summativeFormativeKeys,
      assessmentPrintSubjects: forbiddenCalculation, prepareSummativeMarksSection: forbiddenCalculation,
      buildAssessmentMarksPrint: forbiddenCalculation, buildSchoolMarksWorkbook: forbiddenCalculation,
    };
    vm.runInNewContext(selectionSource.slice(selectionStart, selectionEnd).replace('export ', '')
      + '\n' + source.slice(start, end), context);
    let status = 200;
    let response;
    const res = { status: (code) => { status = code; return res; }, json: (body) => { response = body; return body; } };
    await handler({ schoolId, params: { examId }, query: {
      format: 'print', renderer: 'client', marks_mode: 'passing_criteria', result_status: 'fail',
    } }, res);
    assert.equal(status, 200);
    assert.equal(response.school_id, schoolId);
    assert.equal(response.data.print_data_version, 1);
    assert.equal(response.data.sections[0].students.length, 2, 'client needs full cohort before ranking/filtering');
    assert.equal(response.data.sections[0].students[0].subjects[0].marks_obtained, 43.27);
    assert.equal(response.data.sections[0].students[0].subjects[0].slip_test_marks, 1.23);
    assert.equal(response.data.sections[0].students[0].subjects[0].participation_marks, 7.2);
    assert.equal(response.data.formativeRows.length, summative ? 1 : 0);
    if (summative) assert.equal(response.data.formativeRows[0].slip_test_marks, '7.23');
    assert.equal(JSON.stringify({ marks, formativeRows }), original);
    assert.equal(queries.length, summative ? 7 : 6);
  });
}

for (const format of ['print', 'xlsx']) {
  test(`legacy ${format} route keeps reads immutable and resolves English only for the affected print section`, async () => {
    const exam = { id: examId, name: 'FA-1', exam_type: 'fa_results', academic_year_id: 'year' };
    const sections = ['A', 'B'].map((name) => ({ id: name, class_id: 'class', class_name: '9', section_name: name }));
    const papers = [{ exam_subject_id: 'english', subject_id: 'english', subject_name: 'English', class_id: 'class',
      class_section_id: null, assessment_schema: 'consolidated', max_marks: '20', passing_marks: '7',
      participation_max_marks: '10', written_work_max_marks: '10', project_work_max_marks: '10', slip_test_max_marks: '20' }];
    const marks = sections.map((section) => Object.freeze({
      class_section_id: section.id, student_id: section.id, student_name: section.id, exam_subject_id: 'english',
      mark_id: section.id, max_marks: '20', passing_marks: '7', marks_obtained: section.id === 'A' ? '43.5' : '17',
      participation_marks: '10', written_work_marks: '10', project_work_marks: '10', slip_test_marks: '13.5',
    }));
    const before = JSON.stringify({ papers, marks });
    const sql = (strings, ...values) => {
      const query = strings.join('?').trim();
      if (!query || query.startsWith('AND ')) return {};
      assert.match(query, /^SELECT\b/, 'export must never write marks or configuration');
      assert.ok(values.includes(schoolId));
      if (query.includes('exam.id, exam.name')) return Promise.resolve([exam]);
      if (query.includes('COALESCE(NULLIF(teacher_person')) return Promise.resolve(sections);
      if (query.includes('subject.name AS subject_name')) return Promise.resolve(papers);
      if (query.includes('mark.id AS mark_id')) return Promise.resolve(marks);
      if (query.includes('attendance_percentage')) return Promise.resolve([]);
      if (query.includes('SELECT name FROM schools')) return Promise.resolve([{ name: 'School' }]);
      throw new Error(`Unexpected read: ${query}`);
    };
    let handler;
    let prepared;
    const capture = (input) => { prepared = input.sections; return { html: 'captured' }; };
    const context = {
      router: { get: (_path, ...handlers) => { handler = handlers.at(-1); } },
      requireAuth: () => {}, requireRole: () => () => {}, asyncHandler: (fn) => fn,
      UUID_RE: /^[0-9a-f-]{36}$/i, ACTIVE_STUDENT_STATUS_ID: 'active', sql,
      ASSESSMENT_PRINT_MARKS_MODES: ['original', 'passing_criteria'],
      getRequestedRankingMethod: async () => 'competition', sendSuccess,
      usesSummativeMarksRegister, summativeFormativeKeys, isSecondaryAssessmentClass,
      resolveFormativePrintPapers, assessmentPrintSubjects, summarizeStudentMarks,
      displayAssessmentPapers, classifyMarksResult, rankResultRows,
      buildAssessmentMarksPrint: capture, buildSchoolMarksWorkbook: capture,
    };
    vm.runInNewContext(selectionSource.slice(selectionStart, selectionEnd).replace('export ', '')
      + '\n' + source.slice(start, end), context);
    const res = { status: () => res, json: (body) => body, setHeader: () => {}, send: (body) => body };
    await handler({ schoolId, params: { examId }, query: { format } }, res);
    assert.equal(prepared[0].papers[0].assessment_schema, format === 'print' ? 'component' : 'consolidated');
    assert.equal(prepared[0].papers[0].max_marks, format === 'print' ? 50 : 20);
    assert.equal(prepared[0].students[0].percentage, format === 'print' ? 87 : 217.5);
    assert.equal(prepared[1].papers[0].assessment_schema, 'consolidated');
    assert.equal(prepared[1].students[0].percentage, 85);
    assert.equal(JSON.stringify({ papers, marks }), before);
  });
}
