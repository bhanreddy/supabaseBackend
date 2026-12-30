import { resolveTemplatePreset } from './omrTemplateEngine.js';
import { generateSheetId, encodeOmrQrPayload } from './omrQr.js';
import { OmrUserError } from './omrErrors.js';

export async function omrPaper(db, schoolId, examId, lock = false) {
  const [exam] = await db`
    SELECT oe.*, t.code AS template_code,t.total_questions,t.options_per_question,
      es.max_marks,es.passing_marks,es.class_id,es.class_section_id,es.assessment_schema,
      e.academic_year_id, e.exam_type,e.results_published, c.name AS class_name,
      sub.name AS subject_name, COALESCE(es.exam_date,e.start_date)::text AS assessment_date,
      sec.name AS section_name
    FROM omr_exams oe
    JOIN omr_templates t ON t.id=oe.template_id AND t.school_id=oe.school_id AND t.deleted_at IS NULL
    JOIN exam_subjects es ON es.id=oe.exam_subject_id AND es.school_id=oe.school_id AND es.deleted_at IS NULL
    JOIN exams e ON e.id=es.exam_id AND e.school_id=oe.school_id AND e.deleted_at IS NULL AND e.status<>'cancelled'
    JOIN classes c ON c.id=es.class_id AND c.school_id=oe.school_id
    JOIN subjects sub ON sub.id=es.subject_id AND sub.school_id=oe.school_id
    LEFT JOIN class_sections cs ON cs.id=es.class_section_id AND cs.school_id=oe.school_id
    LEFT JOIN sections sec ON sec.id=cs.section_id AND sec.school_id=oe.school_id
    WHERE oe.id=${examId} AND oe.school_id=${schoolId} AND oe.deleted_at IS NULL
    ${lock ? db`FOR UPDATE OF oe,e,es` : db``}
  `;
  if (!exam) throw new OmrUserError('OMR exam unavailable.', 404);
  if (lock && exam.results_published)
    throw new OmrUserError(
      'Official results are published. Reopen them before making changes.',
      409,
      'RESULTS_PUBLISHED',
    );
  return exam;
}

export function checkPaper(exam) {
  const preset = resolveTemplatePreset({ code: exam.template_code });
  if (
    preset.totalQuestions !== Number(exam.total_questions) ||
    (exam.options_per_question != null && Number(exam.options_per_question) !== preset.options.length) ||
    exam.assessment_schema === 'component' ||
    (exam.exam_type === 'slip_test' &&
      Number(exam.max_marks) === 25 &&
      (preset.totalQuestions !== 25 ||
        (exam.positive_marks_per_question != null && Number(exam.positive_marks_per_question) !== 1)))
  ) {
    throw new OmrUserError(
      'Choose a template matching the direct paper. A 25-mark slip needs 25 one-point questions.',
      422,
      'PAPER_MISMATCH',
    );
  }
  return preset;
}

export function validateMapping(exam, rows, complete = false) {
  const preset = checkPaper(exam);
  const numbers = new Set();
  let cents = 0;
  for (const row of rows) {
    const q = Number(row.question_number),
      weight = Number(row.weightage),
      penalty = Number(row.negative_weightage);
    if (
      !Number.isInteger(q) ||
      q < 1 ||
      q > preset.totalQuestions ||
      numbers.has(q) ||
      !preset.options.includes(row.correct_option) ||
      !(weight > 0) ||
      !(penalty >= 0) ||
      ![weight, penalty].every((n) => Number.isFinite(n) && n < 1000 && Number(n.toFixed(2)) === n) ||
      (exam.exam_type === 'slip_test' && Number(exam.max_marks) === 25 && weight !== 1)
    )
      throw new OmrUserError(
        `Invalid or repeated answer for Q${q}. Check the selected template and marks.`,
        422,
        'INVALID_MAPPING',
      );
    numbers.add(q);
    cents += Math.round(weight * 100);
  }
  if (
    complete &&
    (numbers.size !== preset.totalQuestions || cents !== Math.round(Number(exam.max_marks) * 100))
  )
    throw new OmrUserError(
      `Map all ${preset.totalQuestions} questions for exactly ${Number(exam.max_marks)} marks before publishing or grading.`,
      422,
      'INCOMPLETE_KEY',
    );
}

export async function publishedKey(db, schoolId, exam) {
  const [key] = await db`SELECT id,version FROM omr_answer_keys WHERE school_id=${schoolId}
    AND omr_exam_id=${exam.id} AND status='published' ORDER BY version DESC LIMIT 1`;
  if (!key) throw new OmrUserError('Publish an answer key before scanning.', 409, 'NO_ANSWER_KEY');
  const questions = await db`SELECT question_number,correct_option,weightage,negative_weightage
    FROM omr_answer_key_questions WHERE answer_key_id=${key.id} AND school_id=${schoolId} ORDER BY question_number`;
  validateMapping(exam, questions, true);
  return { key, questions };
}

export async function examRoster(db, schoolId, exam) {
  const students = await db`SELECT se.id AS student_enrollment_id,se.student_id,se.roll_number,
    p.first_name,p.last_name,s.admission_no,sec.name AS section_name
    FROM student_enrollments se
    JOIN students s ON s.id=se.student_id AND s.school_id=se.school_id AND s.deleted_at IS NULL
    JOIN persons p ON p.id=s.person_id AND p.school_id=se.school_id
    JOIN class_sections cs ON cs.id=se.class_section_id AND cs.school_id=se.school_id AND cs.deleted_at IS NULL
    JOIN sections sec ON sec.id=cs.section_id AND sec.school_id=se.school_id
    WHERE cs.class_id=${exam.class_id} AND se.academic_year_id=${exam.academic_year_id}
      AND cs.academic_year_id=se.academic_year_id AND se.school_id=${schoolId}
      AND (se.class_section_id=${exam.class_section_id} OR ${exam.class_section_id}::uuid IS NULL)
      AND se.status='active' AND se.deleted_at IS NULL
    ORDER BY sec.name,se.roll_number NULLS LAST,se.id`;
  return students.map((student) => {
    const sheetId = generateSheetId({
      schoolId,
      omrExamId: exam.id,
      studentEnrollmentId: student.student_enrollment_id,
    });
    return {
      ...student,
      sheet_id: sheetId,
      qr_payload: encodeOmrQrPayload({ examId: exam.id, sheetId, templateId: exam.template_id }),
    };
  });
}

export function matchSheet(roster, qr, digits) {
  const numeric = (row) =>
    /^\d{1,6}$/.test(row.admission_no || '') ? String(row.admission_no).padStart(6, '0') : null;
  const readable = /^\d{6}$/.test(digits || '');
  if (qr && !qr.sheetId.startsWith('BLANK-')) {
    const student = roster.find((r) => r.sheet_id === qr.sheetId);
    if (!student || (readable && numeric(student) !== digits))
      throw new OmrUserError(
        'Sheet identity conflicts with the roster. Check the original sheet.',
        409,
        'IDENTITY_CONFLICT',
      );
    return student;
  }
  // No suffix matching or cross-section roll fallback. Named sheets require their QR.
  const matches = roster.filter((row) => readable && numeric(row) === digits);
  if (!qr || matches.length !== 1)
    throw new OmrUserError(
      'Cannot identify one student. Review the sheet and rescan with its printed QR.',
      422,
      'UNIDENTIFIED_STUDENT',
    );
  return matches[0];
}
