import { z } from 'zod';
import { tuitionCollectionPredicate, transportCollectionPredicate } from '../../services/feeLedgerRules.js';
import type { Database } from './repository.js';
import type { CalendarPeriod, DateRange } from './contracts.js';
import { completedPeriods } from './periods.js';
import { schoolDayBounds } from './sqlFragments.js';

const money = z.string().regex(/^-?\d+\.\d{2}$/);
const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const result = z.object({
  total_collected: money,
  transaction_count: count,
  ledgers: z.array(z.object({
    ledger: z.enum(['tuition', 'transport', 'arrears']),
    total_collected: money,
    transaction_count: count,
  })).length(3),
});

const ledgerEntries = `ledger_entries AS (
      SELECT 'tuition' AS ledger, t.amount, t.paid_at, t.payment_method::text AS method
      FROM fee_transactions t CROSS JOIN bounds b
      WHERE t.school_id = $1 AND t.paid_at >= b.starts AND t.paid_at < b.ends
        AND ${tuitionCollectionPredicate}
      UNION ALL
      SELECT 'transport', tfp.amount, tfp.paid_at, tfp.payment_method::text
      FROM transport_fee_payments tfp CROSS JOIN bounds b
      WHERE tfp.school_id = $1 AND tfp.paid_at >= b.starts AND tfp.paid_at < b.ends
        AND ${transportCollectionPredicate}
      UNION ALL
      SELECT 'arrears', dp.amount, dp.paid_at, dp.payment_method::text
      FROM defaulter_payments dp CROSS JOIN bounds b
      WHERE dp.school_id = $1 AND dp.paid_at >= b.starts AND dp.paid_at < b.ends
    )`;

async function readFeePeriods(db: Database, schoolId: number, range: DateRange, boundary: string | null) {
  const rows = await db.query(`
    WITH ${schoolDayBounds}, periods AS (
      SELECT 0 AS slot UNION ALL SELECT 1 WHERE $4::date IS NOT NULL
    ), ledger_types(ledger) AS (
      VALUES ('tuition'), ('transport'), ('arrears')
    ), ${ledgerEntries}, ledger_totals AS (
      SELECT CASE WHEN e.paid_at >= ($4::date::timestamp AT TIME ZONE b.tz) THEN 1 ELSE 0 END AS slot,
             e.ledger, sum(e.amount) AS amount, count(*) AS records
      FROM ledger_entries e CROSS JOIN bounds b
      GROUP BY 1, e.ledger
    )
    SELECT COALESCE(sum(t.amount), 0)::numeric(30,2)::text AS total_collected,
           COALESCE(sum(t.records), 0)::text AS transaction_count,
           jsonb_agg(jsonb_build_object('ledger', lt.ledger,
             'total_collected', COALESCE(t.amount, 0)::numeric(30,2)::text,
             'transaction_count', COALESCE(t.records, 0)) ORDER BY lt.ledger) AS ledgers
    FROM periods p CROSS JOIN ledger_types lt
    LEFT JOIN ledger_totals t ON t.ledger = lt.ledger AND t.slot = p.slot
    GROUP BY p.slot ORDER BY p.slot
  `, [schoolId, range.from, range.to, boundary]);
  return z.array(result).length(boundary ? 2 : 1).parse(rows);
}

export async function getFeeCollection(db: Database, schoolId: number, range: DateRange) {
  const [total] = await readFeePeriods(db, schoolId, range, null);
  return total!;
}

export async function getFeeTrend(db: Database, schoolId: number, today: string, period: CalendarPeriod) {
  const { previous, current } = completedPeriods(today, period);
  const [older, newer] = await readFeePeriods(db, schoolId, { from: previous.from, to: current.to }, current.from);
  const changeInPaise = BigInt(newer!.total_collected.replace('.', '')) - BigInt(older!.total_collected.replace('.', ''));
  const absolute = (changeInPaise < 0n ? -changeInPaise : changeInPaise).toString().padStart(3, '0');
  const change = `${changeInPaise < 0n ? '-' : ''}${absolute.slice(0, -2)}.${absolute.slice(-2)}`;
  return { previous: { ...previous, ...older! }, current: { ...current, ...newer! }, change };
}


const paymentMethod = z.enum(['cash', 'card', 'upi', 'bank_transfer', 'cheque', 'online']);
const paymentSummary = z.object({
  method: paymentMethod, ledger: z.enum(['tuition', 'transport', 'arrears']).nullable(), transaction_count: count, total_collected: money,
});

export async function getFeePaymentMethods(db: Database, schoolId: number, range: DateRange, byLedger = false) {
  const rows = await db.query(`
    WITH ${schoolDayBounds}, ${ledgerEntries}
    SELECT method, CASE WHEN $4::boolean THEN ledger ELSE NULL END AS ledger, count(*) AS transaction_count, sum(amount)::numeric(30,2)::text AS total_collected
    FROM ledger_entries
    GROUP BY method, CASE WHEN $4::boolean THEN ledger ELSE NULL END ORDER BY sum(amount) DESC, method, ledger
  `, [schoolId, range.from, range.to, byLedger]);
  return z.array(paymentSummary).max(paymentMethod.options.length * 3).parse(rows)
    .map(({ ledger, ...row }) => ledger ? { ...row, ledger } : row);
}
