import { average, classifyResult, finite } from './examIntelligenceModel.js';
import { componentMaximumsFromRow } from '../utils/componentMaximums.js';

const scopeUnavailable = (message) => Object.assign(new Error(message), { status: 404 });
const round = (value) => value == null ? null : Math.round(value * 100) / 100;

function assignments(db, { schoolId, personId, sectionId }) {
  return db`
    teacher AS (
      SELECT id FROM staff
      WHERE school_id = ${schoolId} AND person_id = ${personId} AND deleted_at IS NULL
    ),
    teacher_sections AS (
      SELECT cs.id, cs.class_id, cs.section_id, cs.academic_year_id, cs.class_teacher_id
      FROM class_sections cs
      JOIN academic_years year ON year.id = cs.academic_year_id
        AND year.school_id = cs.school_id AND year.deleted_at IS NULL
      JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
      JOIN sections s ON s.id = cs.section_id AND s.school_id = cs.school_id AND s.deleted_at IS NULL
      WHERE cs.school_id = ${schoolId} AND cs.deleted_at IS NULL
        ${sectionId ? db`AND cs.id = ${sectionId}` : db``}
    ),
    assigned_subjects AS (
      SELECT a.class_section_id, a.subject_id, false AS exam_only
      FROM teacher t
      JOIN class_subjects a ON a.teacher_id = t.id AND a.school_id = ${schoolId} AND a.deleted_at IS NULL
      JOIN teacher_sections cs ON cs.id = a.class_section_id
      UNION
      SELECT a.class_section_id, a.subject_id, false
      FROM teacher t
      JOIN timetable_slots a ON a.teacher_id = t.id AND a.school_id = ${schoolId} AND a.deleted_at IS NULL
      JOIN teacher_sections cs ON cs.id = a.class_section_id AND cs.academic_year_id = a.academic_year_id
      UNION
      SELECT cs.id, paper.subject_id, true
      FROM teacher t
      JOIN teacher_sections cs ON cs.class_teacher_id = t.id
      JOIN exams e ON e.academic_year_id = cs.academic_year_id AND e.school_id = ${schoolId}
        AND e.deleted_at IS NULL AND e.status <> 'cancelled' AND e.exam_type = 'special'
      JOIN exam_subjects paper ON paper.exam_id = e.id AND paper.class_id = cs.class_id
        AND paper.school_id = ${schoolId} AND paper.deleted_at IS NULL
        AND paper.is_exam_only AND paper.marks_responsibility = 'class_teacher'
        AND (paper.class_section_id = cs.id OR (paper.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects section_paper
          WHERE section_paper.school_id = ${schoolId} AND section_paper.exam_id = e.id
            AND section_paper.subject_id = paper.subject_id AND section_paper.class_section_id = cs.id
            AND section_paper.deleted_at IS NULL
        )))
    )`;
}

export function listTeacherMarksAssignments(db, actor) {
  const { schoolId } = actor;
  return db`
    WITH ${assignments(db, actor)}
    SELECT DISTINCT cs.id AS class_section_id, c.name AS class_name, s.name AS section_name,
      subject.id AS subject_id, subject.name AS subject_name, year.id AS academic_year_id,
      year.code AS academic_year, year.start_date,
      CURRENT_DATE BETWEEN year.start_date AND year.end_date AS is_current_year
    FROM assigned_subjects a
    JOIN teacher_sections cs ON cs.id = a.class_section_id
    JOIN classes c ON c.id = cs.class_id AND c.school_id = ${schoolId}
    JOIN sections s ON s.id = cs.section_id AND s.school_id = ${schoolId}
    JOIN subjects subject ON subject.id = a.subject_id AND subject.school_id = ${schoolId}
      AND subject.deleted_at IS NULL
    JOIN academic_years year ON year.id = cs.academic_year_id AND year.school_id = ${schoolId}
    ORDER BY is_current_year DESC, year.start_date DESC, c.name, s.name, subject.name, cs.id, subject.id
  `;
}

function scopedPapers(db, scope) {
  const { schoolId, subjectId } = scope;
  return db`
    ${assignments(db, scope)},
    selected_scope AS (
      SELECT cs.id, cs.class_id, cs.academic_year_id, a.subject_id,
        bool_or(NOT a.exam_only) AS can_read_subject, bool_or(a.exam_only) AS can_read_special
      FROM assigned_subjects a
      JOIN teacher_sections cs ON cs.id = a.class_section_id
      JOIN subjects subject ON subject.id = a.subject_id AND subject.school_id = ${schoolId}
        AND subject.deleted_at IS NULL
      WHERE a.subject_id = ${subjectId}
      GROUP BY cs.id, cs.class_id, cs.academic_year_id, a.subject_id
    ),
    effective_papers AS (
      SELECT DISTINCT ON (e.id) e.id AS exam_id, e.name AS exam_name, e.exam_type,
        COALESCE(p.exam_date, e.start_date, e.end_date)::text AS assessment_date,
        COALESCE(p.exam_date, e.start_date, e.end_date, e.created_at::date) AS sort_date,
        e.created_at, p.id AS paper_id, p.max_marks, p.passing_marks,
        p.assessment_schema, p.participation_max_marks, p.written_work_max_marks,
        p.project_work_max_marks, p.slip_test_max_marks,
        CASE WHEN p.is_exam_only
          THEN e.exam_type = 'special' AND p.marks_responsibility = 'class_teacher' AND sc.can_read_special
          ELSE sc.can_read_subject
        END AS can_read
      FROM selected_scope sc
      JOIN exams e ON e.academic_year_id = sc.academic_year_id AND e.school_id = ${schoolId}
        AND e.deleted_at IS NULL AND e.status <> 'cancelled'
      JOIN exam_subjects p ON p.exam_id = e.id AND p.class_id = sc.class_id
        AND p.subject_id = sc.subject_id AND p.school_id = ${schoolId} AND p.deleted_at IS NULL
        AND (p.class_section_id = sc.id OR p.class_section_id IS NULL)
      ORDER BY e.id, (p.class_section_id IS NOT NULL) DESC
    ),
    papers AS (SELECT * FROM effective_papers WHERE can_read),
    enrolled AS (
      SELECT se.id AS enrollment_id, se.student_id,
        COALESCE(NULLIF(btrim(person.display_name), ''), 'Student') AS student_name,
        se.roll_number, se.start_date, se.end_date, se.status
      FROM selected_scope sc
      JOIN student_enrollments se ON se.class_section_id = sc.id AND se.academic_year_id = sc.academic_year_id
        AND se.school_id = ${schoolId} AND se.deleted_at IS NULL
      JOIN students st ON st.id = se.student_id AND st.school_id = ${schoolId} AND st.deleted_at IS NULL
      JOIN persons person ON person.id = st.person_id AND person.school_id = ${schoolId}
    )`;
}

export async function getTeacherMarksScope(db, scope) {
  const { schoolId } = scope;
  const [result] = await db`
    WITH ${scopedPapers(db, scope)},
    roster AS (
      SELECT DISTINCT ON (student_id) student_id, student_name, roll_number
      FROM enrolled ORDER BY student_id, (status = 'active') DESC, start_date DESC, enrollment_id
    ),
    exams_with_marks AS (
      SELECT p.exam_id, p.exam_name, p.exam_type, p.assessment_date,
        EXISTS (
          SELECT 1 FROM marks m JOIN enrolled r ON r.enrollment_id = m.student_enrollment_id
          WHERE m.exam_subject_id = p.paper_id AND m.school_id = ${schoolId}
        ) AS has_marks,
        p.sort_date, p.created_at
      FROM papers p
    )
    SELECT
      COALESCE((SELECT json_agg(json_build_object(
        'id', exam_id, 'name', exam_name, 'type', exam_type,
        'date', assessment_date, 'has_marks', has_marks
      ) ORDER BY sort_date DESC, created_at DESC, exam_id DESC) FROM exams_with_marks), '[]') AS exams,
      COALESCE((SELECT json_agg(roster ORDER BY roll_number NULLS LAST, student_name, student_id) FROM roster), '[]') AS students
    FROM selected_scope
  `;
  if (!result) throw scopeUnavailable('Class or subject is not assigned to you.');
  return result;
}

function resultsFor(db, schoolId, papers, enrollments) {
  return db`
    SELECT DISTINCT ON (p.exam_id, r.student_id) p.*, r.student_id, r.student_name, r.roll_number,
      m.id AS mark_id, m.marks_obtained, m.is_absent, to_jsonb(m)->>'analytics_result_state' AS analytics_result_state,
      m.participation_marks, m.written_work_marks, m.project_work_marks, m.slip_test_marks
    FROM ${papers} p
    CROSS JOIN ${enrollments} r
    LEFT JOIN marks m ON m.exam_subject_id = p.paper_id
      AND m.student_enrollment_id = r.enrollment_id AND m.school_id = ${schoolId}
    WHERE m.id IS NOT NULL OR (
      (p.assessment_date IS NOT NULL AND r.start_date <= p.assessment_date::date
        AND (r.end_date IS NULL OR r.end_date >= p.assessment_date::date))
      OR (p.assessment_date IS NULL AND r.status IN ('active', 'completed'))
    )
    ORDER BY p.exam_id, r.student_id, (m.id IS NOT NULL) DESC, r.start_date DESC, r.enrollment_id
  `;
}

function examInfo(row) {
  return { id: row.exam_id, name: row.exam_name, type: row.exam_type, date: row.assessment_date };
}

function markResult(row) {
  const result = classifyResult(row);
  const passingMarks = finite(row.passing_marks);
  return {
    state: result.state,
    score: result.score,
    percentage: result.percentage ?? null,
    meets_pass_mark: result.state === 'assessed' && passingMarks != null ? result.score >= passingMarks : null,
  };
}

function compareWithPrevious(percentage, previous) {
  if (percentage == null || !previous) return { previous: null, change: null };
  return { previous, change: round(percentage - previous.percentage) };
}

export async function getTeacherExamMarks(db, scope, examId) {
  const { schoolId } = scope;
  const rows = await db`
    WITH ${scopedPapers(db, scope)},
    selected_exam AS (SELECT * FROM papers WHERE exam_id = ${examId}),
    comparison_papers AS (
      SELECT p.* FROM papers p JOIN selected_exam selected
        ON p.exam_type = selected.exam_type AND p.assessment_schema = selected.assessment_schema
        AND (p.exam_id = selected.exam_id OR p.assessment_date < selected.assessment_date)
    ),
    scores AS (${resultsFor(db, schoolId, db`comparison_papers`, db`enrolled`)})
    SELECT p.exam_id, p.exam_name, p.exam_type, p.assessment_date, p.max_marks, p.passing_marks,
      s.student_id, s.student_name, s.roll_number, s.assessment_schema, s.mark_id, s.marks_obtained,
      s.is_absent, s.analytics_result_state, s.participation_marks, s.written_work_marks,
      s.project_work_marks, s.slip_test_marks, s.participation_max_marks, s.written_work_max_marks,
      s.project_work_max_marks, s.slip_test_max_marks
    FROM comparison_papers p
    LEFT JOIN scores s ON s.exam_id = p.exam_id
    ORDER BY p.sort_date, p.created_at, p.exam_id, s.roll_number NULLS LAST, s.student_name, s.student_id
  `;
  const exam = rows.at(-1);
  if (!exam) throw scopeUnavailable('Exam is unavailable for this class and subject.');

  const previousByStudent = new Map();
  const students = [];
  for (const row of rows) {
    if (!row.student_id) continue;
    const result = markResult(row);
    if (row.exam_id !== examId) {
      if (result.percentage != null) previousByStudent.set(row.student_id, { exam_name: row.exam_name, percentage: result.percentage });
      continue;
    }
    students.push({
      student_id: row.student_id, student_name: row.student_name, roll_number: row.roll_number, ...result,
      ...compareWithPrevious(result.percentage, previousByStudent.get(row.student_id)),
    });
  }
  const assessed = students.filter((student) => student.percentage != null);
  return {
    exam: examInfo(exam),
    max_marks: finite(exam.max_marks),
    passing_marks: finite(exam.passing_marks),
    summary: {
      assessed: assessed.length,
      average: round(average(assessed.map((student) => student.percentage))),
      at_pass_mark: assessed.filter((student) => student.meets_pass_mark).length,
      absent: students.filter((student) => ['absent', 'medical_absence'].includes(student.state)).length,
    },
    students,
  };
}

const componentFields = ['participation', 'written_work', 'project_work', 'slip_test'];

export async function getTeacherStudentMarks(db, scope, studentId, examType) {
  const rows = await db`
    WITH ${scopedPapers(db, scope)},
    history_papers AS (SELECT * FROM papers ${examType ? db`WHERE exam_type = ${examType}` : db``}),
    student_enrollments_in_scope AS (SELECT * FROM enrolled WHERE student_id = ${studentId}),
    student AS (
      SELECT student_id, student_name, roll_number FROM student_enrollments_in_scope
      ORDER BY (status = 'active') DESC, start_date DESC, enrollment_id LIMIT 1
    ),
    scores AS (${resultsFor(db, scope.schoolId, db`history_papers`, db`student_enrollments_in_scope`)})
    SELECT student.student_id, student.student_name, student.roll_number,
      s.exam_id, s.exam_name, s.exam_type, s.assessment_date, s.max_marks, s.passing_marks, s.assessment_schema,
      s.mark_id, s.marks_obtained, s.is_absent, s.analytics_result_state,
      s.participation_marks, s.written_work_marks, s.project_work_marks, s.slip_test_marks,
      s.participation_max_marks, s.written_work_max_marks, s.project_work_max_marks, s.slip_test_max_marks
    FROM student LEFT JOIN scores s ON TRUE
    ORDER BY s.sort_date, s.created_at, s.exam_id
  `;
  const student = rows[0];
  if (!student) throw scopeUnavailable('Student is unavailable for this class and subject.');
  const priorByTypeAndFormat = new Map();
  const assessments = rows.filter((row) => row.exam_id).map((row) => {
    const result = markResult(row);
    let previous;
    if (row.assessment_date && result.percentage != null) {
      const group = JSON.stringify([row.exam_type, row.assessment_schema]);
      const prior = priorByTypeAndFormat.get(group);
      previous = prior?.date === row.assessment_date ? prior.previous : prior?.latest;
      priorByTypeAndFormat.set(group, {
        date: row.assessment_date,
        previous,
        latest: { exam_name: row.exam_name, percentage: result.percentage },
      });
    }
    const maximums = componentMaximumsFromRow(row);
    return {
      exam: examInfo(row), ...result, max_marks: finite(row.max_marks), passing_marks: finite(row.passing_marks),
      ...compareWithPrevious(result.percentage, previous),
      components: row.assessment_schema === 'component' && result.state === 'assessed'
        ? componentFields.map((key) => ({ key, score: finite(row[`${key}_marks`]), max_marks: maximums[key] }))
        : [],
    };
  });
  return {
    student: { student_id: student.student_id, student_name: student.student_name, roll_number: student.roll_number },
    assessments,
  };
}
