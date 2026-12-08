import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import express from 'express';
import { sqlFor } from './questionBank/fixture.js';
import { createFeeRecoveryFixture } from './support/feeRecoveryDatabase.js';

const pg = new PGlite({ extensions: { btree_gist } });
const sql = sqlFor(pg);
sql.unsafe = query => sql([query]);

const schoolId = 42;
let studentId;
let singleFeeId;
let combinedFeeIds;
let fineId;
let server;
let origin;

before(async () => {
  await createFeeRecoveryFixture({ unsafe: query => pg.exec(query) });
  await pg.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    ALTER TABLE fee_types ADD COLUMN name_te text;
    ALTER TABLE receipts ADD COLUMN fee_type text DEFAULT 'tuition';
    ALTER TABLE audit_logs ADD COLUMN ip_address inet, ADD COLUMN user_agent text, ADD COLUMN request_id text;
    CREATE UNIQUE INDEX idx_fee_txn_ref_unique ON fee_transactions(school_id, transaction_ref);
  `);
  const fineSchema = await readFile(new URL('../migrations/20260912_v422_fine_penalty_adjustments.sql', import.meta.url), 'utf8');
  for (const name of ['fine_categories', 'fine_policies', 'fines', 'fine_payments']) {
    const start = fineSchema.indexOf(`CREATE TABLE IF NOT EXISTS public.${name} (`);
    const end = fineSchema.indexOf('\n);', start);
    assert.ok(start >= 0 && end > start, name);
    await pg.exec(fineSchema.slice(start, end + 3));
  }
  for (const name of ['20260731_school_scoped_receipt_numbers.sql', '20261206_receipt_number_width.sql']) {
    await pg.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  await pg.exec(`
    CREATE TRIGGER fixture_receipt AFTER INSERT ON fee_transactions
      FOR EACH ROW EXECUTE FUNCTION auto_generate_receipt();
    INSERT INTO schools (id, name, code) VALUES (42, 'Fee collection fixture', 'TEST');
    INSERT INTO genders (id, name) VALUES (1, 'Male');
    INSERT INTO student_statuses (id, code) VALUES (1, 'active');
  `);
  const [person] = await sql`INSERT INTO persons (school_id, first_name, display_name, gender_id)
    VALUES (${schoolId}, 'Test', 'Test student', 1) RETURNING id`;
  const [student] = await sql`INSERT INTO students (school_id, person_id, admission_no, admission_date, status_id)
    VALUES (${schoolId}, ${person.id}, 'TEST', '2026-04-01', 1) RETURNING id`;
  studentId = student.id;
  const [year] = await sql`INSERT INTO academic_years (school_id, code, start_date, end_date)
    VALUES (${schoolId}, '2026-27', '2026-04-01', '2027-03-31') RETURNING id`;
  const [classRow] = await sql`INSERT INTO classes (school_id, name) VALUES (${schoolId}, 'Test') RETURNING id`;
  const feeIds = [];
  for (const name of ['Single fee', 'Combined fee A', 'Combined fee B']) {
    const [type] = await sql`INSERT INTO fee_types (school_id, name) VALUES (${schoolId}, ${name}) RETURNING id`;
    const [structure] = await sql`INSERT INTO fee_structures (school_id, academic_year_id, class_id, fee_type_id, amount)
      VALUES (${schoolId}, ${year.id}, ${classRow.id}, ${type.id}, 100) RETURNING id`;
    const [fee] = await sql`INSERT INTO student_fees (school_id, student_id, fee_structure_id, amount_due)
      VALUES (${schoolId}, ${studentId}, ${structure.id}, 100) RETURNING id`;
    feeIds.push(fee.id);
  }
  [singleFeeId, ...combinedFeeIds] = feeIds;
  const [category] = await sql`INSERT INTO fine_categories (school_id, name, code)
    VALUES (${schoolId}, 'Test fine', 'TEST') RETURNING id`;
  const [fine] = await sql`INSERT INTO fines (school_id, student_id, fine_no, category_id, reason,
      requested_amount, approved_amount, original_amount, outstanding_amount, status)
    VALUES (${schoolId}, ${studentId}, 'TEST-1', ${category.id}, 'Test fine', 5, 5, 5, 5, 'POSTED')
    RETURNING id`;
  fineId = fine.id;

  mock.module('../db.js', { defaultExport: sql, namedExports: { supabase: {}, supabaseAdmin: {} } });
  const pass = (req, res, next) => next();
  mock.module('../middleware/auth.js', { namedExports: {
    requireAuth: pass, requirePermission: () => pass, requireAnyPermission: () => pass,
  } });
  mock.module('../middleware/requireRole.js', { namedExports: { requireRole: () => pass } });
  mock.module('../services/notificationService.js', { namedExports: { sendNotificationToUsers: async () => {} } });
  mock.module('../services/automationEventService.js', { namedExports: { AUTOMATION_EVENTS: {}, emitSchoolEvent() {} } });
  mock.module('../services/transportFeeService.js', { namedExports: {
    getStudentTransportDue: async () => null, resolveAcademicYearCode: async () => null, transportCollectionActiveFilter: () => sql``,
  } });
  mock.module('../services/geminiTranslator.js', { namedExports: { translateFields: async value => value } });
  mock.module('../services/calendarService.js', { namedExports: { CalendarService: {} } });
  mock.module('../routes/feeRecoveryRoutes.js', { defaultExport: express.Router() });

  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.schoolId = schoolId;
    req.user = { roles: ['admin'] };
    next();
  });
  app.use('/fees', (await import('../routes/feesRoutes.js')).default);
  app.use((error, req, res, next) => res.status(500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await pg.close();
});

async function collect(path, body, expectedStatus) {
  const response = await fetch(`${origin}/fees/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payment_method: 'cash', ...body }),
  });
  const payload = await response.json();
  assert.equal(response.status, expectedStatus, JSON.stringify(payload));
  return payload;
}

async function ledgerCounts() {
  const [counts] = await sql`
    SELECT (SELECT count(*)::int FROM fee_transactions) AS payments,
           (SELECT count(*)::int FROM receipts) AS receipts,
           (SELECT count(*)::int FROM fine_payments) AS fines
  `;
  return counts;
}

test('single fee collection issues a receipt and rejects a retry without the reference table', async () => {
  const [schema] = await sql`SELECT to_regclass('public.fee_collection_references')::text AS reference_table`;
  assert.equal(schema.reference_table, null);
  const before = await ledgerCounts();
  const body = { student_fee_id: singleFeeId, amount: 100, transaction_ref: randomUUID() };
  const { data } = await collect('collect', body, 201);
  assert.match(data.transaction.receipt_no, /^RCT-/);
  assert.equal(Number(data.transaction.balance_due), 0);
  const duplicate = await collect('transactions', body, 409);
  assert.match(duplicate.error, /already exists/);
  assert.deepEqual(await ledgerCounts(), { payments: before.payments + 1, receipts: before.receipts + 1, fines: before.fines });
});

test('combined collection rolls back a rejected fine and can retry on one shared receipt', async () => {
  const before = await ledgerCounts();
  const body = {
    items: combinedFeeIds.map(student_fee_id => ({ student_fee_id, amount: 100 })),
    transaction_ref: randomUUID(),
  };
  const rejected = await collect('collect-multi', { ...body, fine_items: [{ fine_id: randomUUID(), amount: 5 }] }, 404);
  assert.equal(rejected.error, 'Fine not found');
  assert.deepEqual(await ledgerCounts(), before);

  const payment = { ...body, fine_items: [{ fine_id: fineId, amount: 5 }] };
  const { data } = await collect('collect-multi', payment, 201);
  assert.equal(Number(data.receipt.total_amount), 205);
  assert.equal(data.transaction.line_items.length, 3);
  assert.equal(data.fine_payments[0].payment.receipt_id, data.receipt.id);
  await collect('collect-multi', payment, 409);
  assert.deepEqual(await ledgerCounts(), { payments: before.payments + 2, receipts: before.receipts + 1, fines: before.fines + 1 });
});

test('the optional reference migration still preserves the school-scoped index', async t => {
  const migrationDb = new PGlite();
  t.after(() => migrationDb.close());
  await migrationDb.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE schools (id INTEGER PRIMARY KEY);
    CREATE TABLE fee_transactions (school_id INTEGER, transaction_ref TEXT);
    CREATE UNIQUE INDEX idx_fee_transactions_unique_ref ON fee_transactions(transaction_ref);
    CREATE UNIQUE INDEX idx_fee_txn_ref_unique ON fee_transactions(school_id, transaction_ref);
  `);
  await migrationDb.exec(await readFile(new URL('../migrations/20261206_fee_collection_references.sql', import.meta.url), 'utf8'));
  const { rows: [indexes] } = await migrationDb.query(`
    SELECT to_regclass('public.idx_fee_transactions_unique_ref')::text AS legacy,
           to_regclass('public.idx_fee_txn_ref_unique')::text AS school_scoped
  `);
  assert.equal(indexes.legacy, null);
  assert.equal(indexes.school_scoped, 'idx_fee_txn_ref_unique');
});
