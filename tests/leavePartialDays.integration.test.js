import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';

const userId = '11111111-1111-4111-8111-111111111111';
const personId = '22222222-2222-4222-8222-222222222222';
const localAdmin = '33333333-3333-4333-8333-333333333333';
const foreignAdmin = '44444444-4444-4444-8444-444444444444';

test('fresh compatible expansion allows an old-server insert and date edit', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE leave_applications (id integer PRIMARY KEY, start_date date NOT NULL,
      end_date date NOT NULL, half_day boolean NOT NULL DEFAULT false,
      CONSTRAINT chk_leave_half_day_single_date CHECK (NOT half_day OR start_date = end_date));
  `);
  await pg.exec(await fs.readFile(new URL('../migrations/20261122_leave_partial_day_compatibility.sql', import.meta.url), 'utf8'));
  await pg.exec(`INSERT INTO leave_applications (id, start_date, end_date, half_day)
    VALUES (1, '2026-11-22', '2026-11-22', true);
    UPDATE leave_applications SET start_date = '2026-11-23', end_date = '2026-11-23' WHERE id = 1;`);
  assert.deepEqual((await pg.query('SELECT half_day_date::text, half_day_period FROM leave_applications')).rows,
    [{ half_day_date: '2026-11-23', half_day_period: 'unspecified' }]);
});

test('partial-day storage and leave routes preserve totals, sessions and tenant isolation', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE schools(id integer PRIMARY KEY, is_active boolean NOT NULL);
    INSERT INTO schools VALUES (1, true), (2, true);
    CREATE TABLE persons(id uuid PRIMARY KEY, display_name text);
    CREATE TABLE users(id uuid PRIMARY KEY, person_id uuid, school_id integer, account_status text, deleted_at timestamptz);
    CREATE TABLE staff(id uuid, person_id uuid, school_id integer, deleted_at timestamptz);
    CREATE TABLE roles(id uuid, code text); CREATE TABLE user_roles(user_id uuid, role_id uuid);
    CREATE TABLE leave_applications(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id integer NOT NULL,
      applicant_id uuid NOT NULL, leave_type text NOT NULL, start_date date NOT NULL, end_date date NOT NULL,
      half_day boolean NOT NULL DEFAULT false, reason text, reason_te text, status text DEFAULT 'pending',
      reviewed_by uuid, reviewed_at timestamptz, review_remarks text, review_remarks_te text, payroll_treatment text,
      created_at timestamptz DEFAULT now(), CHECK(end_date >= start_date),
      CONSTRAINT chk_leave_half_day_single_date CHECK(half_day = false OR start_date = end_date));
    INSERT INTO persons VALUES('${personId}', 'Employee');
    INSERT INTO users VALUES('${userId}','${personId}',1,'active',null),
      ('${localAdmin}', null, 1, 'active', null), ('${foreignAdmin}', null, 2, 'active', null);
    INSERT INTO roles VALUES (gen_random_uuid(), 'admin');
    INSERT INTO user_roles SELECT users.id, roles.id FROM users CROSS JOIN roles WHERE users.person_id IS NULL;
    INSERT INTO leave_applications(school_id,applicant_id,leave_type,start_date,end_date,half_day,reason)
      VALUES(1,'${userId}','sick','2026-10-01','2026-10-01',true,'Legacy');
  `);
  const strictMigration = await fs.readFile(new URL('../migrations/20261118_leave_partial_days.sql', import.meta.url), 'utf8');
  const migration = await fs.readFile(new URL('../migrations/20261122_leave_partial_day_compatibility.sql', import.meta.url), 'utf8');
  await pg.exec(strictMigration);
  await pg.exec(migration);
  await pg.exec(migration);
  const outboxMigration = await fs.readFile(new URL('../migrations/20261120_leave_submission_outbox.sql', import.meta.url), 'utf8');
  await pg.exec(outboxMigration);
  await pg.exec(outboxMigration);
  const legacy = (await pg.query('SELECT half_day_period FROM leave_applications')).rows[0];
  assert.equal(legacy.half_day_period, 'unspecified');
  const oldSql = await pg.query(`INSERT INTO leave_applications
    (school_id, applicant_id, leave_type, start_date, end_date, half_day)
    VALUES (1, $1, 'sick', '2026-10-08', '2026-10-08', true)
    RETURNING id, half_day_period`, [userId]);
  assert.equal(oldSql.rows[0].half_day_period, 'unspecified');
  const oldEdit = await pg.query(`UPDATE leave_applications
    SET start_date = '2026-10-09', end_date = '2026-10-09'
    WHERE id = $1 RETURNING half_day_date::text, half_day_period`, [oldSql.rows[0].id]);
  assert.deepEqual(oldEdit.rows[0], { half_day_date: '2026-10-09', half_day_period: 'unspecified' });
  for (const [halfDate, session] of [[null, 'morning'], ['2026-11-30', 'morning'], ['2026-11-19', null], ['2026-11-19', 'unspecified']]) {
    await assert.rejects(pg.query(`INSERT INTO leave_applications(school_id,applicant_id,leave_type,start_date,end_date,half_day,half_day_date,half_day_period)
      VALUES(1,$1,'sick','2026-11-18','2026-11-20',true,$2,$3)`, [userId, halfDate, session]), { code: '23514' });
  }

  function compile(strings, values, params) {
    return strings.reduce((out, part, i) => {
      out += part;
      if (i >= values.length) return out;
      const value = values[i];
      if (value?.fragment) return out + compile(value.strings, value.values, params);
      params.push(value); return out + `$${params.length}`;
    }, '');
  }
  function sql(strings, ...values) {
    return { fragment: true, strings, values, then(resolve, reject) {
      const params = []; return pg.query(compile(strings, values, params), params).then(r => r.rows).then(resolve, reject);
    } };
  }
  sql.array = (values) => values;
  mock.module('../db.js', { defaultExport: sql });
  mock.module('../middleware/auth.js', { namedExports: { requireAuth: (req, res, next) => next(), requirePermission: () => (req, res, next) => next() } });
  const immediate = [];
  mock.module('../services/notificationService.js', { namedExports: {
    sendNotificationToUsers: async (...args) => immediate.push(args),
    sendNotificationToUsersWithReport: async () => assert.fail('Use an injected sender in the worker test'),
  } });
  mock.module('../services/geminiTranslator.js', { namedExports: { translateFields: async () => ({}) } });
  mock.module('../services/automationEventService.js', { namedExports: { AUTOMATION_EVENTS: {}, emitSchoolEvent() {} } });
  mock.module('../services/leaveSubstitutionService.js', { namedExports: { handleStaffLeaveCancelled: async () => {} } });
  mock.module('../services/leavePayrollContextService.js', { namedExports: {
    LEAVE_PAYROLL_TREATMENTS: { PAID_CL: 'PAID_CL' }, attachLeavePayrollContext: async rows => rows,
    defaultPayrollTreatment: () => 'PAID_CL', findLockedPayrollForLeave: async () => null,
  } });
  const { default: router } = await import('../routes/leavesRoutes.js');
  const app = express(); app.use(express.json());
  app.use((req, res, next) => {
    const isAdmin = req.headers['x-test-admin'] === 'true';
    req.schoolId = Number(req.headers['x-test-school'] || 1);
    req.user = { internal_id: isAdmin ? localAdmin : userId, roles: isAdmin ? ['admin'] : [], permissions: [] };
    next();
  });
  app.use('/leaves', router);
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/leaves`;
  const request = async (body, method = 'POST', suffix = '', school = 1, asAdmin = false) => {
    const response = await fetch(base + suffix, { method, headers: { 'content-type': 'application/json', 'x-test-school': String(school), 'x-test-admin': String(asAdmin) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const input = { leave_type: 'sick', start_date: '2026-11-18', end_date: '2026-11-20', half_day: true, half_day_date: '2026-11-19', half_day_period: 'morning', reason: 'Appointment' };
  delete process.env.LEAVE_MIXED_DAY_ENABLED;
  // A legacy deployment setting must never restore immediate submission alerts.
  process.env.LEAVE_SUBMISSION_SCHEDULED_ENABLED = 'false';
  assert.equal((await request(input)).status, 400);
  const olderClient = await request({ leave_type: 'sick', start_date: '2026-10-02', end_date: '2026-10-02', half_day: true, reason: 'Appointment' });
  assert.equal(olderClient.status, 201, JSON.stringify(olderClient.body));
  assert.equal(olderClient.body.data.leave.half_day_period, 'unspecified');
  assert.equal(olderClient.body.data.leave.total_days, 0.5);
  const olderLeaveId = olderClient.body.data.leave.id;
  const moved = await request({ start_date: '2026-10-03', end_date: '2026-10-03' }, 'PUT', `/${olderClient.body.data.leave.id}`);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.data.leave.half_day_date.slice(0, 10), '2026-10-03');
  assert.deepEqual((await pg.query('SELECT leave_id FROM leave_submission_outbox')).rows, [{ leave_id: olderLeaveId }]);
  assert.deepEqual(immediate, []);
  const approved = await request({ status: 'approved' }, 'PUT', `/${olderLeaveId}`, 1, true);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.leave.status, 'approved');
  assert.equal(immediate.length, 1);
  assert.deepEqual(immediate[0].slice(0, 2), [[userId], 'LEAVE_APPROVED']);
  process.env.LEAVE_MIXED_DAY_ENABLED = 'true';
  for (const change of [{ half_day_period: null }, { half_day_date: '2026-11-21' }, { start_date: '2026-02-30' }, { end_date: '2026-11-17' }]) {
    assert.equal((await request({ ...input, ...change })).status, 400);
  }
  const created = await request({ ...input, school_id: 2 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const leave = created.body.data.leave;
  assert.equal(leave.school_id, 1);
  assert.equal(leave.half_day_period, 'morning');
  const listed = await request(null, 'GET');
  assert.equal(listed.body.data.find(row => row.id === leave.id).total_days, 2.5);
  const detail = await request(null, 'GET', `/${leave.id}`);
  assert.equal(detail.body.data.half_day_date.slice(0, 10), '2026-11-19');
  assert.equal(detail.body.data.total_days, 2.5);
  assert.equal((await request(null, 'GET', `/${leave.id}`, 2)).status, 404);
  assert.equal((await request({ reason: 'Cross-school edit' }, 'PUT', `/${leave.id}`, 2)).status, 404);
  assert.equal((await request(input)).status, 400);
  assert.equal((await request({ end_date: '2026-11-18' }, 'PUT', `/${leave.id}`)).status, 400);
  const full = await request({ half_day: false }, 'PUT', `/${leave.id}`);
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(full.body.data.leave.half_day_period, null);
  assert.equal(full.body.data.leave.half_day_date, null);
  const partial = await request({ end_date: '2026-11-19', half_day: true, half_day_date: '2026-11-19', half_day_period: 'afternoon' }, 'PUT', `/${leave.id}`);
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal((await request(null, 'GET', `/${leave.id}`)).body.data.total_days, 1.5);

  const queued = (await pg.query('SELECT leave_id, school_id FROM leave_submission_outbox ORDER BY queued_at, leave_id')).rows;
  assert.deepEqual(queued, [{ leave_id: olderLeaveId, school_id: 1 }, { leave_id: leave.id, school_id: 1 }]);

  await pg.exec(`UPDATE leave_submission_outbox SET queued_at = '2026-11-20T02:29:00Z'`);
  const afterCutoff = await request({ ...input, start_date: '2026-11-23', end_date: '2026-11-23', half_day: false, half_day_date: null, half_day_period: null });
  assert.equal(afterCutoff.status, 201);
  const afterCutoffId = afterCutoff.body.data.leave.id;
  await pg.query('UPDATE leave_submission_outbox SET queued_at = $1 WHERE leave_id = $2', ['2026-11-20T02:30:01Z', afterCutoffId]);
  assert.equal(immediate.length, 1);

  const [{ id: cancelledId }] = await sql`
    INSERT INTO leave_applications(school_id, applicant_id, leave_type, start_date, end_date, status)
    VALUES (1, ${userId}, 'sick', '2026-11-24', '2026-11-24', 'cancelled') RETURNING id
  `;
  await pg.query('INSERT INTO leave_submission_outbox (leave_id, school_id, queued_at) VALUES ($1, 1, $2)', [cancelledId, '2026-11-20T02:29:30Z']);

  const { sendQueuedLeaveSubmissions } = await import('../services/leaveSubmissionJobService.js');
  const sends = [];
  const runAt = (timestamp) => sendQueuedLeaveSubmissions({ now: () => Date.parse(timestamp), send: async (ids, event, params, context) => {
    sends.push({ ids, event, params, context });
    if (sends.length === 1) return {
      tokenResults: [{ success: true, token: 'delivered-token' }],
      recipientRows: [{ status: 'failed', error_code: 'messaging/server-unavailable' }],
    };
    return { tokenResults: [], recipientRows: [] };
  } });
  assert.equal((await runAt('2026-11-20T02:29:59Z')).completed, 0);
  assert.deepEqual(sends, []);
  assert.deepEqual(await runAt('2026-11-20T02:30:30Z'), { completed: 2, deferred: 1, failed: 0, schoolErrors: 0 });
  await runAt('2026-11-20T02:30:45Z');
  await runAt('2026-11-20T02:31:00Z');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].context.idempotencyKey, `leave-submission:${leave.id}`);
  assert.equal(sends[0].context.dispatchDeadline, Date.parse('2026-11-20T02:31:00Z'));
  assert.equal((await runAt('2026-11-20T14:30:30Z')).completed, 2);
  assert.equal(sends.length, 3);
  assert.ok(sends.every(({ ids, event, context }) => ids.length === 1 && ids[0] === localAdmin && event === 'LEAVE_SUBMITTED' && context.schoolId === 1));
  const retried = sends.slice(1).find(({ context }) => context.idempotencyKey === `leave-submission:${leave.id}`);
  assert.deepEqual(retried.context.deliveredTokenHashes, [createHash('sha256').update('delivered-token').digest('hex')]);
  assert.equal((await pg.query('SELECT count(*)::int AS count FROM leave_submission_outbox')).rows[0].count, 0);
});
