import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

let enabledSchool = 17;
function sql(parts, ...values) {
  if (!parts.raw) return parts;
  return Promise.resolve(values[0] === enabledSchool
    ? [{ feature_key: 'curriculum_v2' }]
    : []);
}
mock.module('../db.js', { defaultExport: sql });
const { schoolFeaturePolicy } = await import('../middleware/schoolFeaturePolicy.js');
const { curriculumTenantGuard } = await import('../middleware/curriculumTenantGuard.js');

test('legacy routes keep their result, and new routes require both the release and school grants', async t => {
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers.authorization === 'Bearer fixture') req.user = {
      schoolId: Number(req.headers['x-fixture-school'] || 17),
      internal_id: 'user', roles: ['teacher'], permissions: [],
    };
    next();
  });
  app.use(schoolFeaturePolicy);
  app.get('/api/v1/fees/collection-summary', (_req, res) => res.json({ amount: 23 }));
  app.get('/api/v1/question-bank/assigned', curriculumTenantGuard, (req, res) => {
    assert.equal(req.schoolId, 17);
    res.json({ school_id: req.schoolId });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const headers = { authorization: 'Bearer fixture' };
  const prior = process.env.SCHOOLIMS_ENABLED_MODULES;
  t.after(() => {
    if (prior === undefined) delete process.env.SCHOOLIMS_ENABLED_MODULES;
    else process.env.SCHOOLIMS_ENABLED_MODULES = prior;
  });
  delete process.env.SCHOOLIMS_ENABLED_MODULES;
  const oldFees = await fetch(base + '/fees/collection-summary', { headers });
  assert.equal(oldFees.status, 200);
  assert.deepEqual(await oldFees.json(), { amount: 23 });
  assert.equal((await fetch(base + '/question-bank/assigned', { headers })).status, 403);
  assert.equal((await fetch(base + '/student/today')).status, 401);

  process.env.SCHOOLIMS_ENABLED_MODULES = 'curriculum_v2';
  const authorized = await fetch(base + '/question-bank/assigned?school_id=17', { headers });
  assert.equal(authorized.status, 200);
  assert.equal((await fetch(base + '/question-bank/assigned?school_id=18', { headers })).status, 403);
  enabledSchool = 18;
  assert.equal((await fetch(base + '/question-bank/assigned', { headers })).status, 403);
});
