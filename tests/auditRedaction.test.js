import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mock, test } from 'node:test';
import express from 'express';

const auditRows = [];
const db = (parts, ...values) => {
  assert.match(parts.join(''), /INSERT INTO public\.audit_logs/);
  auditRows.push(values);
  return Promise.resolve([]);
};
db.json = value => value;
mock.module('../db.js', { defaultExport: db });
const { auditLogger } = await import('../middleware/audit.js');

test('payment responses and audit metadata survive without request or response payloads', async t => {
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.schoolId = '42';
    req.user = { internal_id: 'synthetic-actor' };
    next();
  });
  app.use(auditLogger);
  const router = express.Router();
  router.post('/credentials', (_req, res) => res.status(201).json({ data: { state: 'CONFIGURED' } }));
  router.get('/status', (_req, res) => res.json({ data: { state: 'CONFIGURED' } }));
  router.post('/reset/:token', (_req, res) => res.status(400).json({ error: 'Invalid request' }));
  app.use('/api/v1/admin/payments', router);

  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port + '/api/v1/admin/payments';
  const headers = { 'Content-Type': 'application/json', 'X-Request-Id': 'synthetic-request' };
  const response = await fetch(origin + '/credentials?secret=synthetic-query', {
    method: 'POST', headers,
    body: JSON.stringify({ app_id: 'synthetic-app', secret_key: 'synthetic-credential', nested: { password: 'synthetic-password' } }),
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { data: { state: 'CONFIGURED' } });
  const status = await fetch(origin + '/status', { headers });
  assert.deepEqual(await status.json(), { data: { state: 'CONFIGURED' } });
  const reset = await fetch(origin + '/reset/synthetic-path', { method: 'POST', headers });
  assert.equal(reset.status, 400);
  await reset.json();

  assert.deepEqual(auditRows.map(row => row.slice(0, 6)), [
    [42, 'synthetic-actor', 'POST /api/v1/admin/payments/credentials', 'admin', null, { statusCode: 201 }],
    [42, 'synthetic-actor', 'GET /api/v1/admin/payments/status', 'admin', null, { statusCode: 200 }],
    [42, 'synthetic-actor', 'POST /api/v1/admin/payments/reset/:token', 'admin', null, { statusCode: 400 }],
  ]);
  assert.ok(auditRows.every(row => row.at(-1) === 'synthetic-request'));
});
