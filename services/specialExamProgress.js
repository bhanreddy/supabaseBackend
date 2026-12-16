import { summarizeStudentMarks } from './marksTotalsService.js';

// Find the previous Special Exam separately for each selected section. Choose
// the exam before joining marks so missing entries never skip back another exam.
export async function previousSpecialExamTotals(db, schoolId, exam, sectionIds) {
  const rows = await db`
    WITH effective_papers AS (
      SELECT DISTINCT ON (cs.id, e.id, p.subject_id)
        cs.id AS class_section_id, e.id AS exam_id, e.created_at, e.start_date, e.end_date,
        p.id AS exam_subject_id, p.exam_date, p.max_marks, p.assessment_schema, s.name AS subject_name
      FROM class_sections cs
      JOIN exams e ON e.school_id = cs.school_id AND e.academic_year_id = cs.academic_year_id
        AND e.exam_type = 'special' AND e.status <> 'cancelled' AND e.deleted_at IS NULL
      JOIN exam_subjects p ON p.exam_id = e.id AND p.school_id = cs.school_id
        AND p.class_id = cs.class_id AND (p.class_section_id IS NULL OR p.class_section_id = cs.id)
        AND p.deleted_at IS NULL
      JOIN subjects s ON s.id = p.subject_id AND s.school_id = cs.school_id AND s.deleted_at IS NULL
      WHERE cs.school_id = ${schoolId} AND cs.academic_year_id = ${exam.academic_year_id}
        AND cs.id = ANY(${sectionIds}::uuid[]) AND cs.deleted_at IS NULL
      ORDER BY cs.id, e.id, p.subject_id, p.class_section_id NULLS LAST, p.id
    ), exam_sequence AS (
      SELECT class_section_id, exam_id, lag(exam_id) OVER (
        PARTITION BY class_section_id
        ORDER BY COALESCE(start_date, MIN(exam_date), end_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date),
          created_at, exam_id
      ) AS previous_id
      FROM effective_papers
      GROUP BY class_section_id, exam_id, start_date, end_date, created_at
    )
    SELECT p.class_section_id, se.student_id, p.exam_subject_id, p.subject_name, p.max_marks, p.assessment_schema,
      m.id AS mark_id, m.marks_obtained, m.is_absent, m.participation_marks, m.written_work_marks,
      m.project_work_marks, m.slip_test_marks
    FROM exam_sequence seq
    JOIN effective_papers p ON p.class_section_id = seq.class_section_id AND p.exam_id = seq.previous_id
    JOIN student_enrollments se ON se.class_section_id = p.class_section_id AND se.school_id = ${schoolId}
      AND se.academic_year_id = ${exam.academic_year_id} AND se.status = 'active' AND se.deleted_at IS NULL
    LEFT JOIN marks m ON m.exam_subject_id = p.exam_subject_id AND m.student_enrollment_id = se.id
      AND m.school_id = se.school_id
    WHERE seq.exam_id = ${exam.id}
  `;
  const byStudent = new Map();
  for (const row of rows) {
    const key = `${row.class_section_id}:${row.student_id}`;
    if (!byStudent.has(key)) byStudent.set(key, []);
    byStudent.get(key).push(row);
  }
  const totals = new Map();
  for (const [key, subjects] of byStudent) {
    const total = summarizeStudentMarks({ papers: subjects, subjects });
    if (total.is_complete) totals.set(key, total.total_obtained);
  }
  return totals;
}
