import { z } from 'zod';
import { day } from './contracts.js';
import type { Database } from './repository.js';

const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const resultSchema = z.object({
  loan_count: count, borrower_count: count, oldest_due_date: day.nullable(),
  loans: z.array(z.object({ title: z.string(), accession_no: z.string(), borrower: z.string(),
    due_date: day, overdue_days: count })).max(20),
});

// Same overdue predicate as libraryRoutes /loans: unreturned and due_date < school-local today.
// No fine estimate: this read reports circulation exceptions, not collectible balances.
export async function getOverdueLibraryLoans(db: Database, schoolId: number, today: string, limit: number) {
  const [row] = await db.query(`
    WITH overdue AS (
      SELECT l.id, l.borrower_person_id, b.title, cp.accession_no, l.due_date,
        COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS borrower,
        $2::date - l.due_date AS overdue_days
      FROM library_loans l
      JOIN library_copies cp ON cp.id = l.copy_id AND cp.school_id = l.school_id
      JOIN library_books b ON b.id = cp.book_id AND b.school_id = cp.school_id AND b.deleted_at IS NULL
      JOIN persons p ON p.id = l.borrower_person_id AND p.school_id = l.school_id AND p.deleted_at IS NULL
      WHERE l.school_id = $1 AND l.returned_at IS NULL AND l.due_date < $2::date
    ), page AS (
      SELECT * FROM overdue ORDER BY due_date, accession_no, id LIMIT $3
    )
    SELECT count(*) AS loan_count, count(DISTINCT borrower_person_id) AS borrower_count,
      min(due_date)::text AS oldest_due_date,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('title', title, 'accession_no', accession_no,
        'borrower', borrower, 'due_date', due_date::text, 'overdue_days', overdue_days)
        ORDER BY due_date, accession_no, id) FROM page), '[]'::jsonb) AS loans
    FROM overdue
  `, [schoolId, today, limit]);
  const result = resultSchema.parse(row);
  return { ...result, incomplete: result.loan_count > result.loans.length };
}
