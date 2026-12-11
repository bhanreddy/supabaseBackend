import type { Database } from './repository.js';

const monthlyMicroRupees = 8_000_000;

export async function reserveLanguageBudget(db: Database, actorId: string, requestId: string, cost: number) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`sic-language:${actorId}`]);
  const [result] = await db.query(`WITH period AS (SELECT date_trunc('month', timezone('Asia/Kolkata', now()))::date AS day),
    reservation AS (
      INSERT INTO sic_language_usage (owner_id, request_id, month_start, micro_rupees)
      SELECT $1, $2, period.day, $3 FROM period
      WHERE COALESCE((SELECT sum(micro_rupees) FROM sic_language_usage WHERE owner_id = $1 AND month_start = period.day), 0)
        + $3::integer <= $4
      ON CONFLICT (owner_id, request_id) DO NOTHING RETURNING 1
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM reservation) THEN 'reserved'
      WHEN EXISTS (SELECT 1 FROM sic_language_usage WHERE owner_id = $1 AND request_id = $2) THEN 'duplicate'
      ELSE 'exhausted' END AS status`, [actorId, requestId, cost, monthlyMicroRupees]) as { status: 'reserved' | 'duplicate' | 'exhausted' }[];
  return result!.status;
}
