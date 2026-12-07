import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { sqlFor } from './questionBank/fixture.js';

test('a rejected fine rolls back tuition, the shared receipt, and the reference claim', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE schools (id INTEGER PRIMARY KEY);
    INSERT INTO schools VALUES (42);
    CREATE TABLE student_fees (
      id UUID PRIMARY KEY, school_id INT, student_id UUID, amount_due NUMERIC,
      amount_paid NUMERIC, discount NUMERIC, updated_at TIMESTAMPTZ
    );
    CREATE TABLE receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), school_id INT, receipt_no TEXT,
      student_id UUID, total_amount NUMERIC, issued_at TIMESTAMPTZ, receipt_group UUID
    );
    CREATE TABLE fee_transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), student_fee_id UUID, amount NUMERIC,
      payment_method TEXT, transaction_ref TEXT, received_by UUID, remarks TEXT,
      school_id INT, receipt_group UUID
    );
    CREATE UNIQUE INDEX idx_fee_transactions_unique_ref ON fee_transactions(transaction_ref);
    CREATE UNIQUE INDEX idx_fee_txn_ref_unique ON fee_transactions(school_id, transaction_ref);
    CREATE TABLE fine_categories (id UUID PRIMARY KEY, name TEXT);
    CREATE TABLE fines (
      id UUID PRIMARY KEY, category_id UUID, school_id INT, status TEXT, outstanding_amount NUMERIC
    );
    CREATE FUNCTION issue_fixture_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO receipts (school_id, receipt_no, student_id, total_amount, issued_at, receipt_group)
        SELECT NEW.school_id, 'synthetic-receipt', student_id, NEW.amount, now(), NEW.receipt_group
        FROM student_fees WHERE id = NEW.student_fee_id;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER issue_fixture_receipt AFTER INSERT ON fee_transactions
      FOR EACH ROW EXECUTE FUNCTION issue_fixture_receipt();
    INSERT INTO student_fees VALUES
      ('00000000-0000-4000-8000-000000000001', 42, '00000000-0000-4000-8000-000000000002', 100, 0, 0, now());
  `);
  await pg.exec(await readFile(new URL('../migrations/20261206_fee_collection_references.sql', import.meta.url), 'utf8'));
  const { rows: [indexes] } = await pg.query(`
    SELECT to_regclass('public.idx_fee_transactions_unique_ref') AS legacy,
           to_regclass('public.idx_fee_txn_ref_unique') AS school_scoped
  `);
  assert.equal(indexes.legacy, null);
  assert.ok(indexes.school_scoped);
  mock.module('../db.js', { defaultExport: sqlFor(pg) });
  mock.module('../services/notificationService.js', { namedExports: { sendNotificationToUsers: async () => {} } });
  mock.module('../services/automationEventService.js', { namedExports: { AUTOMATION_EVENTS: {}, emitSchoolEvent() {} } });
  mock.module('../services/transportFeeService.js', {
    namedExports: { getStudentTransportDue: async () => [], resolveAcademicYearCode: async () => null },
  });
  const { executeCombinedTermFeePayment } = await import('../services/feePaymentService.js');
  await assert.rejects(executeCombinedTermFeePayment({
    items: [{ student_fee_id: '00000000-0000-4000-8000-000000000001', amount: 10 }],
    fineItems: [{ fine_id: '00000000-0000-4000-8000-000000000099', amount: 5 }],
    payment_method: 'cash', transaction_ref: 'synthetic-mixed-payment', schoolId: 42,
  }), error => error.status === 404);
  const { rows: [counts] } = await pg.query(`
    SELECT (SELECT count(*)::int FROM fee_transactions) AS payments,
      (SELECT count(*)::int FROM receipts) AS receipts,
      (SELECT count(*)::int FROM fee_collection_references) AS claims
  `);
  assert.deepEqual(counts, { payments: 0, receipts: 0, claims: 0 });
});
