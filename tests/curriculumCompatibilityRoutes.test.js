import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const assessmentId = '6e57d0bc-c0ec-4cc1-bce7-8df5dc02bfa2';
const assignmentId = '6bd664c7-02d2-4fcc-9ea1-76a6358c6561';
mock.module('../services/questionBank/runtimeService.js', {
  namedExports: {
    assertProjectionAssigned() {},
    assertStudentAssessmentAccess() {},
    buildQuestionSnapshot() {},
    resolveStudentIdentity() {},
    createQuestionRuntimeService: () => ({
      list: async ({ schoolId, academicYearId }) => ({ items: [{ schoolId, academicYearId }], next_offset: null }),
    }),
  },
});
mock.module('../services/curriculumAssessmentService.js', {
  defaultExport: { getSnapshots: async ({ schoolId }) => [{ schoolId }] },
});
const {default: curriculumRouter} = await import('../routes/curriculumV1Routes.js');
const {default: questionBankRouter} = await import('../routes/questionBankRoutes.js');

test('curriculum aliases share the canonical route registrations', () => {
  for (const [method, path] of [
    ['post', '/assessments/:id/publish'],
    ['get', '/assessments/:id/snapshots'],
    ['get', '/assessments/:id/figures/:assetId/:revision/download'],
    ['get', '/assessments/:id/paper'],
    ['post', '/assessment-assignments/:id/attempts'],
    ['patch', '/assessment-attempts/:id'],
    ['post', '/assessment-attempts/:id/submit'],
  ]) {
    assert.ok(curriculumRouter.stack.some(({ route }) =>
      route?.methods[method] && Array.isArray(route.path)
      && route.path.includes(path) && route.path.includes('/curriculum' + path)), path);
  }
});

test('both snapshot URLs respond and the assigned list validates tenant separately from query fields', async t => {
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers.authorization === 'Bearer fixture') {
      req.user = { id: 'teacher', schoolId: 17, roles: ['teacher'], permissions: ['academics.manage'] };
    }
    next();
  });
  app.use('/api/v1/question-bank', questionBankRouter);
  app.use('/api/v1', curriculumRouter);
  app.get('/api/v1/legacy-route', (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const headers = { authorization: 'Bearer fixture' };
  assert.equal((await fetch(base + '/legacy-route')).status, 200);
  for (const prefix of ['', '/curriculum']) {
    const snapshots = await fetch(base + prefix + `/assessments/${assessmentId}/snapshots`, { headers });
    assert.equal(snapshots.status, 200);
    assert.deepEqual((await snapshots.json()).data, [{ schoolId: 17 }]);
  }
  const assigned = base + `/question-bank/assigned?academicYearId=${assignmentId}&versionId=${assessmentId}`;
  const allowed = await fetch(assigned + '&school_id=17', { headers });
  assert.equal(allowed.status, 200);
  assert.equal((await fetch(assigned + '&school_id=18', { headers })).status, 403);
  assert.equal((await fetch(assigned + '&unknown=true', { headers })).status, 422);
});
