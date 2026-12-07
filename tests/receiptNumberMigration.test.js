import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('receipt migration preserves old numbers and makes five-digit numbers unique per school', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE receipts (school_id INTEGER, receipt_no TEXT, UNIQUE (school_id, receipt_no));
    CREATE TABLE receipt_number_counters (school_id INTEGER PRIMARY KEY, last_number BIGINT, updated_at TIMESTAMPTZ);
    INSERT INTO receipt_number_counters VALUES (1, 9998, NOW()), (2, 9, NOW());
    INSERT INTO receipts VALUES (1, 'RCT-20260731-9998');
  `);
  await db.exec(await readFile(new URL('../migrations/20261206_receipt_number_width.sql', import.meta.url), 'utf8'));
  for (const suffix of ['9999', '10000', '10001']) {
    const { rows: [row] } = await db.query('SELECT get_next_receipt_no(1) AS number');
    assert.equal(row.number.split('-').pop(), suffix);
    await db.query('INSERT INTO receipts VALUES (1, $1)', [row.number]);
  }
  const { rows: [other] } = await db.query('SELECT get_next_receipt_no(2) AS number');
  assert.match(other.number, /-0010$/);
  const { rows: [privilege] } = await db.query(`
    SELECT has_function_privilege('anon', 'get_next_receipt_no(integer)', 'EXECUTE') AS anonymous,
           has_function_privilege('service_role', 'get_next_receipt_no(integer)', 'EXECUTE') AS backend
  `);
  assert.deepEqual(privilege, { anonymous: false, backend: true });
  assert.equal((await db.query("SELECT count(*)::INT AS total FROM receipts WHERE receipt_no = 'RCT-20260731-9998'")).rows[0].total, 1);
});
