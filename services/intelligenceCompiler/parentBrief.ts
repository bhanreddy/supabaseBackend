import { z } from 'zod';
import { day } from './contracts.js';
import type { DateRange, ParentPeriod } from './contracts.js';
import type { Database } from './repository.js';
import { schoolDayBounds } from './sqlFragments.js';

const count = z.coerce.number().int().nonnegative();

export async function getParentWindow(db: Database, schoolId: number, today: string, period: ParentPeriod) {
  const rows = await db.query(`
    WITH periods AS (
      SELECT ay.start_date, ay.end_date, 'Academic year' AS name
      FROM academic_years ay
      WHERE $3 = 'academic_year' AND ay.school_id = $1 AND ay.deleted_at IS NULL
        AND $2::date BETWEEN ay.start_date AND ay.end_date
      UNION ALL
      SELECT t.start_date, t.end_date, t.name
      FROM academic_terms t
      JOIN academic_years ay ON ay.id = t.academic_year_id AND ay.school_id = t.school_id AND ay.deleted_at IS NULL
        AND t.start_date >= ay.start_date AND t.end_date <= ay.end_date
      WHERE t.school_id = $1 AND t.deleted_at IS NULL AND t.status <> 'ARCHIVED'
        AND (($3 = 'this_term' AND $2::date BETWEEN t.start_date AND t.end_date)
          OR ($3 = 'last_term' AND t.end_date < $2::date))
    ), ranked AS (
      SELECT *, dense_rank() OVER (ORDER BY CASE WHEN $3 = 'last_term' THEN end_date END DESC) AS position
      FROM periods
    )
    SELECT start_date::text AS "from", least(end_date, $2::date)::text AS "to", name
    FROM ranked WHERE position = 1 ORDER BY start_date, end_date, name LIMIT 2
  `, [schoolId, today, period]);
  const windows = z.array(z.object({ from: day, to: day, name: z.string() })).max(2).parse(rows);
  return windows.length === 1 ? windows[0] : null;
}

export async function getParentResults(db: Database, schoolId: number, studentId: string, range: DateRange) {
  const [row] = await db.query(`
    WITH ${schoolDayBounds}, graded AS (
      SELECT m.id, e.name AS exam, sub.name AS subject, m.marks_obtained,
        p.max_marks, m.marks_obtained * 100 / p.max_marks AS percentage,
        (e.results_published_at AT TIME ZONE b.tz)::date AS published_on
      FROM student_enrollments se
      JOIN class_sections cs ON cs.id = se.class_section_id AND cs.school_id = se.school_id
        AND cs.academic_year_id = se.academic_year_id AND cs.deleted_at IS NULL
      JOIN marks m ON m.student_enrollment_id = se.id AND m.school_id = se.school_id
        AND m.is_absent = false AND m.marks_obtained IS NOT NULL
      JOIN exam_subjects p ON p.id = m.exam_subject_id AND p.school_id = m.school_id AND p.deleted_at IS NULL
        AND p.class_id = cs.class_id AND p.max_marks > 0
        AND (p.class_section_id = cs.id OR (p.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects override
          WHERE override.exam_id = p.exam_id AND override.school_id = p.school_id AND override.class_id = p.class_id
            AND override.subject_id = p.subject_id AND override.class_section_id = cs.id AND override.deleted_at IS NULL
        )))
      JOIN subjects sub ON sub.id = p.subject_id AND sub.school_id = p.school_id AND sub.deleted_at IS NULL
      JOIN exams e ON e.id = p.exam_id AND e.school_id = p.school_id AND e.academic_year_id = se.academic_year_id
        AND e.deleted_at IS NULL AND e.results_published AND e.status IS DISTINCT FROM 'cancelled'
      CROSS JOIN bounds b
      WHERE se.school_id = $1 AND se.student_id = $4 AND se.deleted_at IS NULL
        AND (p.exam_date IS NULL OR (p.exam_date >= se.start_date AND (se.end_date IS NULL OR se.end_date >= p.exam_date)))
        AND e.results_published_at >= b.starts AND e.results_published_at < b.ends
    ), page AS (
      SELECT * FROM graded ORDER BY published_on DESC, exam, subject, id LIMIT 12
    )
    SELECT count(*) AS exam_papers_graded, round(avg(percentage), 2) AS average_exam_percentage,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' - 'percentage' ORDER BY published_on DESC, exam, subject, id) FROM page), '[]'::jsonb) AS papers
    FROM graded
  `, [schoolId, range.from, range.to, studentId]);
  return z.object({
    exam_papers_graded: count, average_exam_percentage: z.coerce.number().min(0).max(100).nullable(),
    papers: z.array(z.object({ exam: z.string(), subject: z.string(), published_on: day,
      marks_obtained: z.coerce.number().nonnegative(), max_marks: z.coerce.number().positive() })).max(12),
  }).parse(row);
}

export async function getParentInterventions(db: Database, schoolId: number, studentId: string, range: DateRange) {
  const [row] = await db.query(`
    WITH scoped AS (
      SELECT id, action_type, status, start_date
      FROM student_interventions
      WHERE school_id = $1 AND student_id = $2 AND start_date BETWEEN $3 AND $4
    ), page AS (
      SELECT * FROM scoped ORDER BY start_date DESC, id LIMIT 12
    )
    SELECT count(*) AS record_count,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY start_date DESC, id) FROM page), '[]'::jsonb) AS interventions
    FROM scoped
  `, [schoolId, studentId, range.from, range.to]);
  return z.object({
    record_count: count, interventions: z.array(z.object({ action_type: z.string(), status: z.string(), start_date: day })).max(12),
  }).parse(row);
}
