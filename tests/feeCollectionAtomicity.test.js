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
    ALTER TABLE receipts ADD COLUMN fee_type text DEFAULT 'tuition',
      ADD COLUMN defaulter_payment_id uuid, ADD COLUMN transport_payment_id uuid;
    CREATE TABLE transport_routes (id uuid PRIMARY KEY, school_id int, name text);
    CREATE TABLE transport_stops (id uuid PRIMARY KEY, name text, deleted_at timestamptz);
    CREATE TABLE student_transport (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id int,
      student_id uuid, academic_year_id uuid, route_id uuid, stop_id uuid, is_active boolean DEFAULT TRUE);
    CREATE TABLE transport_fee (id uuid PRIMARY KEY, school_id int, route_id uuid, stop_id uuid,
      academic_year text, fee_amount numeric, billing_cycle text, is_active boolean DEFAULT TRUE);
    CREATE TABLE transport_fee_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id int,
      refund_of uuid, transaction_ref text, student_id uuid, academic_year text, amount numeric);
    CREATE TABLE fee_adjustments (student_fee_id uuid, transport_fee_id uuid, student_id uuid,
      school_id int, adjustment_type text, amount numeric);
    CREATE TABLE school_settings (school_id int, key text, value text);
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
  for (const name of ['20260605_create_defaulter_dues.sql', '20260731_school_scoped_receipt_numbers.sql', '20261206_receipt_number_width.sql']) {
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
  mock.module('../services/geminiTranslator.js', { namedExports: { translateFields: async value => value } });
  mock.module('../services/calendarService.js', { namedExports: { CalendarService: {} } });
  mock.module('../routes/feeRecoveryRoutes.js', { defaultExport: express.Router() });
  mock.module('../routes/studentAttendanceCalendarRoutes.js', { defaultExport: express.Router() });
  mock.module('../routes/studentAttendanceLegacyRoutes.js', { defaultExport: express.Router() });

  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.schoolId = schoolId;
    req.user = { roles: ['admin'] };
    next();
  });
  app.use('/fees', (await import('../routes/feesRoutes.js')).default);
  app.use('/students', (req, res, next) => {
    if (req.get('X-Fixture-Parent')) {
      req.user = { roles: ['parent'] };
      req.activeContext = { role_codes: ['parent'], school_id: schoolId, student_id: req.get('X-Fixture-Parent') };
    }
    next();
  });
  app.use('/students', (await import('../routes/studentsRoutes.js')).default);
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

async function previousCollections(id) {
  const response = await fetch(`${origin}/fees/students/${id}/previous-collections`);
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return payload.data;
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
  const history = await previousCollections(studentId);
  assert.equal(Number(history.find(row => row.receipt_no === data.receipt.receipt_no).total_amount), 205);
  assert.ok(!history.some(row => Number(row.total_amount) === 100 && row.receipt_no === data.receipt.receipt_no));
  await collect('collect-multi', payment, 409);
  assert.deepEqual(await ledgerCounts(), { payments: before.payments + 2, receipts: before.receipts + 1, fines: before.fines + 1 });
});

test('previous collections use the latest active receipt per amount and the school calendar day', async () => {
  const [collector] = await sql`
    WITH person AS (
      INSERT INTO persons (school_id, first_name, display_name, gender_id)
      VALUES (42, 'Anita', 'Anita Rao', 1) RETURNING id
    )
    INSERT INTO users (school_id, person_id) SELECT 42, id FROM person RETURNING id
  `;
  const [student] = await sql`
    WITH person AS (
      INSERT INTO persons (school_id, first_name, gender_id) VALUES (42, 'Second', 1) RETURNING id
    )
    INSERT INTO students (school_id, person_id, admission_no, admission_date, status_id)
    SELECT 42, id, 'SECOND', '2026-04-01', 1 FROM person RETURNING id
  `;
  const [fee] = await sql`
    INSERT INTO student_fees (school_id, student_id, fee_structure_id, amount_due)
    SELECT 42, ${student.id}, fee_structure_id, 10000 FROM student_fees WHERE id = ${singleFeeId}
    RETURNING id
  `;
  await sql`INSERT INTO school_settings VALUES (42, 'school_timezone', 'Asia/Singapore')`;
  const [dates] = await sql`
    SELECT TO_CHAR(NOW() AT TIME ZONE 'Asia/Singapore', 'DD-MM-YY') AS today,
           TO_CHAR((NOW() AT TIME ZONE 'Asia/Singapore') - INTERVAL '1 day', 'DD-MM-YY') AS yesterday
  `;
  await sql`
    INSERT INTO fee_transactions (school_id, student_fee_id, amount, payment_method, transaction_ref, paid_at, received_by)
    SELECT 42, ${fee.id}, 500.25, 'cash', ref,
      (DATE_TRUNC('day', NOW() AT TIME ZONE 'Asia/Singapore') + delta) AT TIME ZONE 'Asia/Singapore', collector
    FROM (VALUES ('earlier', INTERVAL '-1 minute', NULL::uuid),
                 ('later', INTERVAL '5 minutes', ${collector.id}::uuid)) AS payments(ref, delta, collector)
  `;
  const [latest, ...other] = await previousCollections(student.id);
  assert.equal(other.length, 0);
  assert.equal(Number(latest.total_amount), 500.25);
  assert.equal(latest.collected_by, 'Anita Rao');
  assert.equal(latest.collection_date, dates.today);
  assert.equal(latest.collection_time, '00:05');
  assert.equal(latest.is_today, true);

  await sql`
    INSERT INTO fee_transactions (school_id, student_fee_id, amount, payment_method, transaction_ref, refund_of)
    SELECT school_id, student_fee_id, -amount, 'cash', 'VOID-later', id
    FROM fee_transactions WHERE transaction_ref = 'later'
  `;
  const history = await previousCollections(student.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].collected_by, null);
  assert.equal(history[0].collection_date, dates.yesterday);
  assert.equal(history[0].collection_time, '23:59');
  assert.equal(history[0].is_today, false);
  assert.notEqual(history[0].receipt_no, latest.receipt_no);
  assert.deepEqual(await previousCollections(randomUUID()), []);
});

test('collection warnings include arrears and transport but exclude other schools and voided transport', async () => {
  const payment = randomUUID();
  await sql`INSERT INTO schools (id, name, code) VALUES (43, 'Another school', 'OTHER')`;
  await sql`INSERT INTO transport_fee_payments (id, school_id, transaction_ref) VALUES (${payment}, 42, 'bus')`;
  await sql`
    INSERT INTO receipts (school_id, student_id, receipt_no, total_amount, transport_payment_id, defaulter_payment_id)
    VALUES (42, ${studentId}, 'bus', 501, ${payment}, null),
           (42, ${studentId}, 'arrears', 502, null, gen_random_uuid()),
           (43, ${studentId}, 'foreign', 503, null, gen_random_uuid())
  `;
  const receiptNos = async () => (await previousCollections(studentId)).map(row => row.receipt_no);
  const active = await receiptNos();
  assert.ok(active.includes('bus') && active.includes('arrears'));
  assert.ok(!active.includes('foreign'));
  await sql`INSERT INTO transport_fee_payments (school_id, refund_of, transaction_ref) VALUES (42, ${payment}, 'VOID-bus')`;
  assert.ok(!(await receiptNos()).includes('bus'));
});

test('student fee summaries include the ledger transport balance before filtering and pagination', async () => {
  const route = randomUUID();
  const stop = randomUUID();
  const fare = randomUUID();
  const [structure] = await sql`
    SELECT fs.* FROM fee_structures fs
    JOIN student_fees sf ON sf.fee_structure_id = fs.id WHERE sf.id = ${singleFeeId}
  `;
  const [priorYear] = await sql`
    INSERT INTO academic_years (school_id, code, start_date, end_date)
    VALUES (42, '2025-26', '2025-04-01', '2026-03-31') RETURNING id
  `;
  const [classSection] = await sql`
    WITH section AS (INSERT INTO sections (school_id, name) VALUES (42, 'A') RETURNING id)
    INSERT INTO class_sections (school_id, class_id, section_id, academic_year_id)
    SELECT 42, ${structure.class_id}, id, ${structure.academic_year_id} FROM section RETURNING id
  `;
  const [withTuition, busOnly, schoolOnly] = await sql`
    WITH people AS (
      INSERT INTO persons (school_id, first_name, display_name, gender_id)
      SELECT 42, name, name, 1 FROM (VALUES ('A - Tuition and bus'), ('B - Bus only'), ('C - School only')) AS entries(name)
      RETURNING id, display_name
    ), pupils AS (
      INSERT INTO students (school_id, person_id, admission_no, admission_date, status_id)
      SELECT 42, id, display_name, '2026-04-01', 1 FROM people RETURNING id, admission_no
    ), enrolled AS (
      INSERT INTO student_enrollments (school_id, student_id, academic_year_id, class_section_id, start_date)
      SELECT 42, id, ${structure.academic_year_id}, ${classSection.id}, '2026-04-01' FROM pupils
    )
    SELECT id FROM pupils ORDER BY admission_no
  `;
  await sql`
    INSERT INTO student_fees (school_id, student_id, fee_structure_id, amount_due, amount_paid, discount)
    VALUES (42, ${withTuition.id}, ${structure.id}, 24000, 12000, 4000),
           (42, ${schoolOnly.id}, ${structure.id}, 24000, 20000, 4000)
  `;
  await sql`INSERT INTO transport_routes VALUES (${route}, 42, 'Bus route')`;
  await sql`INSERT INTO transport_stops (id, name) VALUES (${stop}, 'Bus stop')`;
  await sql`
    INSERT INTO transport_fee (id, school_id, route_id, stop_id, academic_year, fee_amount)
    VALUES (${fare}, 42, ${route}, ${stop}, '2026-27', 2000),
           (gen_random_uuid(), 42, ${route}, ${stop}, '2025-26', 3000)
  `;
  await sql`
    INSERT INTO student_transport (school_id, student_id, academic_year_id, route_id, stop_id)
    VALUES (42, ${withTuition.id}, ${structure.academic_year_id}, ${route}, ${stop}),
           (42, ${busOnly.id}, ${structure.academic_year_id}, ${route}, ${stop}),
           (42, ${schoolOnly.id}, ${priorYear.id}, ${route}, ${stop})
  `;

  async function get(path) {
    const response = await fetch(`${origin}/fees/${path}`);
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload.data;
  }

  const list = await get('summaries');
  const ledger = await get(`students/${withTuition.id}`);
  assert.equal(Number(list.data[0].due_amount), 10000);
  assert.equal(Number(list.data[0].due_amount), ledger.summary.total_balance);
  assert.equal(Number(list.data[0].total_amount), 26000);
  assert.equal(Number(list.data[0].paid_amount), 12000);
  assert.deepEqual(list.meta.counts, { All: 3, Paid: 1, Partial: 1, Pending: 1 });
  assert.equal(list.data[2].student_id, schoolOnly.id);
  assert.equal(Number(list.data[2].due_amount), 0);
  const pending = await get('summaries?status=Pending&limit=1');
  assert.equal(pending.data[0].student_id, busOnly.id);
  assert.equal(Number(pending.data[0].due_amount), 2000);
  const prior = await get(`summaries?academic_year_id=${priorYear.id}&status=Pending`);
  assert.equal(Number(prior.data.find(row => row.student_id === schoolOnly.id).due_amount), 3000);

  await sql`UPDATE student_fees SET amount_paid = 20000 WHERE student_id = ${withTuition.id}`;
  const partial = await get('summaries?status=Partial');
  assert.equal(partial.meta.total, 1);
  assert.equal(partial.data[0].student_id, withTuition.id);
  assert.equal(Number(partial.data[0].due_amount), 2000);

  await sql`
    INSERT INTO fee_adjustments (transport_fee_id, student_id, school_id, adjustment_type, amount)
    VALUES (${fare}, ${busOnly.id}, 42, 'add', 100), (${fare}, ${busOnly.id}, 42, 'waive', 600)
  `;
  const [payment] = await sql`
    INSERT INTO transport_fee_payments (school_id, student_id, academic_year, amount)
    VALUES (42, ${busOnly.id}, '2026-27', 1500) RETURNING id
  `;
  const paid = await get('summaries?status=Paid&limit=1');
  assert.equal(paid.meta.total, 2);
  assert.equal(paid.data[0].student_id, busOnly.id);
  assert.equal(Number(paid.data[0].total_amount), 1500);
  assert.equal(Number(paid.data[0].paid_amount), 1500);
  assert.equal(Number(paid.data[0].due_amount), 0);
  const { transport_due: busLedger } = await get(`students/${busOnly.id}`);
  assert.equal(busLedger.base_fee_amount, 2000);
  assert.equal(busLedger.added_amount, 100);
  assert.equal(busLedger.waived_amount, 600);
  assert.equal(busLedger.balance_due, 0);

  await sql`
    INSERT INTO transport_fee_payments (school_id, student_id, academic_year, amount, refund_of)
    SELECT school_id, student_id, academic_year, -amount, id FROM transport_fee_payments WHERE id = ${payment.id}
  `;
  const reversed = await get('summaries?status=Pending&limit=1');
  assert.equal(reversed.meta.total, 1);
  assert.equal(reversed.data[0].student_id, busOnly.id);
  assert.equal(Number(reversed.data[0].due_amount), 1500);
});

test('the family ledger includes prior-year balances once and keeps cleared arrears payments visible', async () => {
  const [student] = await sql`
    WITH person AS (
      INSERT INTO persons (school_id, first_name, display_name, gender_id)
      VALUES (42, 'Family', 'Family test', 1) RETURNING id
    )
    INSERT INTO students (school_id, person_id, admission_no, admission_date, status_id)
    SELECT 42, id, 'FAMILY', '2024-04-01', 1 FROM person RETURNING id
  `;
  const [currentFee] = await sql`SELECT fee_structure_id FROM student_fees WHERE id = ${singleFeeId}`;
  const [olderFee] = await sql`
    WITH year AS (
      INSERT INTO academic_years (school_id, code, start_date, end_date)
      VALUES (42, '2024-25', '2024-04-01', '2025-03-31') RETURNING id
    )
    INSERT INTO fee_structures (school_id, academic_year_id, class_id, fee_type_id, amount)
    SELECT 42, year.id, fs.class_id, fs.fee_type_id, 10000
    FROM year, fee_structures fs WHERE fs.id = ${currentFee.fee_structure_id} RETURNING id
  `;
  await sql`
    INSERT INTO student_fees (school_id, student_id, fee_structure_id, amount_due, amount_paid, discount)
    VALUES (42, ${student.id}, ${currentFee.fee_structure_id}, 24000, 5000, 7000),
           (42, ${student.id}, ${olderFee.id}, 10000, 0, 0)
  `;
  const [arrears] = await sql`
    INSERT INTO defaulter_dues (school_id, student_id, due_academic_year, original_amount, paid_amount, source)
    VALUES (42, ${student.id}, '2024-2025', 10000, 5000, 'carried_forward') RETURNING id
  `;
  await sql`
    INSERT INTO defaulter_payments (school_id, defaulter_due_id, amount, payment_method, transaction_ref, paid_at)
    VALUES (42, ${arrears.id}, 2000, 'cash', 'family-arrears-1', '2026-12-29T09:00Z'),
           (42, ${arrears.id}, 3000, 'upi', 'family-arrears-2', '2027-01-01T09:00Z')
  `;

  const headers = { 'X-Fixture-Parent': student.id };
  const load = async () => {
    const response = await fetch(`${origin}/students/me/fees?page=1&limit=1`, { headers });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload.data;
  };
  const first = await load();
  assert.equal(first.student_id, student.id);
  assert.equal(first.summary.balance, 17000);
  assert.equal(first.meta.total, 1);
  assert.equal(first.arrears[0].original_amount, 10000);
  assert.equal(first.arrears[0].paid_amount, 5000);
  assert.equal(first.arrears[0].balance, 5000);
  assert.deepEqual(first.arrears[0].payments.map(payment => [payment.amount, payment.payment_method, payment.paid_at.slice(0, 10)]), [
    [3000, 'upi', '2027-01-01'], [2000, 'cash', '2026-12-29'],
  ]);

  const accountLedger = await fetch(`${origin}/fees/students/${student.id}`).then(response => response.json());
  assert.equal(accountLedger.data.arrears[0].balance, 5000);
  assert.equal(accountLedger.data.arrears[0].payments, undefined);
  const unlinked = await fetch(`${origin}/students/${studentId}/fees`, { headers });
  assert.equal(unlinked.status, 403);

  await sql`
    INSERT INTO defaulter_payments (school_id, defaulter_due_id, amount, payment_method, transaction_ref, paid_at)
    VALUES (42, ${arrears.id}, 5000, 'upi', 'family-arrears-final', '2027-01-02T09:00Z')
  `;
  await sql`UPDATE defaulter_dues SET paid_amount = 10000 WHERE id = ${arrears.id}`;
  const cleared = await load();
  assert.equal(cleared.summary.balance, 12000);
  assert.equal(cleared.arrears[0].balance, 0);
  assert.equal(cleared.arrears[0].payments.length, 3);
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
