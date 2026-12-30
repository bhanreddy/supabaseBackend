import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import express from 'express';

// Exercise the mounted payroll handlers without touching salary or school records.
let blocked, lookups;
mock.module('../db.js', { defaultExport: async (parts, schoolId) => {
  assert.match(parts.join('?'), /SELECT payroll_distribution_blocked/);
  assert.equal(schoolId, 42);
  lookups++;
  return [{ payroll_distribution_blocked: blocked }];
} });
mock.module('../config/env.js', { defaultExport: { nodeEnv: 'test' } });
mock.module('../services/notificationService.js', { namedExports: { sendNotificationToUsers: async () => {} } });
mock.module('../routes/teacherPayrollRoutes.js', { defaultExport: express.Router() });
const { default: payroll } = await import('../routes/payrollRoutes.js');

test('Accounts payroll requires permission and honours the school distribution pause independently', async t => {
  const app = express();
  const user = { roles: ['accounts'], permissions: [] };
  app.use(express.json(), (req, res, next) => { req.schoolId = 42; req.user = user; next(); }, payroll);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (path, method = 'POST') => fetch('http://127.0.0.1:' + server.address().port + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  lookups = 0;
  blocked = true;
  assert.equal((await (await request('/process')).json()).code, 'FORBIDDEN');
  assert.equal(lookups, 0);
  user.permissions.push('payroll.process');
  for (const [path, method] of [['/process', 'POST'], ['/record/pay', 'PUT']]) {
    const res = await request(path, method);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'PAYROLL_DISTRIBUTION_BLOCKED');
  }
  blocked = false;
  // A missing pay period reaches input validation after the gate opens.
  assert.equal((await request('/process')).status, 400);
  assert.equal(lookups, 3);
  blocked = true;
  user.roles.push('admin');
  assert.equal((await request('/process')).status, 400);
  assert.equal(lookups, 3);
});
