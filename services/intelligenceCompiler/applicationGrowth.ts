import type { DateRange } from './contracts.js';
import { completedPeriods, priorYearWindow } from './periods.js';
import { z } from 'zod';
import type { Database } from './repository.js';
import { schoolDayBounds } from './sqlFragments.js';

export async function getApplicationGrowth(db: Database, schoolId: number, today: string, period: 'month' | 'quarter') {
  const { current, previous } = completedPeriods(today, period);
  const [row] = await db.query(`
    WITH ${schoolDayBounds},
      split AS (SELECT $4::date::timestamp AT TIME ZONE tz AS at FROM bounds)
    SELECT count(*) FILTER (WHERE a.submitted_at >= s.at) AS current,
      count(*) FILTER (WHERE a.submitted_at < s.at) AS previous
    FROM admission_applications a
    CROSS JOIN bounds b CROSS JOIN split s
    WHERE a.school_id = $1 AND a.deleted_at IS NULL AND a.submitted_at >= b.starts AND a.submitted_at < b.ends
  `, [schoolId, previous.from, current.to, current.from]);
  const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
  const counts = z.object({ current: count, previous: count }).parse(row);
  return {
    current: { ...current, count: counts.current },
    previous: { ...previous, count: counts.previous },
    change: counts.current - counts.previous,
    growth_percentage: counts.previous === 0 ? null : Number(((counts.current - counts.previous) * 100 / counts.previous).toFixed(2)),
  };
}

/** The conversion transaction links the application to the new student and timestamps it.
 * Count distinct linked students per window. Current stage alone cannot date a conversion. */
export async function compareConvertedEnrollments(db: Database, schoolId: number, current: DateRange) {
  const previous = priorYearWindow(current);
  const totals = await db.query(`
    WITH ${schoolDayBounds}, windows AS (
      SELECT 1 AS slot, starts, ends FROM bounds
      UNION ALL SELECT 0, $4::date::timestamp AT TIME ZONE tz, ($5::date + 1)::timestamp AT TIME ZONE tz FROM bounds
    )
    SELECT w.slot, count(DISTINCT s.id)::int AS count
    FROM windows w LEFT JOIN admission_applications a ON a.school_id = $1 AND a.deleted_at IS NULL
      AND a.status = 'CONVERTED_TO_STUDENT' AND a.converted_at >= w.starts AND a.converted_at < w.ends
    LEFT JOIN students s ON s.id = a.converted_student_id AND s.school_id = a.school_id AND s.deleted_at IS NULL
    GROUP BY w.slot ORDER BY w.slot
  `, [schoolId, current.from, current.to, previous.from, previous.to]);
  const count = z.number().int().nonnegative();
  const [older, newer] = z.tuple([z.object({ slot: z.literal(0), count }), z.object({ slot: z.literal(1), count })]).parse(totals);
  return { current: { ...current, count: newer.count }, previous: { ...previous, count: older.count }, change: newer.count - older.count };
}
