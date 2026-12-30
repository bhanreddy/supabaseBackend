import { z } from 'zod';
import { identifier } from './contracts.js';
import type { Database, Target } from './repository.js';
import { schoolDayBounds } from './sqlFragments.js';

const examSchema = z.object({ id: identifier, name: z.string(), section_id: identifier, year_id: identifier });
const subjectSchema = z.object({
  subject: z.string(), graded: z.coerce.number().int().nonnegative(),
  average_marks: z.coerce.number().nonnegative().nullable(),
  maximum_marks: z.coerce.number().positive(),
  average_percentage: z.coerce.number().min(0).max(100).nullable(),
});

export async function getExamPerformance(db: Database, schoolId: number, date: string, target: Target, limit: number) {
  const matches = z.array(examSchema).max(2).parse(await db.query(`
    WITH ${schoolDayBounds}
    SELECT e.id, e.name, cs.id AS section_id, cs.academic_year_id AS year_id
    FROM exams e
    CROSS JOIN bounds b
    JOIN class_sections cs ON cs.school_id = e.school_id AND cs.academic_year_id = e.academic_year_id
      AND cs.class_id = $4 AND cs.section_id = $5 AND cs.deleted_at IS NULL
    WHERE e.school_id = $1 AND e.deleted_at IS NULL AND e.results_published
      AND e.results_published_at >= b.starts AND e.results_published_at < b.ends
      AND EXISTS (SELECT 1 FROM exam_subjects paper WHERE paper.exam_id = e.id AND paper.school_id = e.school_id
        AND paper.deleted_at IS NULL AND paper.class_id = cs.class_id
        AND (paper.class_section_id IS NULL OR paper.class_section_id = cs.id))
    ORDER BY e.id, cs.id LIMIT 2
  `, [schoolId, date, date, target.class_id, target.section_id]));

  if (!matches[0]) return { code: 'exam_not_found' } as const;
  if (matches.length > 1) return { code: 'ambiguous' } as const;
  const exam = matches[0];
  const rows = await db.query(`
    SELECT sub.name AS subject, count(mark.id) AS graded,
      round(avg(mark.marks_obtained), 2) AS average_marks, paper.max_marks AS maximum_marks,
      round(round(avg(mark.marks_obtained), 2) * 100 / NULLIF(paper.max_marks, 0), 2) AS average_percentage
    FROM exam_subjects paper
    JOIN subjects sub ON sub.id = paper.subject_id AND sub.school_id = paper.school_id AND sub.deleted_at IS NULL
    LEFT JOIN marks mark ON mark.exam_subject_id = paper.id AND mark.school_id = paper.school_id
      AND mark.is_absent = false AND mark.marks_obtained IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM student_enrollments se
        JOIN students s ON s.id = se.student_id AND s.school_id = se.school_id AND s.deleted_at IS NULL
        WHERE se.id = mark.student_enrollment_id AND se.school_id = mark.school_id AND se.deleted_at IS NULL
          AND se.class_section_id = $4 AND se.academic_year_id = $5
      )
    WHERE paper.school_id = $1 AND paper.exam_id = $2 AND paper.class_id = $3 AND paper.deleted_at IS NULL
      AND (paper.class_section_id = $4 OR (paper.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects specific
        WHERE specific.exam_id = paper.exam_id AND specific.school_id = paper.school_id
          AND specific.subject_id = paper.subject_id AND specific.class_section_id = $4 AND specific.deleted_at IS NULL
      )))
    GROUP BY paper.id, sub.name, paper.max_marks
    ORDER BY sub.name, paper.id LIMIT $6
  `, [schoolId, exam.id, target.class_id, exam.section_id, exam.year_id, limit + 1]);
  const subjects = z.array(subjectSchema).max(limit + 1).parse(rows);
  return { exam: exam.name, subjects: subjects.slice(0, limit), incomplete: subjects.length > limit };
}

const cohort = z.object({
  label: z.string(), exam: z.string(), subject: z.string(), subject_id: identifier, publication_date: z.iso.date(),
  paper_date: z.iso.date().nullable(), maximum_marks: z.coerce.number().positive(),
  expected: z.coerce.number().int().nonnegative().nullable(),
  graded: z.coerce.number().int().nonnegative(), absent: z.coerce.number().int().nonnegative(),
  missing: z.coerce.number().int().nonnegative().nullable(),
  average_marks: z.coerce.number().nonnegative().nullable(),
  average_percentage: z.coerce.number().min(0).max(100).nullable(),
  pass_percentage: z.coerce.number().min(0).max(100).nullable(),
  ambiguous: z.boolean(),
});

export async function compareExamSections(
  db: Database, schoolId: number, window: { from: string; to: string }, targets: Target[], subject: string | { subject_id: string },
) {
  const names = subject === 'mathematics' ? ['mathematics', 'maths', 'math', 'గణితం', 'गणित'] : typeof subject === 'string' ? [subject] : [];
  const requested = targets.map((target, slot) => ({ ...target, slot }));
  const rows = z.array(cohort).max(2).parse(await db.query(`
    WITH ${schoolDayBounds}, requested AS (
      SELECT * FROM jsonb_to_recordset($4::text::jsonb) AS t(slot integer, class_id uuid, section_id uuid, label text)
    ), effective AS (
      SELECT request.slot, request.label, e.id AS exam_id, e.name AS exam, e.results_published_at,
        (e.results_published_at AT TIME ZONE b.tz)::date AS publication_date,
        ay.id AS year_id, cs.id AS class_section_id, p.id AS paper_id, p.subject_id, sub.name AS subject,
        CASE WHEN p.exam_date BETWEEN ay.start_date AND least(ay.end_date, $3::date) THEN p.exam_date END AS paper_date,
        p.max_marks, p.passing_marks
      FROM exams e CROSS JOIN bounds b
      JOIN academic_years ay ON ay.id = e.academic_year_id AND ay.school_id = e.school_id AND ay.deleted_at IS NULL
      JOIN class_sections cs ON cs.academic_year_id = ay.id AND cs.school_id = ay.school_id AND cs.deleted_at IS NULL
      JOIN requested request ON request.class_id = cs.class_id AND request.section_id = cs.section_id
      JOIN exam_subjects p ON p.exam_id = e.id AND p.school_id = e.school_id AND p.class_id = cs.class_id
        AND p.deleted_at IS NULL AND p.max_marks > 0
        AND (p.class_section_id = cs.id OR (p.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects override
          WHERE override.exam_id = e.id AND override.school_id = e.school_id AND override.class_id = cs.class_id
            AND override.subject_id = p.subject_id AND override.class_section_id = cs.id AND override.deleted_at IS NULL
        )))
      JOIN subjects sub ON sub.id = p.subject_id AND sub.school_id = p.school_id AND sub.deleted_at IS NULL
        AND (sub.id = $6::uuid OR lower(btrim(sub.name)) = ANY($5::text[]))
      WHERE e.school_id = $1 AND e.deleted_at IS NULL AND e.results_published
        AND e.status IS DISTINCT FROM 'cancelled'
        AND e.results_published_at >= b.starts AND e.results_published_at < b.ends
    ), eligible AS (
      SELECT exam_id, subject_id, results_published_at, count(*) AS paper_count
      FROM effective
      GROUP BY exam_id, subject_id, results_published_at HAVING count(DISTINCT slot) = 2
    ), latest AS (
      SELECT *, count(*) OVER (PARTITION BY results_published_at) > 1 OR paper_count <> 2 AS ambiguous
      FROM eligible ORDER BY results_published_at DESC, exam_id, subject_id LIMIT 1
    )
    SELECT p.label, p.exam, p.subject, p.subject_id, p.publication_date::text, p.paper_date::text,
      p.max_marks AS maximum_marks, l.ambiguous, totals.*
    FROM latest l
    JOIN effective p ON p.exam_id = l.exam_id AND p.subject_id = l.subject_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN p.paper_date IS NOT NULL THEN count(*) END AS expected,
        count(*) FILTER (WHERE m.is_absent = false AND m.marks_obtained IS NOT NULL) AS graded,
        count(*) FILTER (WHERE m.is_absent) AS absent,
        CASE WHEN p.paper_date IS NOT NULL THEN count(*) FILTER (WHERE m.id IS NULL OR (NOT m.is_absent AND m.marks_obtained IS NULL)) END AS missing,
        round(avg(m.marks_obtained) FILTER (WHERE m.is_absent = false), 2) AS average_marks,
        round(avg(m.marks_obtained * 100 / p.max_marks) FILTER (WHERE m.is_absent = false), 2) AS average_percentage,
        CASE WHEN p.passing_marks BETWEEN 0 AND p.max_marks THEN
          round(100.0 * count(*) FILTER (WHERE m.is_absent = false AND m.marks_obtained >= p.passing_marks)
            / NULLIF(count(*) FILTER (WHERE m.is_absent = false AND m.marks_obtained IS NOT NULL), 0), 2)
        END AS pass_percentage
      FROM student_enrollments se
      JOIN students s ON s.id = se.student_id AND s.school_id = se.school_id AND s.deleted_at IS NULL
      LEFT JOIN marks m ON m.student_enrollment_id = se.id AND m.school_id = se.school_id AND m.exam_subject_id = p.paper_id
      WHERE se.school_id = $1 AND se.academic_year_id = p.year_id AND se.class_section_id = p.class_section_id
        AND se.deleted_at IS NULL AND (p.paper_date IS NULL OR (se.start_date <= p.paper_date
          AND (se.end_date IS NULL OR se.end_date >= p.paper_date)
          AND (s.admission_date IS NULL OR s.admission_date <= p.paper_date)))
    ) totals
    ORDER BY p.slot LIMIT 2
  `, [schoolId, window.from, window.to, JSON.stringify(requested), names, typeof subject === 'string' ? null : subject.subject_id]));
  const first = rows[0];
  if (!first) return { code: 'exam_not_found' } as const;
  if (first.ambiguous) return { code: 'ambiguous' } as const;
  return {
    subject_id: first.subject_id, exam: first.exam, subject: first.subject, publication_date: first.publication_date,
    cohorts: rows.map(({ exam: _exam, subject: _subject, subject_id: _subjectId, publication_date: _date, ambiguous: _ambiguous, ...row }) => row),
  };
}
