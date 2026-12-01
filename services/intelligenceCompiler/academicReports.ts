import { z } from 'zod';
import type { Database, Target } from './repository.js';

const count = z.coerce.number().int().nonnegative();
const percentage = z.coerce.number().min(0).max(100);

export async function getPlansBehind(db: Database, schoolId: number, today: string, target: Target, limit: number) {
  const [row] = await db.query(`
    WITH scoped AS (
      SELECT p.id, c.name AS class_name, sec.name AS section_name, s.name AS subject,
        m.actual_progress, m.expected_progress, m.expected_progress - m.actual_progress AS gap_pp,
        m.projected_delay_days,
        to_char(m.last_calculated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS calculated_at
      FROM academic_plans p
      JOIN academic_years ay ON ay.id = p.academic_year_id AND ay.school_id = p.school_id
        AND ay.deleted_at IS NULL AND $2::date BETWEEN ay.start_date AND ay.end_date
      JOIN classes c ON c.id = p.class_id AND c.school_id = p.school_id AND c.deleted_at IS NULL
      JOIN sections sec ON sec.id = p.section_id AND sec.school_id = p.school_id AND sec.deleted_at IS NULL
      JOIN class_sections cs ON cs.class_id = p.class_id AND cs.section_id = p.section_id
        AND cs.academic_year_id = p.academic_year_id AND cs.school_id = p.school_id AND cs.deleted_at IS NULL
      JOIN subjects s ON s.id = p.subject_id AND s.school_id = p.school_id AND s.deleted_at IS NULL
      LEFT JOIN academic_plan_metrics m ON m.academic_plan_id = p.id AND m.school_id = p.school_id
      WHERE p.school_id = $1 AND p.deleted_at IS NULL AND p.status IN ('APPROVED', 'ACTIVE')
        AND ($3::uuid IS NULL OR p.class_id = $3) AND ($4::uuid IS NULL OR p.section_id = $4)
    ), page AS (
      SELECT * FROM scoped WHERE gap_pp > 0 ORDER BY gap_pp DESC, class_name, section_name, subject, id LIMIT $5
    )
    SELECT count(*) AS plan_count, count(gap_pp) AS tracked_count, count(*) FILTER (WHERE gap_pp > 0) AS behind_count,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY gap_pp DESC, class_name, section_name, subject, id)
        FROM page), '[]'::jsonb) AS plans
    FROM scoped
  `, [schoolId, today, target.class_id, target.section_id, limit]);
  const result = z.object({
    plan_count: count, tracked_count: count, behind_count: count,
    plans: z.array(z.object({ class_name: z.string(), section_name: z.string(), subject: z.string(),
      actual_progress: percentage, expected_progress: percentage, gap_pp: percentage,
      projected_delay_days: z.coerce.number().int(), calculated_at: z.iso.datetime() })).max(24),
  }).parse(row);
  return { ...result, scope_label: target.label, incomplete: result.plans.length < result.behind_count };
}
