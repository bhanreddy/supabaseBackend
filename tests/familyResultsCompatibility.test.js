import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import express from 'express';

import { requireSchoolId } from '../middleware/schoolId.js';

const schoolId = '17';
const student = { id: 'student-1' };
const summary = [{ exam_type: 'fa_results', exam_count: '1' }];
const exams = [{ id: 'exam-1', exam_type: 'fa_results' }];
const results = [{ exam_id: 'exam-1', subjects: [{ subject: 'Math', marks_obtained: 18 }] }];
const resultHistory = [{ exam_id: 'exam-1', subjects_count: '1', total_obtained: '18' }];

function sql(parts, ...values) {
  if (Array.isArray(parts) && !parts.raw) return { list: parts };

  const query = parts.join('?').trim();
  if (!query || /^(AND|HAVING)\b/.test(query)) return { query, values };
  if (query.includes('FROM students s')) return [student];
  if (query.includes('SELECT se.id AS enrollment_id')) return [{ enrollment_id: 'enrollment-1', class_id: 'class-1' }];

  assert.ok(values.includes(schoolId));
  const visibility = values.find(value => value?.query?.includes('e.results_published'));
  assert.match(visibility?.query ?? '', /e\.exam_type::text NOT IN \?/);
  assert.deepEqual(visibility.values[0].list, ['fa_results', 'sa_results']);

  if (query.includes('as exam_count')) return summary;
  if (query.startsWith('SELECT count(DISTINCT e.id)')) return [{ total: 1 }];
  if (query.includes('json_agg')) return results;
  if (query.includes('as exam_id')) return resultHistory;
  if (query.includes('e.id, e.name,')) return exams;
  throw new Error(`Unexpected query: ${query}`);
}

// Postgres.js v4 removed sql.array(). The SQL fixture only implements supported calls.
mock.module('../db.js', {
  defaultExport: sql,
  namedExports: { supabase: {}, supabaseAdmin: {}, createRequestAuthClient: () => {} },
});
const { default: resultsRouter } = await import('../routes/resultsRoutes.js');

test('family Results requests keep their legacy payloads with a v4-compatible SQL predicate', async t => {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { schoolId, roles: [req.get('x-fixture-role')], permissions: ['results.view'] };
    next();
  });
  app.use(requireSchoolId);
  app.use('/api/v1/results', resultsRouter);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/results`;

  const requests = [
    ['/summary/student/student-1?school_id=17', summary],
    ['/list/student/student-1?school_id=17&exam_type=fa_results', exams],
    ['/list/student/student-1?school_id=17&exam_type=fa_results&page=1', {
      records: exams, meta: { total: 1, page: 1, limit: 15, total_pages: 1 },
    }],
    ['/student/student-1?school_id=17&exam_id=exam-1', { student, results }],
    ['/student/student-1?school_id=17', { student, results: resultHistory }],
  ];

  for (const role of ['parent', 'student']) {
    for (const [path, data] of requests) {
      const response = await fetch(base + path, { headers: { 'x-fixture-role': role } });
      assert.equal(response.status, 200, `${role} ${path}`);
      assert.deepEqual(await response.json(), { success: true, school_id: schoolId, data }, `${role} ${path}`);
    }
  }
});
