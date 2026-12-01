import { z } from 'zod';
import { day } from './contracts.js';
import type { DateRange } from './contracts.js';
import type { Database } from './repository.js';

const count = z.coerce.number().int().nonnegative();
const paper = z.object({
  exam: z.string(), subject: z.string(), class_name: z.string(), section_name: z.string().nullable(),
  date: day, starts_at: z.string().nullable(),
});

export async function getScheduledExams(db: Database, schoolId: number, range: DateRange, limit: number) {
  const [row] = await db.query(`
    WITH scheduled AS (
      SELECT es.id, e.name AS exam, s.name AS subject, c.name AS class_name,
        sec.name AS section_name, es.exam_date AS date, es.start_time::text AS starts_at
      FROM exam_subjects es
      JOIN exams e ON e.id = es.exam_id AND e.school_id = es.school_id AND e.deleted_at IS NULL
        AND e.timetable_published AND e.timetable_version = e.timetable_published_version
        AND e.status IS DISTINCT FROM 'cancelled'
      JOIN academic_years ay ON ay.id = e.academic_year_id AND ay.school_id = e.school_id
        AND ay.deleted_at IS NULL AND es.exam_date BETWEEN ay.start_date AND ay.end_date
      JOIN classes c ON c.id = es.class_id AND c.school_id = es.school_id AND c.deleted_at IS NULL
      JOIN subjects s ON s.id = es.subject_id AND s.school_id = es.school_id AND s.deleted_at IS NULL
      LEFT JOIN class_sections cs ON cs.id = es.class_section_id AND cs.school_id = es.school_id
        AND cs.class_id = es.class_id AND cs.academic_year_id = e.academic_year_id AND cs.deleted_at IS NULL
      LEFT JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
      WHERE es.school_id = $1 AND es.deleted_at IS NULL AND es.exam_date BETWEEN $2 AND $3
        AND (es.class_section_id IS NULL OR sec.id IS NOT NULL)
    ), page AS (
      SELECT * FROM scheduled ORDER BY date, starts_at, class_name, section_name, subject, id LIMIT $4
    )
    SELECT count(*) AS paper_count, COALESCE((
      SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY date, starts_at, class_name, section_name, subject, id)
      FROM page), '[]'::jsonb) AS papers
    FROM scheduled
  `, [schoolId, range.from, range.to, limit]);
  const result = z.object({ paper_count: count, papers: z.array(paper).max(24) }).parse(row);
  return { ...result, incomplete: result.paper_count > result.papers.length };
}

const route = z.object({
  route_name: z.string(), status: z.enum(['scheduled', 'cancelled', 'unrecorded', 'unknown']),
  last_updated_at: z.iso.datetime().nullable(),
});

export async function getMorningTripExceptions(db: Database, schoolId: number, date: string, limit: number) {
  const [row] = await db.query(`
    WITH roster AS (
      SELECT r.id, r.name AS route_name, trip.id AS trip_id, trip.updated_at,
        CASE WHEN trip.started THEN 'started'
             WHEN trip.id IS NULL THEN 'unrecorded'
             WHEN trip.status IN ('scheduled', 'cancelled') THEN trip.status
             ELSE 'unknown' END AS status
      FROM transport_routes r
      LEFT JOIN LATERAL (
        SELECT t.id, t.status, t.updated_at,
          bool_or(t.started_at IS NOT NULL AND t.status <> 'scheduled') OVER () AS started
        FROM trips t
        JOIN buses b ON b.id = t.bus_id AND b.school_id = t.school_id
        WHERE t.school_id = r.school_id AND t.route_id = r.id
          AND t.trip_date = $2 AND t.trip_direction = 'morning'
        ORDER BY t.created_at DESC, t.id LIMIT 1
      ) trip ON true
      WHERE r.school_id = $1 AND r.is_active AND r.deleted_at IS NULL
        AND r.direction IN ('morning', 'both')
    ), page AS (
      SELECT * FROM roster WHERE status <> 'started' ORDER BY status, route_name, id LIMIT $3
    )
    SELECT count(*) AS route_count, count(trip_id) AS recorded_route_count,
      count(*) FILTER (WHERE status <> 'started') AS exception_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('route_name', route_name, 'status', status,
        'last_updated_at', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY status, route_name, id) FROM page), '[]'::jsonb) AS routes
    FROM roster
  `, [schoolId, date, limit]);
  const result = z.object({
    route_count: count, recorded_route_count: count, exception_count: count, routes: z.array(route).max(20),
  }).parse(row);
  return { ...result, incomplete: result.exception_count > result.routes.length };
}

const money = z.string().regex(/^\d+\.\d{2}$/);

export async function getApprovedExpenses(db: Database, schoolId: number, range: DateRange, limit: number) {
  const [row] = await db.query(`
    WITH by_category AS (
      SELECT category, count(*) AS record_count, sum(amount) AS amount,
        count(*) FILTER (WHERE status = 'approved') AS approved_count,
        count(*) FILTER (WHERE status = 'paid') AS paid_count
      FROM expenses
      WHERE school_id = $1 AND expense_date BETWEEN $2 AND $3 AND status IN ('approved', 'paid')
      GROUP BY category
    ), page AS (
      SELECT * FROM by_category ORDER BY amount DESC, category LIMIT $4
    )
    SELECT count(*) AS category_count, coalesce(sum(record_count), 0) AS record_count,
      coalesce(sum(amount), 0)::numeric(30,2)::text AS total,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('category', category, 'amount', amount::numeric(30,2)::text,
        'approved_count', approved_count, 'paid_count', paid_count) ORDER BY amount DESC, category) FROM page), '[]'::jsonb) AS categories
    FROM by_category
  `, [schoolId, range.from, range.to, limit]);
  const result = z.object({
    category_count: count, record_count: count, total: money,
    categories: z.array(z.object({ category: z.string(), amount: money, approved_count: count, paid_count: count })).max(20),
  }).parse(row);
  return { ...result, incomplete: result.categories.length < result.category_count };
}
