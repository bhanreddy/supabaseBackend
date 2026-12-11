import { ACTIVE_STUDENT_STATUS_ID } from '../utils/studentStatus.js';

export function readExamMarkCoverage(db, schoolId, examId) {
  return db`
    SELECT
      es.id AS exam_subject_id,
      es.class_id,
      es.class_section_id,
      es.subject_id,
      c.name AS class_name,
      MAX(sec.name) FILTER (WHERE es.class_section_id IS NOT NULL) AS section_name,
      sub.name AS subject_name,
      COUNT(DISTINCT st.id)::int AS expected_entries,
      COUNT(DISTINCT m.student_enrollment_id)::int AS entered_entries
    FROM exam_subjects es
    JOIN exams e
      ON e.id = es.exam_id
     AND e.school_id = ${schoolId}
     AND e.deleted_at IS NULL
    JOIN classes c ON c.id = es.class_id AND c.school_id = ${schoolId}
    JOIN subjects sub ON sub.id = es.subject_id AND sub.school_id = ${schoolId}
    LEFT JOIN class_sections cs
      ON cs.class_id = es.class_id
     AND (
       cs.id = es.class_section_id
       OR (
         es.class_section_id IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM exam_subjects section_paper
           WHERE section_paper.exam_id = es.exam_id
             AND section_paper.class_section_id = cs.id
             AND section_paper.subject_id = es.subject_id
             AND section_paper.school_id = ${schoolId}
             AND section_paper.deleted_at IS NULL
         )
       )
     )
     AND cs.academic_year_id = e.academic_year_id
     AND cs.school_id = ${schoolId}
     AND cs.deleted_at IS NULL
    LEFT JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
    LEFT JOIN student_enrollments se
      ON se.class_section_id = cs.id
     AND se.academic_year_id = e.academic_year_id
     AND se.school_id = ${schoolId}
     AND se.status = 'active'
     AND se.deleted_at IS NULL
    LEFT JOIN students st
      ON st.id = se.student_id
     AND st.school_id = ${schoolId}
     AND st.deleted_at IS NULL
     AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    LEFT JOIN marks m
      ON m.exam_subject_id = es.id
     AND m.student_enrollment_id = se.id
     AND m.school_id = ${schoolId}
     AND st.id IS NOT NULL
    WHERE es.exam_id = ${examId}
      AND es.school_id = ${schoolId}
      AND es.deleted_at IS NULL
    GROUP BY es.id, es.class_id, es.class_section_id, es.subject_id, c.name, sub.name
    ORDER BY c.name, section_name NULLS FIRST, sub.name
  `;
}
