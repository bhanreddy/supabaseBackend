import express from 'express';
import { CALCULATION_VERSION } from '../services/examIntelligenceModel.js';
import examIntelligenceRouter from './examIntelligenceRoutes.js';
import teacherMarksAnalysisRouter from './teacherMarksAnalysisRoutes.js';
import { capabilities as examIntelligenceCapabilities, legacyAnalyticsReport, readSnapshot as readExamSnapshot } from '../services/examIntelligenceService.js';
import sql from '../db.js';
import { requirePermission, requireAnyPermission, requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/requireRole.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { translateFields } from '../services/geminiTranslator.js';
import {
  generateExamTimetable,
  getSectionExamSchedule,
  getTeacherExamSchedule,
  normalizeSyllabus,
  selectEffectiveSectionPapers,
  ExamTimetableError,
} from '../services/examTimetableService.js';
import {
  generateExamAllocations,
  sessionKey,
  clearExamSeating,
} from '../services/examAllocationService.js';
import {
  ExamResultPublishingError,
  getExamResultReadiness,
  setExamResultsPublished,
} from '../services/examResultPublishingService.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../utils/activeStudentFilter.js';
import CalendarService from '../services/calendarService.js';
import { attendanceCalendarSchema } from '../services/attendanceCalendarSchema.js';
import { RESULT_PUBLICATION_GATED_EXAM_TYPES } from '../utils/examResultVisibility.js';
import { emitSchoolEvent, AUTOMATION_EVENTS } from '../services/automationEventService.js';
import {
  componentMaximumsFromRow,
  componentTotalMax,
  componentWeightage20,
  parseComponentMaximums,
} from '../utils/componentMaximums.js';
import {
  RESULT_RANKING_METHODS,
  normalizeResultRankingMethod,
  rankResultRows,
} from '../services/resultRankingService.js';
import {
  calculateFinalSubjectResult,
  canonicalFinalSourceKey,
  summarizeCalculatedSubjects,
  summarizeFormativeSubjects,
  weightedContribution,
} from '../services/finalResultCalculationService.js';
import { filterEnteredProgressReportSubjects } from '../services/progressReportService.js';
import {
  displayAssessmentPapers,
  normalizeAssessmentSubjects,
  subjectObtained,
  subjectPercentage,
  summarizeStudentMarks,
} from '../services/marksTotalsService.js';
import {
  ExamOnlySubjectError,
  authorizeExamOnlyMarkRow,
  loadLegacyExamOnlyMarks,
  lockMarksExam,
  recordMarkRevision,
  replaceExamOnlySubjects,
  saveLegacyExamOnlyUpload,
} from '../services/examOnlySubjectService.js';
import {
  buildClassMarksWorkbook,
  buildMissingMarksWorkbook,
  buildSchoolMarksWorkbook,
  classifyMarksResult,
} from '../utils/resultWorkbooks.js';
import { buildAssessmentMarksPrint } from '../utils/assessmentMarksPrint.js';
import { buildSpecialMarksPrint, SPECIAL_MARKS_PDF_LAYOUTS, SPECIAL_MARKS_PDF_ORDERS } from '../utils/specialMarksPrint.js';
import { ASSESSMENT_PRINT_MARKS_MODES, assessmentPrintSubjects } from '../services/assessmentPrintMarksService.js';
import { resolveFormativePrintPapers } from '../services/assessmentPrintPapersService.js';
import { isSecondaryAssessmentClass, prepareSummativeMarksSection, summativeFormativeKeys, usesSummativeMarksRegister } from '../services/summativeMarksPrintService.js';

const router = express.Router();
router.use('/exam-intelligence', examIntelligenceRouter);
router.use('/teacher-marks-analysis', teacherMarksAnalysisRouter);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ABSENT_RESULT_MARKS = new Set(['A', 'AB']);

const canPreviewUnpublishedResults = (req) =>
  req.user?.roles?.includes('admin') || Boolean(req.staffPortalAccess?.admin_user_id);

const familyResultVisibility = () => sql`
  AND (
    e.results_published = TRUE
    OR e.exam_type::text NOT IN ${sql(RESULT_PUBLICATION_GATED_EXAM_TYPES)}
  )
`;

async function syncExamSubjectToCalendar(schoolId, examSubjectId, options = {}) {
  try {
    const [row] = await sql`
      SELECT
        es.id, es.exam_date, es.start_time::text AS start_time, es.end_time::text AS end_time,
        es.class_id, es.class_section_id, e.name AS exam_name, e.timetable_published,
        sub.name AS subject_name, c.name AS class_name, section.name AS section_name
      FROM exam_subjects es
      JOIN exams e ON e.id = es.exam_id
      LEFT JOIN subjects sub ON sub.id = es.subject_id
      LEFT JOIN classes c ON c.id = es.class_id
      LEFT JOIN class_sections class_section ON class_section.id = es.class_section_id
      LEFT JOIN sections section ON section.id = class_section.section_id
      WHERE es.id = ${examSubjectId} AND es.school_id = ${schoolId}
        AND es.deleted_at IS NULL AND e.deleted_at IS NULL AND e.status <> 'cancelled'
    `;
    if (!row?.exam_date || (!row.timetable_published && !options.force)) {
      await CalendarService.syncSourceEvent(schoolId, 'EXAM', examSubjectId, null);
      return;
    }
    const subjectLabel = row.subject_name || 'Paper';
    const classLabel = row.class_name
      ? ` Class ${row.class_name}${row.section_name ? `-${row.section_name}` : ''}`
      : '';
    await CalendarService.syncSourceEvent({
      schoolId,
      sourceModule: 'EXAM',
      sourceEntityId: row.id,
      eventData: {
        title: `${row.exam_name || 'Exam'}: ${subjectLabel}${classLabel}`,
        description: row.start_time ? `${subjectLabel} exam` : `${subjectLabel} exam (all day)`,
        event_type: 'EXAM',
        start_date: row.exam_date,
        end_date: row.exam_date,
        start_time: row.start_time || null,
        end_time: row.end_time || null,
        is_all_day: !row.start_time,
        priority: 'HIGH',
        attendance_enabled: false,
        timetable_enabled: false,
        notify: false,
        skip_notifications: true,
      },
      targets: row.class_section_id
        ? [{ target_type: 'SECTION', target_id: row.class_section_id }]
        : row.class_id
          ? [{ target_type: 'CLASS', target_id: row.class_id }]
          : [{ target_type: 'ENTIRE_SCHOOL', target_id: 'ALL' }],
    });
  } catch (err) {
    console.error(`[resultsRoutes] Failed to sync exam subject ${examSubjectId} to calendar:`, err.message);
  }
}

async function syncExamPapersToCalendar(schoolId, examId) {
  try {
    const papers = await sql`
      SELECT id FROM exam_subjects
      WHERE exam_id = ${examId} AND school_id = ${schoolId} AND exam_date IS NOT NULL AND deleted_at IS NULL
    `;
    for (const paper of papers) {
      await syncExamSubjectToCalendar(schoolId, paper.id, { force: true });
    }
  } catch (err) {
    console.error(`[resultsRoutes] Failed to sync exam papers to calendar:`, err.message);
  }
}

async function removeExamCalendarEvents(schoolId, examId) {
  try {
    const papers = await sql`
      SELECT id FROM exam_subjects
      WHERE exam_id = ${examId} AND school_id = ${schoolId}
    `;
    for (const paper of papers) {
      await CalendarService.syncSourceEvent(schoolId, 'EXAM', paper.id, null);
    }
  } catch (err) {
    console.error(`[resultsRoutes] Failed to clear calendar events for exam:`, err.message);
  }
}

async function resolveProgressCardClassTeacher(req, res) {
  const requestedStaffId = typeof req.query.staff_id === 'string' ? req.query.staff_id.trim() : '';
  let staff;

  if (requestedStaffId) {
    if (!UUID_RE.test(requestedStaffId)) {
      res.status(400).json({ error: 'Invalid staff_id' });
      return null;
    }
    const isAdmin = req.user?.roles?.includes('admin');
    if (!isAdmin && !req.staffPortalAccess) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return null;
    }
    if (req.staffPortalAccess && String(req.staffPortalAccess.target_staff_id) !== requestedStaffId) {
      res.status(403).json({ error: 'Staff portal target mismatch' });
      return null;
    }
    [staff] = await sql`
      SELECT id FROM staff
      WHERE id = ${requestedStaffId}
        AND school_id = ${req.schoolId}
        AND deleted_at IS NULL
      LIMIT 1
    `;
  } else {
    [staff] = await sql`
      SELECT id FROM staff
      WHERE person_id = ${req.user.person_id}
        AND school_id = ${req.schoolId}
        AND deleted_at IS NULL
      LIMIT 1
    `;
  }

  if (!staff) {
    res.status(404).json({ error: 'Staff profile not found' });
    return null;
  }

  const [classSection] = await sql`
    WITH chosen_year AS (
      SELECT id, code
      FROM academic_years
      WHERE school_id = ${req.schoolId}
        AND deleted_at IS NULL
      ORDER BY
        CASE WHEN CURRENT_DATE BETWEEN start_date AND end_date THEN 0 ELSE 1 END,
        start_date DESC
      LIMIT 1
    )
    SELECT
      cs.id, cs.class_id, cs.academic_year_id,
      class.name AS class_name, section.name AS section_name,
      year.code AS academic_year
    FROM class_sections cs
    JOIN chosen_year year ON year.id = cs.academic_year_id
    JOIN classes class ON class.id = cs.class_id AND class.school_id = ${req.schoolId}
    JOIN sections section ON section.id = cs.section_id AND section.school_id = ${req.schoolId}
    WHERE cs.school_id = ${req.schoolId}
      AND cs.class_teacher_id = ${staff.id}
      AND cs.deleted_at IS NULL
    ORDER BY cs.id
    LIMIT 1
  `;

  return { staff, classSection: classSection || null };
}

async function getSchoolRankingMethod(schoolId) {
  const [setting] = await sql`
    SELECT value FROM school_settings
    WHERE school_id = ${schoolId} AND key = 'result_ranking_method'
    LIMIT 1
  `;
  return normalizeResultRankingMethod(setting?.value);
}

async function getRequestedRankingMethod(req) {
  const requested = typeof req.query.ranking_method === 'string'
    ? req.query.ranking_method.trim()
    : '';
  return Object.values(RESULT_RANKING_METHODS).includes(requested)
    ? requested
    : getSchoolRankingMethod(req.schoolId);
}

async function notifyPublishedResultUsers(schoolId, exam) {
  try {
    const { sendNotificationToUsers } = await import('../services/notificationService.js');
    const users = await sql`
      WITH result_students AS (
        SELECT DISTINCT se.student_id
        FROM exam_subjects es
        JOIN class_sections cs
          ON cs.class_id = es.class_id
         AND cs.academic_year_id = ${exam.academic_year_id}
         AND cs.school_id = ${schoolId}
         AND cs.deleted_at IS NULL
        JOIN student_enrollments se
          ON se.class_section_id = cs.id
         AND se.academic_year_id = ${exam.academic_year_id}
         AND se.school_id = ${schoolId}
         AND se.status = 'active'
         AND se.deleted_at IS NULL
        JOIN students active_student
          ON active_student.id = se.student_id
         AND active_student.school_id = ${schoolId}
         AND active_student.deleted_at IS NULL
         AND active_student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        JOIN marks mark
          ON mark.exam_subject_id = es.id
         AND mark.student_enrollment_id = se.id
         AND mark.school_id = ${schoolId}
        WHERE es.exam_id = ${exam.id}
          AND es.school_id = ${schoolId}
          AND es.deleted_at IS NULL
      )
      SELECT DISTINCT u.id AS user_id
      FROM result_students rs
      JOIN students st ON st.id = rs.student_id
        AND st.school_id = ${schoolId}
        AND st.deleted_at IS NULL
        AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      JOIN users u
        ON u.person_id = st.person_id
       AND u.school_id = ${schoolId}
       AND u.account_status = 'active'
       AND u.deleted_at IS NULL
      UNION
      SELECT DISTINCT u.id AS user_id
      FROM result_students rs
      JOIN student_parents sp
        ON sp.student_id = rs.student_id
       AND sp.school_id = ${schoolId}
       AND sp.deleted_at IS NULL
      JOIN parents p
        ON p.id = sp.parent_id
       AND p.school_id = ${schoolId}
       AND p.deleted_at IS NULL
      JOIN users u
        ON u.person_id = p.person_id
       AND u.school_id = ${schoolId}
       AND u.account_status = 'active'
       AND u.deleted_at IS NULL
    `;
    const userIds = users.map((user) => user.user_id);
    if (userIds.length > 0) {
      await sendNotificationToUsers(userIds, 'RESULT_RELEASED', {
        message: `Results for ${exam.name} are now available.`,
      });
    }
  } catch (error) {
    console.error('Failed to notify users about published results', error);
  }
}

export async function revertExamTimetableToDraft(schoolId, examId, tx = sql) {
  const [updated] = await tx`
    UPDATE exams
    SET timetable_published = FALSE,
        timetable_published_at = NULL,
        timetable_version = timetable_version + 1
    WHERE id = ${examId} AND school_id = ${schoolId} AND timetable_published = TRUE
    RETURNING id, timetable_version
  `;
  if (updated) {
    removeExamCalendarEvents(schoolId, examId).catch((err) => {
      console.error('[resultsRoutes] Failed to clear calendar events for reverted draft:', err.message);
    });
  }
  return updated;
}

export async function notifyPublishedTimetableUsers(schoolId, exam, options = {}) {
  try {
    const db = options.db || sql;
    // Enhanced schools use the durable calendar delivery queue, which applies
    // exam opt-outs, quiet hours and per-recipient preferences. Avoid a second
    // consolidated push from the legacy publication path.
    const [rollout] = await db`SELECT value FROM school_settings WHERE school_id = ${schoolId} AND key = 'attendance_calendar_v2_enabled'`;
    if (rollout?.value === 'true' && (await attendanceCalendarSchema(db)).ready) return { recipientCount: 0, userIds: [], queuedByCalendar: true };
    let sendNotification = options.sendNotification;
    if (!sendNotification) {
      const { sendNotificationToUsers } = await import('../services/notificationService.js');
      sendNotification = sendNotificationToUsers;
    }

    const users = await db`
      WITH target_students AS (
        SELECT DISTINCT se.student_id
        FROM exam_subjects es
        JOIN class_sections cs
          ON cs.class_id = es.class_id
         AND cs.academic_year_id = ${exam.academic_year_id}
         AND cs.school_id = ${schoolId}
         AND cs.deleted_at IS NULL
        JOIN student_enrollments se
          ON se.class_section_id = cs.id
         AND se.academic_year_id = ${exam.academic_year_id}
         AND se.school_id = ${schoolId}
         AND se.status = 'active'
         AND se.deleted_at IS NULL
        JOIN students active_student
          ON active_student.id = se.student_id
         AND active_student.school_id = ${schoolId}
         AND active_student.deleted_at IS NULL
         AND active_student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        WHERE es.exam_id = ${exam.id}
          AND es.school_id = ${schoolId}
          AND es.deleted_at IS NULL
          AND (es.class_section_id IS NULL OR cs.id = es.class_section_id)
      )
      SELECT DISTINCT u.id AS user_id
      FROM target_students ts
      JOIN students st ON st.id = ts.student_id
        AND st.school_id = ${schoolId}
        AND st.deleted_at IS NULL
        AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      JOIN users u
        ON u.person_id = st.person_id
       AND u.school_id = ${schoolId}
       AND u.account_status = 'active'
       AND u.deleted_at IS NULL
      UNION
      SELECT DISTINCT u.id AS user_id
      FROM target_students ts
      JOIN student_parents sp
        ON sp.student_id = ts.student_id
       AND sp.school_id = ${schoolId}
       AND sp.deleted_at IS NULL
      JOIN parents p
        ON p.id = sp.parent_id
       AND p.school_id = ${schoolId}
       AND p.deleted_at IS NULL
      JOIN users u
        ON u.person_id = p.person_id
       AND u.school_id = ${schoolId}
       AND u.account_status = 'active'
       AND u.deleted_at IS NULL
    `;

    const userIds = users.map((u) => u.user_id);
    if (userIds.length === 0) return { recipientCount: 0, userIds: [] };

    const message = `The exam timetable and syllabus for ${exam.name} have been published. Check your schedule and syllabus portions.`;
    const message_te = `${exam.name} పరీక్షల టైమ్‌టేబుల్ మరియు సిలబస్ ప్రచురించబడ్డాయి. పూర్తి వివరాలను పరిశీలించండి.`;
    const deepLink = `/(tabs)/timetable?examId=${exam.id}`;

    await sendNotification(userIds, 'EXAM_TIMETABLE_PUBLISHED', {
      message,
      message_te,
    }, {
      schoolId,
      deepLink,
      examId: exam.id,
      idempotencyKey: `exam_timetable_published:${exam.id}:${options.version || exam.timetable_published_version || 1}`,
    });

    return { recipientCount: userIds.length, userIds };
  } catch (error) {
    console.error('[resultsRoutes] Failed to notify users about published exam timetable & syllabus', error);
    return { recipientCount: 0, userIds: [], error: error.message };
  }
}

// ============== SUBJECTS ==============

/**
 * GET /results/subjects
 * List all subjects
 */
router.get('/subjects', requireAnyPermission(['academics.view', 'exams.view']), asyncHandler(async (req, res) => {
  const subjects = await sql`
    SELECT id, name, name_te, code, description
    FROM subjects
    WHERE school_id = ${req.schoolId}
      AND COALESCE(is_exam_only, FALSE) = FALSE
    ORDER BY name
  `;
  return sendSuccess(res, req.schoolId, subjects);
}));

/**
 * POST /results/subjects
 * Create a subject
 */
router.post('/subjects', requireAnyPermission(['academics.manage', 'exams.manage']), asyncHandler(async (req, res) => {
  const { name, code, description, name_te } = req.body;

  if (!name) {
    return res.status(400).json({ error: 'Subject name is required' });
  }

  const codeNorm = code != null && String(code).trim() !== '' ? String(code).trim() : null;
  const descNorm = description != null && String(description).trim() !== '' ? String(description).trim() : null;

  // Auto-translate if not provided
  let finalNameTe = name_te ?? null;
  if (!finalNameTe && name) {
    try {
      const te = await translateFields({ name });
      finalNameTe = te.name || null;
    } catch (e) {}
  }

  const [subject] = await sql`
    INSERT INTO subjects (school_id, name, name_te, code, description)
    VALUES (${req.schoolId}, ${name}, ${finalNameTe}, ${codeNorm}, ${descNorm})
    RETURNING *
  `;

  return sendSuccess(res, req.schoolId, { message: 'Subject created', subject }, 201);
}));

/**
 * DELETE /results/subjects/:id
 * Delete a subject (if not linked to exams, classes, or LMS)
 */
router.delete('/subjects/:id', requireAnyPermission(['academics.manage', 'exams.manage']), asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [hasExams, hasClasses, hasLMS, hasTimetable, hasDiary] = await Promise.all([
    sql`SELECT 1 FROM exam_subjects WHERE subject_id = ${id} AND school_id = ${req.schoolId} LIMIT 1`,
    sql`SELECT 1 FROM class_subjects WHERE subject_id = ${id} AND school_id = ${req.schoolId} LIMIT 1`,
    sql`SELECT 1 FROM lms_courses WHERE subject_id = ${id} AND school_id = ${req.schoolId} LIMIT 1`,
    sql`
      SELECT 1 FROM timetable_slots ts
      JOIN class_sections cs ON ts.class_section_id = cs.id
      WHERE ts.subject_id = ${id} AND cs.school_id = ${req.schoolId}
      LIMIT 1
    `,
    sql`SELECT 1 FROM diary_entries WHERE subject_id = ${id} AND school_id = ${req.schoolId} LIMIT 1`,
  ]);

  if (hasExams.length) {
    return res.status(400).json({ error: 'Cannot delete subject: Linked to one or more exams' });
  }
  if (hasClasses.length) {
    return res.status(400).json({ error: 'Cannot delete subject: Assigned to classes/sections' });
  }
  if (hasLMS.length) {
    return res.status(400).json({ error: 'Cannot delete subject: Linked to LMS materials' });
  }
  if (hasTimetable.length) {
    return res.status(400).json({ error: 'Cannot delete subject: Linked to timetable records' });
  }
  if (hasDiary.length) {
    return res.status(400).json({ error: 'Cannot delete subject: Linked to diary/homework records' });
  }

  await sql`DELETE FROM subjects WHERE id = ${id} AND school_id = ${req.schoolId}`;
  return sendSuccess(res, req.schoolId, { message: 'Subject deleted successfully' });
}));

// ============== EXAMS ==============

/**
 * GET /results/exams
 * List exams (filter by academic_year_id, status)
 */
router.get('/exams', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { academic_year_id, status } = req.query;

  const exams = await sql`
    SELECT
      e.id, e.name, e.name_te, e.exam_type,
      e.start_date::text AS start_date, e.end_date::text AS end_date, e.status,
      e.timetable_published, e.results_published, e.results_published_at,
      result_progress.papers_total AS papers_count,
      result_progress.scheduled_papers_total AS scheduled_papers_count,
      json_build_object(
        'ready', (
          result_progress.papers_total > 0
          AND result_progress.expected_entries > 0
          AND result_progress.missing_entries = 0
        ),
        'publishable', (
          result_progress.papers_total > 0
          AND result_progress.entered_entries > 0
        ),
        'partial', (
          result_progress.entered_entries > 0
          AND result_progress.missing_entries > 0
        ),
        'papers_total', result_progress.papers_total,
        'papers_complete', result_progress.papers_complete,
        'expected_entries', result_progress.expected_entries,
        'entered_entries', result_progress.entered_entries,
        'missing_entries', result_progress.missing_entries
      ) AS result_readiness,
      ay.code as academic_year
    FROM exams e
    JOIN academic_years ay ON e.academic_year_id = ay.id
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS papers_total,
        COUNT(*) FILTER (WHERE paper_progress.exam_date IS NOT NULL)::int AS scheduled_papers_total,
        COUNT(*) FILTER (
          WHERE paper_progress.expected_entries = paper_progress.entered_entries
        )::int AS papers_complete,
        COALESCE(SUM(paper_progress.expected_entries), 0)::int AS expected_entries,
        COALESCE(SUM(paper_progress.entered_entries), 0)::int AS entered_entries,
        COALESCE(SUM(
          GREATEST(paper_progress.expected_entries - paper_progress.entered_entries, 0)
        ), 0)::int AS missing_entries
      FROM LATERAL (
        SELECT
          es.id,
          es.exam_date,
          COUNT(DISTINCT st.id)::int AS expected_entries,
          COUNT(DISTINCT m.student_enrollment_id)::int AS entered_entries
        FROM exam_subjects es
        LEFT JOIN class_sections cs
          ON cs.class_id = es.class_id
         AND cs.academic_year_id = e.academic_year_id
         AND cs.school_id = ${req.schoolId}
         AND cs.deleted_at IS NULL
        LEFT JOIN student_enrollments se
          ON se.class_section_id = cs.id
         AND se.academic_year_id = e.academic_year_id
         AND se.school_id = ${req.schoolId}
         AND se.status = 'active'
         AND se.deleted_at IS NULL
        LEFT JOIN students st
          ON st.id = se.student_id
         AND st.school_id = ${req.schoolId}
         AND st.deleted_at IS NULL
         AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        LEFT JOIN marks m
          ON m.exam_subject_id = es.id
         AND m.student_enrollment_id = se.id
         AND m.school_id = ${req.schoolId}
         AND st.id IS NOT NULL
        WHERE es.exam_id = e.id
          AND es.school_id = ${req.schoolId}
          AND es.deleted_at IS NULL
        GROUP BY es.id, es.exam_date
      ) paper_progress
    ) result_progress ON TRUE
    WHERE e.school_id = ${req.schoolId}
      AND e.deleted_at IS NULL
      ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
      ${status ? sql`AND e.status = ${status}` : sql``}
    ORDER BY e.start_date DESC
  `;

  return sendSuccess(res, req.schoolId, exams);
}));

/**
 * POST /results/exams
 * Create an exam
 */
router.post('/exams', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { name, name_te, academic_year_id, exam_type, start_date, end_date, status } = req.body;
  const specialSubjects = req.body.special_subjects;

  if (!name || !academic_year_id || !exam_type) {
    return res.status(400).json({ error: 'name, academic_year_id, and exam_type are required' });
  }
  if (specialSubjects !== undefined && exam_type !== 'special') {
    return res.status(400).json({ error: 'Special subjects can only be added to Special Exams' });
  }

  // Auto-translate if not provided
  let finalNameTe = name_te ?? null;
  if (!finalNameTe && name) {
    try {
      const te = await translateFields({ name });
      finalNameTe = te.name || null;
    } catch (e) {}
  }

  try {
    const created = await sql.begin(async (tx) => {
      const [exam] = await tx`
        INSERT INTO exams (school_id, name, name_te, academic_year_id, exam_type, start_date, end_date, status)
        VALUES (${req.schoolId}, ${name}, ${finalNameTe}, ${academic_year_id}, ${exam_type}, ${start_date ?? null}, ${end_date ?? null}, ${status || 'scheduled'})
        RETURNING *
      `;
      let special_subjects = [];
      if (Array.isArray(specialSubjects)) {
        special_subjects = await replaceExamOnlySubjects(tx, {
          schoolId: req.schoolId,
          exam,
          subjects: specialSubjects,
        });
      }
      return { exam, special_subjects };
    });
    return sendSuccess(res, req.schoolId, {
      message: 'Exam created',
      exam: created.exam,
      ...(created.special_subjects.length ? { special_subjects: created.special_subjects } : {}),
    }, 201);
  } catch (error) {
    if (error instanceof ExamOnlySubjectError) {
      return res.status(error.status).json({ error: error.message, details: error.details });
    }
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'Duplicate special subject for the same class or section' });
    }
    throw error;
  }
}));

router.put('/exams/:id/special-subjects', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const [exam] = await sql`
    SELECT id, exam_type, academic_year_id, results_published
    FROM exams
    WHERE id = ${req.params.id}
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
  `;
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  try {
    const specialSubjects = await sql.begin(async (tx) => replaceExamOnlySubjects(tx, {
      schoolId: req.schoolId,
      exam,
      subjects: req.body?.subjects ?? req.body?.special_subjects,
    }));
    return sendSuccess(res, req.schoolId, {
      message: 'Special subjects saved',
      special_subjects: specialSubjects,
    });
  } catch (error) {
    if (error instanceof ExamOnlySubjectError) {
      return res.status(error.status).json({ error: error.message, details: error.details });
    }
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'Duplicate special subject for the same class or section' });
    }
    throw error;
  }
}));

/**
 * GET /results/exams/:id
 * Get exam details with subjects
 */
router.get('/exams/:id', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [exam] = await sql`
    SELECT e.*, ay.code as academic_year
    FROM exams e
    JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE e.id = ${id} AND e.school_id = ${req.schoolId}
  `;

  if (!exam) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  // Get exam subjects
  const subjects = await sql`
    SELECT 
      es.id, es.exam_date, es.max_marks, es.passing_marks,
      s.name as subject_name, s.name_te as subject_name_te, s.code as subject_code,
      c.name as class_name
    FROM exam_subjects es
    JOIN subjects s ON es.subject_id = s.id
    JOIN classes c ON es.class_id = c.id
    WHERE es.exam_id = ${id}
    ORDER BY c.name, s.name
  `;

  return sendSuccess(res, req.schoolId, { ...exam, subjects });
}));

/**
 * PUT /results/exams/:id
 * Update exam
 */
router.put('/exams/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { name, exam_type, start_date, end_date, status, academic_year_id } = req.body;

  // RES2 FIX: Ownership check first
  const [examCheck] = await sql`SELECT id FROM exams WHERE id = ${id} AND school_id = ${req.schoolId}`;
  if (!examCheck) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  // SECURITY: If academic_year_id is being changed, verify no marks exist for this exam
  if (academic_year_id) {
    const [hasMarks] = await sql`
            SELECT 1 FROM marks m
            JOIN exam_subjects es ON m.exam_subject_id = es.id
            WHERE es.exam_id = ${id} LIMIT 1
        `;
    if (hasMarks) {
      return res.status(400).json({ error: 'Cannot change academic year of an exam that has recorded marks' });
    }
  }

  const [updated] = await sql`
    UPDATE exams
    SET 
      name = COALESCE(${name ?? null}, name),
      academic_year_id = COALESCE(${academic_year_id ?? null}, academic_year_id),
      exam_type = COALESCE(${exam_type ?? null}, exam_type),
      start_date = COALESCE(${start_date ?? null}, start_date),
      end_date = COALESCE(${end_date ?? null}, end_date),
      status = COALESCE(${status ?? null}, status)
    WHERE id = ${id} AND school_id = ${req.schoolId}
    RETURNING *
  `;

  if (!updated) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  if (start_date !== undefined || end_date !== undefined || academic_year_id !== undefined || name !== undefined) {
    const reverted = await revertExamTimetableToDraft(req.schoolId, id);
    if (reverted) {
      updated.timetable_published = false;
      updated.timetable_published_at = null;
      updated.timetable_version = reverted.timetable_version;
    }
  }

  return sendSuccess(res, req.schoolId, { message: 'Exam updated', exam: updated });
}));

/**
 * DELETE /results/exams/:id
 * Delete an exam. By default this is blocked when marks exist. The explicit
 * force=true path is reserved for the admin UI's fully destructive reset.
 */
router.delete('/exams/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const force = String(req.query.force || '').toLowerCase() === 'true';

  const [exam] = await sql`
    SELECT id
    FROM exams
    WHERE id = ${id} AND school_id = ${req.schoolId}
  `;
  if (!exam) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  if (!force) {
    const [hasMarks] = await sql`
      SELECT 1
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id
      WHERE es.exam_id = ${id}
        AND es.school_id = ${req.schoolId}
        AND m.school_id = ${req.schoolId}
      LIMIT 1
    `;
    if (hasMarks) {
      return res.status(400).json({ error: 'Cannot delete exam: Student marks have already been recorded' });
    }
  }

  // exam_subjects, marks, room allocations and seat assignments are all
  // protected by ON DELETE CASCADE. One scoped delete is therefore atomic.
  await sql`DELETE FROM exams WHERE id = ${id} AND school_id = ${req.schoolId}`;
  return sendSuccess(res, req.schoolId, { message: 'Exam deleted successfully' });
}));

/**
 * POST /results/exams/:id/subjects
 * Add subjects to exam
 */
router.post('/exams/:id/subjects', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { subject_id, class_id, class_section_id, exam_date, start_time, end_time, max_marks, passing_marks } = req.body;

  if (!subject_id || !class_id) {
    return res.status(400).json({ error: 'subject_id and class_id are required' });
  }

  // RES3 FIX: Verify exam ownership
  const [examCheck] = await sql`
    SELECT id, academic_year_id, results_published
    FROM exams
    WHERE id = ${id}
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
  `;
  if (!examCheck) {
    return res.status(404).json({ error: 'Exam not found' });
  }
  if (examCheck.results_published) {
    return res.status(409).json({ error: 'Unpublish the exam results before adding a paper.' });
  }

  if (class_section_id) {
    const [sectionCheck] = await sql`
      SELECT id FROM class_sections
      WHERE id = ${class_section_id}
        AND class_id = ${class_id}
        AND academic_year_id = ${examCheck.academic_year_id}
        AND school_id = ${req.schoolId}
        AND deleted_at IS NULL
    `;
    if (!sectionCheck) {
      return res.status(400).json({ error: 'Invalid class_section_id for the exam class and academic year' });
    }
  }

  // RES3 FIX: Add school_id to exam_subjects INSERT
  const [examSubject] = await sql`
    INSERT INTO exam_subjects (school_id, exam_id, subject_id, class_id, class_section_id, exam_date, start_time, end_time, max_marks, passing_marks)
    VALUES (${req.schoolId}, ${id}, ${subject_id}, ${class_id}, ${class_section_id || null}, ${exam_date ?? null}, ${start_time ?? null}, ${end_time ?? null}, ${max_marks || 100}, ${passing_marks || 35})
    RETURNING *
  `;

  // A new scheduled paper means unseated students — clear stale seating.
  let seatingCleared = 0;
  if (exam_date) {
    seatingCleared = await clearExamSeating(sql, req.schoolId, id);
  }
  // Adding a paper reverts timetable to draft; zero notifications sent during draft changes
  await revertExamTimetableToDraft(req.schoolId, id);

  return sendSuccess(res, req.schoolId, {
    message:
      seatingCleared > 0
        ? 'Subject added. Seating & invigilation were cleared — reallocate rooms.'
        : 'Subject added to exam',
    seating_cleared: seatingCleared,
    exam_subject: examSubject,
  }, 201);
}));

// ============== MARKS ==============

/**
 * POST /results/marks/upload
 * Upload marks (bulk)
 * Body: { exam_subject_id, marks: [{ student_enrollment_id, marks_obtained, is_absent, remarks }] }
 */
router.post('/marks/upload', requirePermission('marks.enter'), asyncHandler(async (req, res) => {
  const { exam_subject_id, marks } = req.body;

  if (!exam_subject_id || !marks || !Array.isArray(marks)) {
    return res.status(400).json({ error: 'exam_subject_id and marks array are required' });
  }

  // RES4 FIX: Validate exam_subject ownership against both exam_subjects and exams school_id.
  const [examSubject] = await sql`
    SELECT es.id, es.max_marks, es.exam_id, es.class_id, es.class_section_id,
      es.is_exam_only, es.marks_responsibility, e.school_id, e.results_published
    FROM exam_subjects es
    JOIN exams e ON es.exam_id = e.id
    WHERE es.id = ${exam_subject_id}
      AND es.school_id = ${req.schoolId}
      AND e.school_id = ${req.schoolId}
  `;

  if (!examSubject) {
    return res.status(404).json({ error: 'Exam subject not found' });
  }
  if (examSubject.results_published) {
    return res.status(409).json({ error: 'Results are published. Ask an admin to unpublish them before changing marks.' });
  }

  const enteredBy = req.user?.internal_id;
  const results = [];
  const accepted = [];

  for (const m of marks) {
    const { student_enrollment_id, marks_obtained, is_absent, remarks } = m;

    if (!student_enrollment_id) continue;

    const [enrollment] = await sql`
      SELECT se.id FROM student_enrollments se
      JOIN students s ON s.id=se.student_id AND s.school_id=${req.schoolId} AND s.deleted_at IS NULL
      JOIN class_sections cs ON cs.id=se.class_section_id AND cs.school_id=${req.schoolId}
      WHERE se.id=${student_enrollment_id} AND se.school_id=${req.schoolId}
        AND cs.class_id=${examSubject.class_id}
        AND (${examSubject.class_section_id}::uuid IS NULL OR cs.id = ${examSubject.class_section_id})
        AND se.status='active'
      LIMIT 1
    `;
    if (!enrollment) {
      results.push({ student_enrollment_id, error: 'Enrollment is not active in this school and exam class/section' });
      continue;
    }

    if (examSubject.is_exam_only && examSubject.marks_responsibility === 'class_teacher') {
      const allowed = await authorizeExamOnlyMarkRow(sql, {
        schoolId: req.schoolId,
        paper: examSubject,
        enrollmentId: student_enrollment_id,
        user: req.user,
      });
      if (!allowed.ok) {
        results.push({ student_enrollment_id, error: allowed.error });
        continue;
      }
    }

    // Validate marks
    if (!is_absent && (marks_obtained < 0 || marks_obtained > examSubject.max_marks)) {
      results.push({ student_enrollment_id, error: `Marks must be between 0 and ${examSubject.max_marks}` });
      continue;
    }

    let remarks_te = null;
    if (remarks) {
      try {
        const translated = await translateFields({ remarks });
        remarks_te = translated.remarks || null;
      } catch {}
    }
    accepted.push({ index: results.length, student_enrollment_id, marks_obtained, is_absent, remarks, remarks_te });
    results.push(null);
  }

  const lockedExam = await sql.begin(async tx => {
    const exam = await lockMarksExam(tx, req.schoolId, examSubject.exam_id);
    if (!exam || exam.results_published) return exam;

    for (const { index, student_enrollment_id, marks_obtained, is_absent, remarks, remarks_te } of accepted) {
      try {
        results[index] = await tx.savepoint(async rowTx => {
          const [existingMark] = await rowTx`
            SELECT marks_obtained, is_absent FROM marks
            WHERE school_id = ${req.schoolId} AND exam_subject_id = ${exam_subject_id}
              AND student_enrollment_id = ${student_enrollment_id}
            FOR UPDATE
          `;

          // Upsert marks (B2: school_id required)
          const [result] = await rowTx`
            INSERT INTO marks (school_id, exam_subject_id, student_enrollment_id, marks_obtained, is_absent, remarks, remarks_te, entered_by)
            VALUES (${req.schoolId}, ${exam_subject_id}, ${student_enrollment_id}, ${is_absent ? null : marks_obtained}, ${is_absent || false}, ${remarks ?? null}, ${remarks_te}, ${enteredBy ?? null})
            ON CONFLICT (school_id, exam_subject_id, student_enrollment_id)
            DO UPDATE SET
              marks_obtained = EXCLUDED.marks_obtained,
              is_absent = EXCLUDED.is_absent,
              remarks = EXCLUDED.remarks,
              remarks_te = EXCLUDED.remarks_te,
              entered_by = EXCLUDED.entered_by
            RETURNING id
          `;

          await recordMarkRevision(rowTx, {
            schoolId: req.schoolId, userId: enteredBy, markId: result.id, examSubjectId: exam_subject_id,
            enrollmentId: student_enrollment_id, previous: existingMark,
            next: { marks: marks_obtained, is_absent: Boolean(is_absent) },
            reason: remarks || 'Teacher grade update',
          });
          return { student_enrollment_id, id: result.id, success: true, isNew: !existingMark };
        });
      } catch (error) {
        results[index] = { student_enrollment_id, error: error.message };
      }
    }
    return exam;
  });
  if (!lockedExam) return res.status(404).json({ error: 'Exam subject not found' });
  if (lockedExam.results_published) {
    return res.status(409).json({ error: 'Results are published. Ask an admin to unpublish them before changing marks.' });
  }

  return sendSuccess(res, req.schoolId, { message: 'Marks uploaded', results });
}));

/**
 * GET /results/marks/student/:studentId
 * Get marks for a student
 */
router.get('/marks/student/:studentId', requirePermission('marks.view'), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { exam_id, academic_year_id } = req.query;

  // B2/B5: Verify student belongs to this school
  const [studentCheck] = await sql`SELECT id FROM students WHERE id = ${studentId} AND school_id = ${req.schoolId} AND deleted_at IS NULL`;
  if (!studentCheck) return res.status(404).json({ error: 'Student not found' });

  let marksQuery;
  if (exam_id) {
    marksQuery = await sql`
      SELECT 
        m.id, m.marks_obtained, m.is_absent, m.remarks, m.remarks_te,
        s.name as subject_name, s.name_te as subject_name_te, s.code as subject_code,
        es.max_marks, es.passing_marks,
        e.name as exam_name, e.name_te as exam_name_te
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id AND es.school_id = ${req.schoolId}
      JOIN subjects s ON es.subject_id = s.id
      JOIN exams e ON es.exam_id = e.id AND e.school_id = ${req.schoolId}
      JOIN student_enrollments se ON m.student_enrollment_id = se.id AND se.school_id = ${req.schoolId}
      WHERE se.student_id = ${studentId}
        AND es.exam_id = ${exam_id}
      ORDER BY s.name
    `;
  } else {
    marksQuery = await sql`
      SELECT 
        m.id, m.marks_obtained, m.is_absent, m.remarks,
        s.name as subject_name, s.name_te as subject_name_te,
        es.max_marks, es.passing_marks,
        e.name as exam_name, e.name_te as exam_name_te, e.exam_type,
        ay.code as academic_year
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id AND es.school_id = ${req.schoolId}
      JOIN subjects s ON es.subject_id = s.id
      JOIN exams e ON es.exam_id = e.id AND e.school_id = ${req.schoolId}
      JOIN academic_years ay ON e.academic_year_id = ay.id
      JOIN student_enrollments se ON m.student_enrollment_id = se.id AND se.school_id = ${req.schoolId}
      WHERE se.student_id = ${studentId}
        ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
      ORDER BY ay.start_date DESC, e.start_date DESC, s.name
    `;
  }

  return sendSuccess(res, req.schoolId, marksQuery);
}));

/**
 * GET /results/mark-revisions/:examSubjectId
 * Phase 11B: Audit diff of mark revisions (Old Mark -> New Mark, Actor, Time, Reason)
 */
router.get('/mark-revisions/:examSubjectId', requirePermission('marks.view'), asyncHandler(async (req, res) => {
  const { examSubjectId } = req.params;

  const revisions = await sql`
    SELECT
      al.id,
      al.created_at AS timestamp,
      al.details->>'old_mark' AS old_mark,
      al.details->>'new_mark' AS new_mark,
      al.details->>'old_is_absent' AS old_is_absent,
      al.details->>'new_is_absent' AS new_is_absent,
      al.details->>'reason' AS reason,
      p.display_name AS actor_name,
      sp.display_name AS student_name,
      s.admission_no
    FROM audit_logs al
    LEFT JOIN users u ON al.user_id = u.id
    LEFT JOIN persons p ON u.person_id = p.id
    LEFT JOIN student_enrollments se ON (al.details->>'student_enrollment_id')::uuid = se.id
    LEFT JOIN students s ON se.student_id = s.id
    LEFT JOIN persons sp ON s.person_id = sp.id
    WHERE al.school_id = ${req.schoolId}
      AND al.action = 'marks.revision'
      AND al.details->>'exam_subject_id' = ${examSubjectId}
    ORDER BY al.created_at DESC
  `;

  return sendSuccess(res, req.schoolId, revisions);
}));

/**
 * GET /results/marks/class/:classId/exam/:examId
 * Get marks for a class in an exam
 */
router.get('/marks/class/:classId/exam/:examId', requirePermission('marks.view'), asyncHandler(async (req, res) => {
  const { classId, examId } = req.params;
  const { subject_id } = req.query;

  // B2/B5: Verify class and exam belong to this school
  const [classCheck] = await sql`SELECT id FROM classes WHERE id = ${classId} AND school_id = ${req.schoolId}`;
  const [examCheck] = await sql`SELECT id FROM exams WHERE id = ${examId} AND school_id = ${req.schoolId}`;
  if (!classCheck || !examCheck) return res.status(404).json({ error: 'Class or exam not found' });

  let marks;
  if (subject_id) {
    marks = await sql`
      SELECT 
        m.id, m.marks_obtained, m.is_absent, m.remarks,
        s.id as student_id, s.admission_no, se.roll_number,
        p.display_name as student_name,
        sub.name as subject_name,
        es.max_marks, es.passing_marks
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id AND es.school_id = ${req.schoolId}
      JOIN subjects sub ON es.subject_id = sub.id
      JOIN student_enrollments se ON m.student_enrollment_id = se.id AND se.school_id = ${req.schoolId}
      JOIN students s ON se.student_id = s.id AND s.school_id = ${req.schoolId}
      JOIN persons p ON s.person_id = p.id
      JOIN class_sections cs ON se.class_section_id = cs.id AND cs.school_id = ${req.schoolId}
      WHERE cs.class_id = ${classId}
        AND (es.class_section_id IS NULL OR es.class_section_id = cs.id)
        AND es.exam_id = ${examId}
        AND es.subject_id = ${subject_id}
        AND se.status = 'active'
        AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND s.deleted_at IS NULL
      ORDER BY se.roll_number ASC NULLS LAST, p.display_name ASC
    `;
  } else {
    marks = await sql`
      SELECT 
        s.id as student_id, s.admission_no, se.roll_number,
        p.display_name as student_name,
        json_agg(json_build_object(
          'subject', sub.name,
          'marks_obtained', m.marks_obtained,
          'max_marks', es.max_marks,
          'is_absent', m.is_absent
        )) as subjects
      FROM students s
      JOIN persons p ON s.person_id = p.id
      JOIN student_enrollments se ON s.id = se.student_id AND se.school_id = ${req.schoolId}
      JOIN class_sections cs ON se.class_section_id = cs.id AND cs.school_id = ${req.schoolId}
      LEFT JOIN marks m ON m.student_enrollment_id = se.id AND m.school_id = ${req.schoolId}
      LEFT JOIN exam_subjects es ON m.exam_subject_id = es.id AND es.exam_id = ${examId} AND es.school_id = ${req.schoolId} AND (es.class_section_id IS NULL OR es.class_section_id = cs.id)
      LEFT JOIN subjects sub ON es.subject_id = sub.id
      WHERE cs.class_id = ${classId}
        AND se.status = 'active'
        AND s.deleted_at IS NULL
        AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND s.school_id = ${req.schoolId}
      GROUP BY s.id, s.admission_no, se.roll_number, p.display_name
      ORDER BY se.roll_number ASC NULLS LAST, p.display_name ASC
    `;
  }

  return sendSuccess(res, req.schoolId, marks);
}));

/**
 * PUT /results/marks/:id
 * Update a mark entry
 */
router.put('/marks/:id', requirePermission('marks.enter'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { marks_obtained, is_absent, remarks } = req.body;

  // RES5 FIX: Ownership check — verify mark belongs to this school via exam_subjects
  const [markCheck] = await sql`
    SELECT m.id, m.student_enrollment_id, e.id AS exam_id, e.results_published,
      es.id AS exam_subject_id, es.max_marks, es.is_exam_only, es.marks_responsibility,
      es.class_id, es.class_section_id
    FROM marks m
    JOIN exam_subjects es ON m.exam_subject_id = es.id
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    WHERE m.id = ${id} AND m.school_id = ${req.schoolId} AND es.school_id = ${req.schoolId}
  `;
  if (!markCheck) {
    return res.status(404).json({ error: 'Mark entry not found' });
  }
  if (markCheck.results_published) {
    return res.status(409).json({ error: 'Results are published. Ask an admin to unpublish them before changing marks.' });
  }
  if (markCheck.is_exam_only && markCheck.marks_responsibility === 'class_teacher') {
    const allowed = await authorizeExamOnlyMarkRow(sql, {
      schoolId: req.schoolId,
      paper: {
        id: markCheck.exam_subject_id,
        is_exam_only: markCheck.is_exam_only,
        marks_responsibility: markCheck.marks_responsibility,
        class_id: markCheck.class_id,
        class_section_id: markCheck.class_section_id,
      },
      enrollmentId: markCheck.student_enrollment_id,
      user: req.user,
    });
    if (!allowed.ok) return res.status(403).json({ error: allowed.error });
    const nextMarks = is_absent ? null : Number(marks_obtained);
    if (!is_absent && (!Number.isFinite(nextMarks) || nextMarks < 0 || nextMarks > Number(markCheck.max_marks))) {
      return res.status(400).json({ error: `Marks must be between 0 and ${markCheck.max_marks}` });
    }
  }

  const result = await sql.begin(async tx => {
    const exam = await lockMarksExam(tx, req.schoolId, markCheck.exam_id);
    if (!exam || exam.results_published) return { published: Boolean(exam?.results_published) };
    const [previous] = await tx`
      SELECT marks_obtained, is_absent FROM marks WHERE id = ${id} AND school_id = ${req.schoolId} FOR UPDATE
    `;
    if (!previous) return {};
    const [updated] = await tx`
      UPDATE marks
      SET
        marks_obtained = ${is_absent ? null : marks_obtained},
        is_absent = COALESCE(${is_absent ?? null}, is_absent),
        remarks = COALESCE(${remarks ?? null}, remarks),
        entered_by = ${req.user?.internal_id},
        updated_at = NOW()
      WHERE id = ${id}
        AND school_id = ${req.schoolId}
      RETURNING *
    `;
    if (updated) await recordMarkRevision(tx, {
      schoolId: req.schoolId, userId: req.user?.internal_id, markId: updated.id,
      examSubjectId: markCheck.exam_subject_id, enrollmentId: markCheck.student_enrollment_id,
      previous, next: { marks: updated.marks_obtained, is_absent: updated.is_absent },
      reason: remarks || 'Teacher grade update',
    });
    return { updated };
  });
  if (result.published) {
    return res.status(409).json({ error: 'Results are published. Ask an admin to unpublish them before changing marks.' });
  }
  const { updated } = result;

  if (!updated) {
    return res.status(404).json({ error: 'Mark entry not found' });
  }

  return sendSuccess(res, req.schoolId, { message: 'Mark updated', mark: updated });
}));

// ============== RESULTS ==============

/**
 * GET /results/student/:studentId
 * Get comprehensive result for a student
 */
router.get('/student/:studentId', requirePermission('results.view'), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { exam_id, academic_year_id } = req.query;
  const resultVisibility = () => canPreviewUnpublishedResults(req)
    ? sql``
    : familyResultVisibility();

  // Get student info
  const [student] = await sql`
    SELECT s.id, s.admission_no, p.display_name, p.photo_url,
           c.name as class_name, sec.name as section_name
    FROM students s
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN student_enrollments se ON s.id = se.student_id AND se.status = 'active'
    LEFT JOIN class_sections cs ON se.class_section_id = cs.id
    LEFT JOIN classes c ON cs.class_id = c.id
    LEFT JOIN sections sec ON cs.section_id = sec.id
    WHERE s.id = ${studentId} AND s.deleted_at IS NULL AND s.school_id = ${req.schoolId}
  `;

  if (!student) {
    return res.status(404).json({ error: 'Student not found' });
  }

  // Get exam results
  let results;
  if (exam_id) {
    // Scope papers to the student's active class so other classes' subjects
    // do not appear as duplicate zero / null rows.
    const [enrollment] = await sql`
      SELECT se.id AS enrollment_id, cs.class_id
      FROM student_enrollments se
      JOIN class_sections cs ON se.class_section_id = cs.id
        AND cs.school_id = ${req.schoolId}
        AND cs.deleted_at IS NULL
      WHERE se.student_id = ${studentId}
        AND se.school_id = ${req.schoolId}
        AND se.status = 'active'
        AND se.deleted_at IS NULL
      LIMIT 1
    `;

    if (!enrollment) {
      return sendSuccess(res, req.schoolId, { student, results: [] });
    }

    results = await sql`
      SELECT 
        e.id as exam_id, e.name as exam_name, e.name_te as exam_name_te, e.exam_type,
        COALESCE(
          json_agg(json_build_object(
            'subject', sub.name,
            'marks_obtained', m.marks_obtained,
            'max_marks', es.max_marks,
            'passing_marks', es.passing_marks,
            'is_absent', COALESCE(m.is_absent, false),
            'remarks', m.remarks,
            'percentage', CASE
              WHEN m.is_absent THEN 0
              ELSE ROUND((m.marks_obtained / es.max_marks) * 100, 2)
            END,
            'passed', CASE
              WHEN m.is_absent THEN false
              ELSE m.marks_obtained >= es.passing_marks
            END
          ) ORDER BY sub.name) FILTER (WHERE m.id IS NOT NULL),
          '[]'::json
        ) as subjects,
        COALESCE(
          SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END)
            FILTER (WHERE m.id IS NOT NULL),
          0
        ) as total_obtained,
        COALESCE(SUM(es.max_marks) FILTER (WHERE m.id IS NOT NULL), 0) as total_max,
        ROUND(
          CAST(
            COALESCE(
              SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END)
                FILTER (WHERE m.id IS NOT NULL),
              0
            ) AS NUMERIC
          )
          / NULLIF(SUM(es.max_marks) FILTER (WHERE m.id IS NOT NULL), 0) * 100,
          2
        ) as percentage
      FROM exams e
      JOIN exam_subjects es ON e.id = es.exam_id
        AND es.class_id = ${enrollment.class_id}
        AND es.school_id = ${req.schoolId}
        AND es.deleted_at IS NULL
      JOIN subjects sub ON es.subject_id = sub.id
      LEFT JOIN marks m ON m.exam_subject_id = es.id
        AND m.student_enrollment_id = ${enrollment.enrollment_id}
        AND m.school_id = ${req.schoolId}
      WHERE e.id = ${exam_id}
        AND e.school_id = ${req.schoolId}
        ${resultVisibility()}
      GROUP BY e.id, e.name, e.exam_type
      ${canPreviewUnpublishedResults(req) ? sql`` : sql`HAVING COUNT(m.id) > 0`}
    `;
  } else {
    results = await sql`
      SELECT 
        e.id as exam_id, e.name as exam_name, e.name_te as exam_name_te, e.exam_type,
        ay.code as academic_year,
        COUNT(DISTINCT es.subject_id) as subjects_count,
        SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) as total_obtained,
        SUM(es.max_marks) as total_max,
        ROUND(CAST(SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) AS NUMERIC) / NULLIF(SUM(es.max_marks), 0) * 100, 2) as percentage
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id
      JOIN exams e ON es.exam_id = e.id
      JOIN academic_years ay ON e.academic_year_id = ay.id
      JOIN student_enrollments se ON m.student_enrollment_id = se.id
      WHERE se.student_id = ${studentId}
        AND e.school_id = ${req.schoolId}
        AND es.school_id = ${req.schoolId}
        AND m.school_id = ${req.schoolId}
        ${resultVisibility()}
        ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
      GROUP BY e.id, e.name, e.exam_type, ay.code
      ORDER BY e.start_date DESC
    `;
  }

  // Get grade based on percentage (B2: grading_scales may be school-scoped or global; use school_id if column exists)
  const getGrade = async (percentage) => {
    const [grade] = await sql`
      SELECT grade, grade_point FROM grading_scales
      WHERE ${percentage} >= min_percentage AND ${percentage} < max_percentage
      LIMIT 1
    `;
    return grade;
  };

  return sendSuccess(res, req.schoolId, { student, results });
}));

/**
 * GET /results/exam-analytics/context?class_section_id=...
 * Admin-only selector data for class/exam analytics.
 */
router.get('/exam-analytics/context', requirePermission('admin.manage'), asyncHandler(async (req, res) => {
  const requestedClassSectionId = typeof req.query.class_section_id === 'string'
    ? req.query.class_section_id.trim()
    : '';
  if (requestedClassSectionId && !UUID_RE.test(requestedClassSectionId)) {
    return res.status(400).json({ error: 'Invalid class_section_id' });
  }

  const classSections = await sql`
    WITH chosen_year AS (
      SELECT id, code
      FROM academic_years
      WHERE school_id = ${req.schoolId}
        AND deleted_at IS NULL
      ORDER BY
        CASE WHEN CURRENT_DATE BETWEEN start_date AND end_date THEN 0 ELSE 1 END,
        start_date DESC
      LIMIT 1
    )
    SELECT
      class_section.id, class_section.class_id, class_section.academic_year_id,
      class.name AS class_name, section.name AS section_name,
      chosen_year.code AS academic_year,
      COUNT(enrollment.id)::int AS student_count
    FROM class_sections class_section
    JOIN chosen_year ON chosen_year.id = class_section.academic_year_id
    JOIN classes class ON class.id = class_section.class_id
      AND class.school_id = ${req.schoolId}
      AND class.deleted_at IS NULL
    JOIN sections section ON section.id = class_section.section_id
      AND section.school_id = ${req.schoolId}
      AND section.deleted_at IS NULL
    LEFT JOIN student_enrollments enrollment ON enrollment.class_section_id = class_section.id
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
    WHERE class_section.school_id = ${req.schoolId}
      AND class_section.deleted_at IS NULL
    GROUP BY
      class_section.id, class_section.class_id, class_section.academic_year_id,
      class.name, section.name, chosen_year.code, class.sort_order
    ORDER BY class.sort_order NULLS LAST, class.name, section.name
  `;

  if (classSections.length === 0) {
    return sendSuccess(res, req.schoolId, {
      selected_class_section_id: null,
      class_sections: [],
      exams: [],
      students: [],
    });
  }

  const selectedClassSection = requestedClassSectionId
    ? classSections.find((item) => String(item.id) === requestedClassSectionId)
    : classSections[0];
  if (!selectedClassSection) {
    return res.status(404).json({ error: 'Class section not found for the current academic year' });
  }

  const [exams, students] = await Promise.all([
    sql`
      SELECT DISTINCT exam.id, exam.name, exam.exam_type, exam.start_date, exam.end_date,
        exam.results_published
      FROM exams exam
      JOIN exam_subjects paper ON paper.exam_id = exam.id
        AND paper.class_id = ${selectedClassSection.class_id}
        AND (paper.class_section_id IS NULL OR paper.class_section_id = ${selectedClassSection.id})
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      WHERE exam.school_id = ${req.schoolId}
        AND exam.academic_year_id = ${selectedClassSection.academic_year_id}
        AND exam.deleted_at IS NULL
      ORDER BY exam.start_date DESC NULLS LAST, exam.name
    `,
    sql`
      SELECT
        student.id, student.admission_no, enrollment.roll_number,
        person.display_name, person.photo_url
      FROM student_enrollments enrollment
      JOIN students student ON student.id = enrollment.student_id
        AND student.school_id = ${req.schoolId}
        AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND student.deleted_at IS NULL
      JOIN persons person ON person.id = student.person_id
      WHERE enrollment.class_section_id = ${selectedClassSection.id}
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      ORDER BY enrollment.roll_number NULLS LAST, student.admission_no, person.display_name
    `,
  ]);

  return sendSuccess(res, req.schoolId, {
    selected_class_section_id: selectedClassSection.id,
    class_sections: classSections,
    exams,
    students,
  });
}));

/**
 * GET /results/exam-analytics?class_section_id=...&exam_id=...&student_id=...
 * Highest, lowest and average subject scores with an optional student overlay.
 */
router.get('/exam-analytics', requirePermission('admin.manage'), asyncHandler(async (req, res) => {
  const classSectionId = typeof req.query.class_section_id === 'string'
    ? req.query.class_section_id.trim()
    : '';
  const examId = typeof req.query.exam_id === 'string' ? req.query.exam_id.trim() : '';
  const studentId = typeof req.query.student_id === 'string' ? req.query.student_id.trim() : '';
  if (!UUID_RE.test(classSectionId) || !UUID_RE.test(examId) || (studentId && !UUID_RE.test(studentId))) {
    return res.status(400).json({ error: 'Valid class_section_id and exam_id are required' });
  }

  if ((await examIntelligenceCapabilities(req.schoolId)).enabled) {
    res.set('Cache-Control', 'private, no-store');
    const data = await readExamSnapshot(tx => legacyAnalyticsReport(req.schoolId, {
      class_section_id: classSectionId, exam_id: examId, ...(studentId ? { student_id: studentId } : {}),
    }, tx));
    await sql`INSERT INTO audit_logs(school_id,user_id,action,entity,entity_id,details) VALUES(${req.schoolId},${req.staffPortalAccess?.admin_user_id || req.user.internal_id || req.user.id},'READ exam_analytics_compatibility','exam_intelligence',${examId},${sql.json({calculation_version:CALCULATION_VERSION})})`;
    return sendSuccess(res, req.schoolId, data);
  }

  const [classSection] = await sql`
    SELECT
      class_section.id, class_section.class_id, class_section.academic_year_id,
      class.name AS class_name, section.name AS section_name,
      academic_year.code AS academic_year
    FROM class_sections class_section
    JOIN classes class ON class.id = class_section.class_id AND class.school_id = ${req.schoolId}
    JOIN sections section ON section.id = class_section.section_id AND section.school_id = ${req.schoolId}
    JOIN academic_years academic_year ON academic_year.id = class_section.academic_year_id
      AND academic_year.school_id = ${req.schoolId}
    WHERE class_section.id = ${classSectionId}
      AND class_section.school_id = ${req.schoolId}
      AND class_section.deleted_at IS NULL
    LIMIT 1
  `;
  if (!classSection) return res.status(404).json({ error: 'Class section not found' });

  const [exam] = await sql`
    SELECT id, name, exam_type, start_date, end_date, results_published
    FROM exams
    WHERE id = ${examId}
      AND school_id = ${req.schoolId}
      AND academic_year_id = ${classSection.academic_year_id}
      AND deleted_at IS NULL
    LIMIT 1
  `;
  if (!exam) return res.status(404).json({ error: 'Exam not found for this class year' });

  let selectedStudent = null;
  if (studentId) {
    [selectedStudent] = await sql`
      SELECT
        student.id, student.admission_no, enrollment.roll_number,
        person.display_name, person.photo_url
      FROM student_enrollments enrollment
      JOIN students student ON student.id = enrollment.student_id
        AND student.school_id = ${req.schoolId}
        AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND student.deleted_at IS NULL
      JOIN persons person ON person.id = student.person_id
      WHERE student.id = ${studentId}
        AND enrollment.class_section_id = ${classSection.id}
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      LIMIT 1
    `;
    if (!selectedStudent) return res.status(404).json({ error: 'Student not found in the selected class' });
  }

  const selectedStudentId = selectedStudent?.id || null;
  const rawSubjects = await sql`
    SELECT
      subject.id AS subject_id, subject.name AS subject_name,
      paper.assessment_schema, paper.max_marks,
      COUNT(DISTINCT active_student.id)::int AS total_students,
      COUNT(mark.id) FILTER (
        WHERE mark.is_absent = FALSE AND mark.marks_obtained IS NOT NULL
      )::int AS graded_students,
      MIN(mark.marks_obtained) FILTER (
        WHERE mark.is_absent = FALSE AND mark.marks_obtained IS NOT NULL
      ) AS lowest_score,
      MAX(mark.marks_obtained) FILTER (
        WHERE mark.is_absent = FALSE AND mark.marks_obtained IS NOT NULL
      ) AS highest_score,
      ROUND((AVG(mark.marks_obtained) FILTER (
        WHERE mark.is_absent = FALSE AND mark.marks_obtained IS NOT NULL
      ))::numeric, 2) AS average_score,
      MAX(mark.marks_obtained) FILTER (
        WHERE enrollment.student_id = ${selectedStudentId} AND mark.is_absent = FALSE
      ) AS student_score,
      COALESCE(BOOL_OR(
        enrollment.student_id = ${selectedStudentId} AND mark.is_absent = TRUE
      ), FALSE) AS student_absent
    FROM exam_subjects paper
    JOIN subjects subject ON subject.id = paper.subject_id
      AND subject.school_id = ${req.schoolId}
      AND subject.deleted_at IS NULL
    LEFT JOIN student_enrollments enrollment ON enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
    LEFT JOIN students active_student ON active_student.id = enrollment.student_id
      AND active_student.school_id = ${req.schoolId}
      AND active_student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      AND active_student.deleted_at IS NULL
    LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
      AND mark.student_enrollment_id = enrollment.id
      AND mark.school_id = ${req.schoolId}
      AND active_student.id IS NOT NULL
    WHERE paper.exam_id = ${exam.id}
      AND paper.class_id = ${classSection.class_id}
      AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects es2
        WHERE es2.exam_id = ${exam.id}
          AND es2.class_section_id = ${classSection.id}
          AND es2.subject_id = paper.subject_id
          AND es2.school_id = ${req.schoolId}
          AND es2.deleted_at IS NULL
      )))
      AND paper.school_id = ${req.schoolId}
      AND paper.deleted_at IS NULL
    GROUP BY subject.id, subject.name, paper.assessment_schema, paper.max_marks
    ORDER BY subject.name
  `;

  const numberOrNull = (value) => value == null ? null : Number(value);
  const subjects = rawSubjects.map((subject) => {
    const maximum = Number(subject.max_marks || 0);
    const lowestScore = numberOrNull(subject.lowest_score);
    const highestScore = numberOrNull(subject.highest_score);
    const averageScore = numberOrNull(subject.average_score);
    const studentScore = numberOrNull(subject.student_score);
    const toPercentage = (score) => score == null || maximum <= 0
      ? null
      : Number(((score / maximum) * 100).toFixed(2));
    return {
      ...subject,
      max_marks: maximum,
      total_students: Number(subject.total_students || 0),
      graded_students: Number(subject.graded_students || 0),
      lowest_score: lowestScore,
      highest_score: highestScore,
      average_score: averageScore,
      student_score: studentScore,
      lowest_percentage: toPercentage(lowestScore),
      highest_percentage: toPercentage(highestScore),
      average_percentage: toPercentage(averageScore),
      student_percentage: toPercentage(studentScore),
      student_status: !selectedStudent
        ? null
        : subject.student_absent
          ? 'absent'
          : studentScore == null
            ? 'missing'
            : 'graded',
    };
  });

  const totalPossibleEntries = subjects.reduce(
    (total, subject) => total + subject.total_students,
    0,
  );
  const totalGradedEntries = subjects.reduce(
    (total, subject) => total + subject.graded_students,
    0,
  );
  const subjectsWithAverages = subjects.filter((subject) => subject.average_percentage != null);
  const strongestSubject = [...subjectsWithAverages]
    .sort((a, b) => b.average_percentage - a.average_percentage)[0] || null;
  const focusSubject = [...subjectsWithAverages]
    .sort((a, b) => a.average_percentage - b.average_percentage)[0] || null;
  const selectedStudentSubjects = subjects.filter((subject) => subject.student_percentage != null);
  const studentAveragePercentage = selectedStudentSubjects.length
    ? Number((selectedStudentSubjects.reduce(
      (total, subject) => total + subject.student_percentage,
      0,
    ) / selectedStudentSubjects.length).toFixed(2))
    : null;

  return sendSuccess(res, req.schoolId, {
    class_section: classSection,
    exam,
    selected_student: selectedStudent,
    subjects,
    summary: {
      subject_count: subjects.length,
      student_count: subjects[0]?.total_students || 0,
      graded_entries: totalGradedEntries,
      possible_entries: totalPossibleEntries,
      completion_percentage: totalPossibleEntries > 0
        ? Number(((totalGradedEntries / totalPossibleEntries) * 100).toFixed(2))
        : 0,
      strongest_subject: strongestSubject?.subject_name || null,
      focus_subject: focusSubject?.subject_name || null,
      student_average_percentage: studentAveragePercentage,
      student_above_class_average: selectedStudent
        ? subjects.filter((subject) =>
          subject.student_percentage != null
          && subject.average_percentage != null
          && subject.student_percentage >= subject.average_percentage
        ).length
        : null,
    },
  });
}));

/**
 * GET /results/progress-card-assistant/exams/:examId/export
 * Class-teacher Excel register. Direct papers use mark + grade columns while
 * component papers expose every component, their total and grade.
 */
router.get('/progress-card-assistant/exams/:examId/export', requireAnyPermission(['results.view', 'marks.view']), asyncHandler(async (req, res) => {
  const { examId } = req.params;
  if (!UUID_RE.test(examId)) return res.status(400).json({ error: 'Invalid examId' });

  const context = await resolveProgressCardClassTeacher(req, res);
  if (!context) return;
  const { classSection, staff } = context;
  if (!classSection) {
    return res.status(403).json({ error: 'Only the assigned class teacher can export this marks register' });
  }

  const [[exam], papers, markRows, attendanceRows, [school], [teacher]] = await Promise.all([
    sql`
      SELECT id, name, exam_type
      FROM exams
      WHERE id = ${examId}
        AND school_id = ${req.schoolId}
        AND academic_year_id = ${classSection.academic_year_id}
        AND deleted_at IS NULL
      LIMIT 1
    `,
    sql`
      SELECT
        paper.id AS exam_subject_id, paper.assessment_schema, paper.max_marks,
        paper.participation_max_marks, paper.written_work_max_marks,
        paper.project_work_max_marks, paper.slip_test_max_marks,
        subject.name AS subject_name
      FROM exam_subjects paper
      JOIN subjects subject ON subject.id = paper.subject_id
        AND subject.school_id = ${req.schoolId}
        AND subject.deleted_at IS NULL
      WHERE paper.exam_id = ${examId}
        AND paper.class_id = ${classSection.class_id}
        AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects es2
          WHERE es2.exam_id = ${examId}
            AND es2.class_section_id = ${classSection.id}
            AND es2.subject_id = paper.subject_id
            AND es2.school_id = ${req.schoolId}
            AND es2.deleted_at IS NULL
        )))
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      ORDER BY subject.name
    `,
    sql`
      SELECT
        student.id AS student_id, student.admission_no, enrollment.roll_number,
        person.display_name AS student_name,
        paper.id AS exam_subject_id, paper.max_marks,
        mark.id AS mark_id, mark.marks_obtained, mark.is_absent,
        mark.participation_marks, mark.written_work_marks,
        mark.project_work_marks, mark.slip_test_marks
      FROM student_enrollments enrollment
      JOIN students student ON student.id = enrollment.student_id
        AND student.school_id = ${req.schoolId}
        AND student.deleted_at IS NULL
        AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      JOIN persons person ON person.id = student.person_id
      CROSS JOIN exam_subjects paper
      LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
        AND mark.student_enrollment_id = enrollment.id
        AND mark.school_id = ${req.schoolId}
      WHERE enrollment.class_section_id = ${classSection.id}
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
        AND paper.exam_id = ${examId}
        AND paper.class_id = ${classSection.class_id}
        AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects es2
          WHERE es2.exam_id = ${examId}
            AND es2.class_section_id = ${classSection.id}
            AND es2.subject_id = paper.subject_id
            AND es2.school_id = ${req.schoolId}
            AND es2.deleted_at IS NULL
        )))
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      ORDER BY enrollment.roll_number NULLS LAST, student.admission_no, person.display_name, paper.id
    `,
    sql`
      SELECT
        enrollment.student_id,
        ROUND(
          100 * COALESCE(SUM(CASE
            WHEN attendance.status IN ('present', 'late') THEN 1
            WHEN attendance.status = 'half_day' THEN 0.5
            ELSE 0
          END), 0)::numeric / NULLIF(COUNT(attendance.id), 0),
          2
        ) AS attendance_percentage
      FROM student_enrollments enrollment
      LEFT JOIN daily_attendance attendance ON attendance.student_enrollment_id = enrollment.id
        AND attendance.school_id = ${req.schoolId}
        AND attendance.deleted_at IS NULL
      WHERE enrollment.class_section_id = ${classSection.id}
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      GROUP BY enrollment.student_id
    `,
    sql`SELECT name FROM schools WHERE id = ${req.schoolId} LIMIT 1`,
    sql`
      SELECT COALESCE(NULLIF(person.display_name, ''), staff.staff_code, 'Teacher') AS teacher_name
      FROM staff
      JOIN persons person ON person.id = staff.person_id
      WHERE staff.id = ${staff.id} AND staff.school_id = ${req.schoolId}
      LIMIT 1
    `,
  ]);
  if (!exam) return res.status(404).json({ error: 'Exam not found for this academic year' });
  if (papers.length === 0) return res.status(409).json({ error: 'No subjects are configured for this class and exam' });

  const attendanceByStudent = new Map(
    attendanceRows.map((row) => [String(row.student_id), row.attendance_percentage]),
  );
  const studentMap = new Map();
  for (const row of markRows) {
    const studentKey = String(row.student_id);
    if (!studentMap.has(studentKey)) {
      studentMap.set(studentKey, {
        student_id: row.student_id,
        admission_no: row.admission_no,
        roll_number: row.roll_number,
        student_name: row.student_name,
        subjects: [],
      });
    }
    studentMap.get(studentKey).subjects.push({
      exam_subject_id: row.exam_subject_id,
      max_marks: Number(row.max_marks || 0),
      mark_id: row.mark_id,
      marks_obtained: row.marks_obtained == null ? null : Number(row.marks_obtained),
      is_absent: Boolean(row.is_absent),
      participation_marks: row.participation_marks == null ? null : Number(row.participation_marks),
      written_work_marks: row.written_work_marks == null ? null : Number(row.written_work_marks),
      project_work_marks: row.project_work_marks == null ? null : Number(row.project_work_marks),
      slip_test_marks: row.slip_test_marks == null ? null : Number(row.slip_test_marks),
    });
  }

  const normalizedPapers = papers.map((paper) => ({
    ...paper,
    max_marks: Number(paper.max_marks || 0),
    participation_max_marks: Number(paper.participation_max_marks || 10),
    written_work_max_marks: Number(paper.written_work_max_marks || 10),
    project_work_max_marks: Number(paper.project_work_max_marks || 10),
    slip_test_max_marks: Number(paper.slip_test_max_marks || 20),
  }));
  const students = [...studentMap.values()].map((student) => {
    const subjects = normalizeAssessmentSubjects(normalizedPapers, student.subjects);
    const totals = summarizeStudentMarks({ papers: normalizedPapers, subjects });
    return {
      ...student,
      subjects,
      total_obtained: totals.total_obtained,
      total_max: totals.total_max,
      percentage: totals.percentage,
      completed_subjects: totals.entered_subjects,
      attendance_percentage: attendanceByStudent.get(String(student.student_id)) ?? null,
    };
  });
  const rankingMethod = await getRequestedRankingMethod(req);
  const ranked = rankResultRows(
    students.filter((student) => student.percentage != null),
    rankingMethod,
  );
  const rankByStudent = new Map(ranked.map((student) => [String(student.student_id), student.rank]));
  const exportStudents = students.map((student) => ({
    ...student,
    rank: rankByStudent.get(String(student.student_id)) ?? null,
  }));
  const workbook = buildClassMarksWorkbook({
    schoolName: school?.name,
    teacherName: teacher?.teacher_name,
    exam,
    classSection,
    papers: normalizedPapers,
    students: exportStudents,
    rankingMethod,
  });
  const safeExamName = String(exam.name || 'exam').replace(/[^A-Za-z0-9_-]+/g, '-');
  const safeClassName = `${classSection.class_name}-${classSection.section_name}`.replace(/[^A-Za-z0-9_-]+/g, '-');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeExamName}-${safeClassName}-marks.xlsx"`);
  return res.send(workbook);
}));

/**
 * GET /results/accounts/marks-export/context
 * Exams available to the accounts department for a school-wide marks export.
 */
router.get('/accounts/marks-export/context', requireAuth, requireRole('accounts', 'admin', 'principal'), asyncHandler(async (req, res) => {
  const [exams, classSections, rankingMethod] = await Promise.all([
    sql`
      SELECT
        exam.id, exam.name, exam.exam_type, exam.academic_year_id,
        exam.start_date::text AS start_date, exam.end_date::text AS end_date,
        exam.status, exam.results_published,
        year.code AS academic_year,
        COUNT(DISTINCT paper.id)::int AS subject_papers,
        COUNT(DISTINCT paper.class_id)::int AS class_count,
        COUNT(DISTINCT class_section.id)::int AS section_count,
        ARRAY_AGG(DISTINCT paper.class_id) AS class_ids,
        COALESCE(ARRAY_AGG(DISTINCT class_section.id) FILTER (WHERE class_section.id IS NOT NULL), '{}') AS class_section_ids
      FROM exams exam
      JOIN academic_years year ON year.id = exam.academic_year_id
        AND year.school_id = ${req.schoolId}
        AND year.deleted_at IS NULL
      JOIN exam_subjects paper ON paper.exam_id = exam.id
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      LEFT JOIN class_sections class_section ON class_section.class_id = paper.class_id
        AND (paper.class_section_id IS NULL OR class_section.id = paper.class_section_id)
        AND class_section.academic_year_id = exam.academic_year_id
        AND class_section.school_id = ${req.schoolId}
        AND class_section.deleted_at IS NULL
      WHERE exam.school_id = ${req.schoolId}
        AND exam.deleted_at IS NULL
      GROUP BY exam.id, year.code
      ORDER BY exam.start_date DESC NULLS LAST, exam.created_at DESC
    `,
    sql`
      SELECT
        class_section.id, class_section.class_id, class_section.section_id,
        class_section.academic_year_id,
        class.name AS class_name, section.name AS section_name
      FROM class_sections class_section
      JOIN classes class ON class.id = class_section.class_id
        AND class.school_id = ${req.schoolId}
        AND class.deleted_at IS NULL
      JOIN sections section ON section.id = class_section.section_id
        AND section.school_id = ${req.schoolId}
        AND section.deleted_at IS NULL
      WHERE class_section.school_id = ${req.schoolId}
        AND class_section.deleted_at IS NULL
      ORDER BY class.name, section.name
    `,
    getSchoolRankingMethod(req.schoolId),
  ]);
  return sendSuccess(res, req.schoolId, {
    exams,
    class_sections: classSections,
    ranking_method: rankingMethod,
  });
}));

/**
 * GET /results/accounts/exams/:examId/marks/export
 * School-wide Excel workbook or printable assessment registers for every class-section.
 */
router.get('/accounts/exams/:examId/marks/export', requireAuth, requireRole('accounts', 'admin', 'principal'), asyncHandler(async (req, res) => {
  const { examId } = req.params;
  if (!UUID_RE.test(examId)) return res.status(400).json({ error: 'Invalid examId' });
  const classId = typeof req.query.class_id === 'string' ? req.query.class_id.trim() : '';
  const sectionId = typeof req.query.section_id === 'string' ? req.query.section_id.trim().toLowerCase() : '';
  const resultStatus = typeof req.query.result_status === 'string'
    ? req.query.result_status.trim().toLowerCase()
    : 'all';
  const format = req.query.format || 'xlsx';
  if (!['xlsx', 'print'].includes(format)) return res.status(400).json({ error: 'Invalid format' });
  const pdfOrder = format === 'print' ? req.query.pdf_order : undefined;
  const pdfLayout = format === 'print' ? req.query.pdf_layout : undefined;
  if (pdfOrder !== undefined && !SPECIAL_MARKS_PDF_ORDERS.includes(pdfOrder)) return res.status(400).json({ error: 'Invalid pdf_order' });
  if (pdfLayout !== undefined && !SPECIAL_MARKS_PDF_LAYOUTS.includes(pdfLayout)) return res.status(400).json({ error: 'Invalid pdf_layout' });
  const wantsClientPrint = format === 'print' && req.query.renderer === 'client';
  const marksMode = format === 'print' && !wantsClientPrint ? req.query.marks_mode ?? 'original' : 'original';
  if (!ASSESSMENT_PRINT_MARKS_MODES.includes(marksMode)) return res.status(400).json({ error: 'Invalid marks_mode' });
  if (classId && !UUID_RE.test(classId)) return res.status(400).json({ error: 'Invalid class_id' });
  if (sectionId && !UUID_RE.test(sectionId)) return res.status(400).json({ error: 'Invalid section_id' });
  if (!['all', 'pass', 'fail', 'absent', 'incomplete'].includes(resultStatus)) {
    return res.status(400).json({ error: 'Invalid result_status' });
  }

  const [[exam], classSections, papers, markRows, attendanceRows, [school]] = await Promise.all([
    sql`
      SELECT exam.id, exam.name, exam.exam_type, exam.academic_year_id, year.code AS academic_year
      FROM exams exam
      JOIN academic_years year ON year.id = exam.academic_year_id
        AND year.school_id = ${req.schoolId}
        AND year.deleted_at IS NULL
      WHERE exam.id = ${examId}
        AND exam.school_id = ${req.schoolId}
        AND exam.deleted_at IS NULL
      LIMIT 1
    `,
    sql`
      SELECT
        class_section.id, class_section.class_id, class_section.section_id, class_section.academic_year_id,
        class.name AS class_name, section.name AS section_name,
        year.code AS academic_year,
        COALESCE(NULLIF(teacher_person.display_name, ''), class_teacher.staff_code, '') AS teacher_name
      FROM exams exam
      JOIN academic_years year ON year.id = exam.academic_year_id
        AND year.school_id = ${req.schoolId}
        AND year.deleted_at IS NULL
      JOIN class_sections class_section ON class_section.academic_year_id = exam.academic_year_id
        AND class_section.school_id = ${req.schoolId}
        AND class_section.deleted_at IS NULL
      JOIN classes class ON class.id = class_section.class_id
        AND class.school_id = ${req.schoolId}
        AND class.deleted_at IS NULL
      JOIN sections section ON section.id = class_section.section_id
        AND section.school_id = ${req.schoolId}
        AND section.deleted_at IS NULL
      LEFT JOIN staff class_teacher ON class_teacher.id = class_section.class_teacher_id
        AND class_teacher.school_id = ${req.schoolId}
        AND class_teacher.deleted_at IS NULL
      LEFT JOIN persons teacher_person ON teacher_person.id = class_teacher.person_id
      WHERE exam.id = ${examId}
        AND exam.school_id = ${req.schoolId}
        AND exam.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM exam_subjects configured_paper
          WHERE configured_paper.exam_id = exam.id
            AND configured_paper.class_id = class_section.class_id
            AND (configured_paper.class_section_id IS NULL OR configured_paper.class_section_id = class_section.id)
            AND configured_paper.school_id = ${req.schoolId}
            AND configured_paper.deleted_at IS NULL
        )
        ${classId ? sql`AND class_section.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND (exam.exam_type = 'special' OR class_section.section_id = ${sectionId})` : sql``}
      ORDER BY class.name, section.name
    `,
    sql`
      SELECT
        paper.id AS exam_subject_id, paper.subject_id, paper.class_id, paper.class_section_id, paper.assessment_schema,
        paper.max_marks, paper.passing_marks,
        paper.participation_max_marks, paper.written_work_max_marks,
        paper.project_work_max_marks, paper.slip_test_max_marks,
        subject.name AS subject_name
      FROM exam_subjects paper
      JOIN subjects subject ON subject.id = paper.subject_id
        AND subject.school_id = ${req.schoolId}
        AND subject.deleted_at IS NULL
      WHERE paper.exam_id = ${examId}
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
        ${classId ? sql`AND paper.class_id = ${classId}` : sql``}
      ORDER BY subject.name
    `,
    sql`
      SELECT
        class_section.id AS class_section_id,
        student.id AS student_id, student.admission_no, enrollment.roll_number,
        person.display_name AS student_name,
        paper.id AS exam_subject_id, paper.max_marks, paper.passing_marks,
        mark.id AS mark_id, mark.marks_obtained, mark.is_absent,
        mark.participation_marks, mark.written_work_marks,
        mark.project_work_marks, mark.slip_test_marks
      FROM exams exam
      JOIN class_sections class_section ON class_section.academic_year_id = exam.academic_year_id
        AND class_section.school_id = ${req.schoolId}
        AND class_section.deleted_at IS NULL
      JOIN student_enrollments enrollment ON enrollment.class_section_id = class_section.id
        AND enrollment.academic_year_id = exam.academic_year_id
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      JOIN students student ON student.id = enrollment.student_id
        AND student.school_id = ${req.schoolId}
        AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND student.deleted_at IS NULL
      JOIN persons person ON person.id = student.person_id
      LEFT JOIN exam_subjects paper ON paper.exam_id = exam.id
        AND paper.class_id = class_section.class_id
        AND (paper.class_section_id = class_section.id OR (paper.class_section_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM exam_subjects es2
          WHERE es2.exam_id = exam.id
            AND es2.class_section_id = class_section.id
            AND es2.subject_id = paper.subject_id
            AND es2.school_id = ${req.schoolId}
            AND es2.deleted_at IS NULL
        )))
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
        AND mark.student_enrollment_id = enrollment.id
        AND mark.school_id = ${req.schoolId}
      WHERE exam.id = ${examId}
        AND exam.school_id = ${req.schoolId}
        AND exam.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM exam_subjects configured_paper
          WHERE configured_paper.exam_id = exam.id
            AND configured_paper.class_id = class_section.class_id
            AND (configured_paper.class_section_id IS NULL OR configured_paper.class_section_id = class_section.id)
            AND configured_paper.school_id = ${req.schoolId}
            AND configured_paper.deleted_at IS NULL
        )
        ${classId ? sql`AND class_section.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND (exam.exam_type = 'special' OR class_section.section_id = ${sectionId})` : sql``}
      ORDER BY class_section.id, enrollment.roll_number NULLS LAST, student.admission_no, person.display_name, paper.id
    `,
    sql`
      SELECT
        enrollment.class_section_id, enrollment.student_id,
        ROUND(
          100 * COALESCE(SUM(CASE
            WHEN attendance.status IN ('present', 'late') THEN 1
            WHEN attendance.status = 'half_day' THEN 0.5
            ELSE 0
          END), 0)::numeric / NULLIF(COUNT(attendance.id), 0),
          2
        ) AS attendance_percentage
      FROM exams exam
      JOIN student_enrollments enrollment ON enrollment.academic_year_id = exam.academic_year_id
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      LEFT JOIN daily_attendance attendance ON attendance.student_enrollment_id = enrollment.id
        AND attendance.school_id = ${req.schoolId}
        AND attendance.deleted_at IS NULL
      WHERE exam.id = ${examId}
        AND exam.school_id = ${req.schoolId}
        AND exam.deleted_at IS NULL
        ${classId ? sql`AND EXISTS (
          SELECT 1 FROM class_sections selected_class_section
          WHERE selected_class_section.id = enrollment.class_section_id
            AND selected_class_section.school_id = ${req.schoolId}
            AND selected_class_section.class_id = ${classId}
            AND selected_class_section.deleted_at IS NULL
        )` : sql``}
        ${sectionId ? sql`AND (exam.exam_type = 'special' OR EXISTS (
          SELECT 1 FROM class_sections selected_section
          WHERE selected_section.id = enrollment.class_section_id
            AND selected_section.school_id = ${req.schoolId}
            AND selected_section.section_id = ${sectionId}
            AND selected_section.deleted_at IS NULL
        ))` : sql``}
      GROUP BY enrollment.class_section_id, enrollment.student_id
    `,
    sql`SELECT name FROM schools WHERE id = ${req.schoolId} LIMIT 1`,
  ]);

  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const specialExam = exam.exam_type === 'special';
  const clientPrint = wantsClientPrint && !specialExam;
  const selectedSections = classSections.filter((section) => !sectionId || String(section.section_id) === sectionId);
  if (selectedSections.length === 0) return res.status(409).json({ error: 'No class sections match the selected filters' });
  const selectedSectionIds = new Set(selectedSections.map((section) => section.id));
  const selectedClassIds = new Set(selectedSections.map((section) => section.class_id));
  const cohortSections = specialExam ? classSections.filter((section) => selectedClassIds.has(section.class_id)) : selectedSections;

  const normalizedPapers = papers.map((paper) => ({
    ...paper,
    max_marks: Number(paper.max_marks || 0),
    participation_max_marks: Number(paper.participation_max_marks || 10),
    written_work_max_marks: Number(paper.written_work_max_marks || 10),
    project_work_max_marks: Number(paper.project_work_max_marks || 10),
    slip_test_max_marks: Number(paper.slip_test_max_marks || 20),
  }));
  const papersByClass = new Map();
  for (const paper of normalizedPapers) {
    const key = String(paper.class_id);
    if (!papersByClass.has(key)) papersByClass.set(key, []);
    papersByClass.get(key).push(paper);
  }
  const attendanceByStudent = new Map(attendanceRows.map((row) => [
    `${row.class_section_id}:${row.student_id}`,
    row.attendance_percentage,
  ]));
  const studentsBySection = new Map(cohortSections.map((section) => [String(section.id), new Map()]));
  for (const row of markRows) {
    const sectionStudents = studentsBySection.get(String(row.class_section_id));
    if (!sectionStudents) continue;
    const studentKey = String(row.student_id);
    if (!sectionStudents.has(studentKey)) {
      sectionStudents.set(studentKey, {
        student_id: row.student_id,
        admission_no: row.admission_no,
        roll_number: row.roll_number,
        student_name: row.student_name,
        subjects: [],
      });
    }
    if (row.exam_subject_id) {
      sectionStudents.get(studentKey).subjects.push({
        exam_subject_id: row.exam_subject_id,
        max_marks: Number(row.max_marks || 0),
        passing_marks: Number(row.passing_marks || 0),
        mark_id: row.mark_id,
        marks_obtained: row.marks_obtained == null ? null : Number(row.marks_obtained),
        is_absent: Boolean(row.is_absent),
        participation_marks: row.participation_marks == null ? null : Number(row.participation_marks),
        written_work_marks: row.written_work_marks == null ? null : Number(row.written_work_marks),
        project_work_marks: row.project_work_marks == null ? null : Number(row.project_work_marks),
        slip_test_marks: row.slip_test_marks == null ? null : Number(row.slip_test_marks),
      });
    }
  }

  const rankingMethod = await getRequestedRankingMethod(req);
  const rankedSections = cohortSections.map((classSection) => {
    let sectionPapers = selectEffectiveSectionPapers(
      papersByClass.get(String(classSection.class_id)) || [],
      classSection.id
    );
    if (clientPrint) {
      // Only raw saved rows and read-only configuration cross this boundary.
      // The frontend owns print rounding, totals, ranking and result filtering.
      return {
        classSection, teacherName: classSection.teacher_name, papers: sectionPapers,
        students: [...(studentsBySection.get(String(classSection.id)) || new Map()).values()].map((student) => ({
          ...student,
          attendance_percentage: attendanceByStudent.get(`${classSection.id}:${student.student_id}`) ?? null,
        })),
      };
    }
    if (format === 'print' && exam.exam_type === 'fa_results' && isSecondaryAssessmentClass(classSection)) {
      sectionPapers = resolveFormativePrintPapers(sectionPapers,
        [...(studentsBySection.get(String(classSection.id)) || new Map()).values()]);
    }
    const students = [...(studentsBySection.get(String(classSection.id)) || new Map()).values()].map((student) => {
      const subjects = assessmentPrintSubjects(sectionPapers, student.subjects, specialExam ? 'original' : marksMode);
      const totals = summarizeStudentMarks({ papers: sectionPapers, subjects });
      const classification = classifyMarksResult(sectionPapers, subjects);
      return {
        ...student,
        subjects,
        total_obtained: totals.total_obtained,
        total_max: totals.total_max,
        percentage: totals.percentage,
        completed_subjects: totals.entered_subjects,
        is_complete: totals.is_complete,
        ...classification,
        result_status: specialExam && !totals.is_complete ? 'Incomplete' : classification.result_status,
        attendance_percentage: attendanceByStudent.get(`${classSection.id}:${student.student_id}`) ?? null,
      };
    });
    const ranked = rankResultRows(students.filter((student) =>
      student.percentage != null && (!specialExam || student.is_complete)), rankingMethod);
    const rankByStudent = new Map(ranked.map((student) => [String(student.student_id), student.rank]));
    const rankedStudents = students.map((student) => ({
      ...student,
      rank: rankByStudent.get(String(student.student_id)) ?? null,
    }));
    return {
      classSection,
      teacherName: classSection.teacher_name,
      papers: sectionPapers,
      displayPapers: displayAssessmentPapers(sectionPapers, rankedStudents),
      students: rankedStudents,
    };
  });
  const completeClassRanks = new Map();
  if (specialExam) {
    // Include the full class cohort before limiting the sections and verdicts shown in the file.
    const cohorts = new Map();
    for (const { classSection, students } of rankedSections) {
      const classKey = classSection.class_id;
      if (!cohorts.has(classKey)) cohorts.set(classKey, []);
      for (const student of students) {
        if (student.rank == null) continue;
        const { student_id, admission_no, percentage, attendance_percentage } = student;
        cohorts.get(classKey).push({ student_id, admission_no, percentage, attendance_percentage, class_section_id: classSection.id });
      }
    }
    for (const cohort of cohorts.values()) {
      for (const row of rankResultRows(cohort, rankingMethod)) {
        completeClassRanks.set(`${row.class_section_id}:${row.student_id}`, row.rank);
      }
    }
  }
  const exportSections = rankedSections.filter(({ classSection }) => selectedSectionIds.has(classSection.id)).map((section) => {
    if (clientPrint || format === 'print' && usesSummativeMarksRegister(exam, section.classSection)) return section;
    const students = section.students.filter((student) => {
      if (resultStatus === 'all') return true;
      if (resultStatus === 'pass') return student.result_status === 'Pass';
      if (resultStatus === 'fail') return student.result_status.startsWith('Fail');
      if (resultStatus === 'absent') return student.has_absence;
      return student.result_status === 'Incomplete';
    });
    return { ...section, students: specialExam ? students.map((student) => ({
      ...student, complete_class_rank: completeClassRanks.get(`${section.classSection.id}:${student.student_id}`) ?? null,
    })) : students };
  });

  const selectedClass = selectedSections[0]?.class_name;
  const selectedSection = selectedSections.length === 1 ? selectedSections[0]?.section_name : null;
  const resultLabel = {
    all: 'All results', pass: 'Passed students', fail: 'Failed students',
    absent: 'Students absent in one or more subjects', incomplete: 'Incomplete mark entries',
  }[resultStatus];
  const filterLabel = [
    classId ? `Class: ${selectedClass}` : 'All classes',
    sectionId ? `Section: ${selectedSections[0]?.section_name || ''}` : 'All sections',
    `Result: ${resultLabel}`,
  ].join(' · ');

  if (format === 'print') {
    if (specialExam) {
      return sendSuccess(res, req.schoolId, buildSpecialMarksPrint({
        schoolName: school?.name, exam, sections: exportSections, pdfOrder, pdfLayout,
      }));
    }
    if (!['fa_results', 'sa_results'].includes(exam.exam_type)) {
      return res.status(400).json({ error: 'Print is available for formative, summative and Special Exams' });
    }
    let printSections = exportSections;
    let formativeRows = [];
    const summativeSections = exportSections.filter((section) => usesSummativeMarksRegister(exam, section.classSection));
    if (summativeSections.length) {
      try { summativeFormativeKeys(exam); } catch (error) { return res.status(400).json({ error: error.message }); }
      const sectionIds = summativeSections.map((section) => section.classSection.id);
      formativeRows = await sql`
        SELECT enrollment.class_section_id, enrollment.student_id,
          paper.subject_id, paper.id AS exam_subject_id, paper.max_marks, paper.assessment_schema,
          paper.participation_max_marks, paper.written_work_max_marks,
          paper.project_work_max_marks, paper.slip_test_max_marks,
          formative.name AS exam_name, formative.exam_type,
          mark.id AS mark_id, mark.marks_obtained, mark.is_absent,
          mark.participation_marks, mark.written_work_marks, mark.project_work_marks, mark.slip_test_marks
        FROM student_enrollments enrollment
        JOIN class_sections class_section ON class_section.id = enrollment.class_section_id
          AND class_section.school_id = ${req.schoolId} AND class_section.deleted_at IS NULL
        JOIN students student ON student.id = enrollment.student_id
          AND student.school_id = ${req.schoolId} AND student.deleted_at IS NULL
          AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        JOIN exams formative ON formative.academic_year_id = ${exam.academic_year_id}
          AND formative.school_id = ${req.schoolId} AND formative.exam_type = 'fa_results'
          AND formative.deleted_at IS NULL
        JOIN exam_subjects paper ON paper.exam_id = formative.id AND paper.class_id = class_section.class_id
          AND paper.school_id = ${req.schoolId} AND paper.deleted_at IS NULL
          AND (paper.class_section_id = class_section.id OR (paper.class_section_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM exam_subjects override_paper
            WHERE override_paper.exam_id = formative.id AND override_paper.subject_id = paper.subject_id
              AND override_paper.class_section_id = class_section.id
              AND override_paper.school_id = ${req.schoolId} AND override_paper.deleted_at IS NULL
          )))
        LEFT JOIN marks mark ON mark.exam_subject_id = paper.id AND mark.student_enrollment_id = enrollment.id
          AND mark.school_id = ${req.schoolId}
        WHERE enrollment.school_id = ${req.schoolId} AND enrollment.academic_year_id = ${exam.academic_year_id}
          AND enrollment.status = 'active' AND enrollment.deleted_at IS NULL
          AND enrollment.class_section_id = ANY(${sectionIds}::uuid[])
        ORDER BY formative.start_date DESC NULLS LAST, formative.created_at DESC, formative.id DESC
      `;
      try {
        if (!clientPrint) printSections = exportSections.map((section) => usesSummativeMarksRegister(exam, section.classSection)
          ? prepareSummativeMarksSection(section, exam, formativeRows, rankingMethod, resultStatus, marksMode) : section);
      } catch (error) { return res.status(409).json({ error: error.message }); }
    }
    if (clientPrint) {
      return sendSuccess(res, req.schoolId, {
        print_data_version: 1, schoolName: school?.name, exam,
        sections: exportSections, formativeRows, rankingMethod,
      });
    }
    return sendSuccess(res, req.schoolId, buildAssessmentMarksPrint({
      schoolName: school?.name,
      exam,
      sections: printSections,
      marksMode,
    }));
  }

  const workbook = buildSchoolMarksWorkbook({
    schoolName: school?.name,
    exam,
    sections: exportSections,
    rankingMethod,
    filterLabel,
  });
  const safeExamName = String(exam.name || 'exam').replace(/[^A-Za-z0-9_-]+/g, '-');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const scopeName = classId
    ? `${String(selectedClass || 'class').replace(/[^A-Za-z0-9_-]+/g, '-')}${sectionId && selectedSection ? `-${String(selectedSection).replace(/[^A-Za-z0-9_-]+/g, '-')}` : ''}`
    : 'all-classes';
  res.setHeader('Content-Disposition', `attachment; filename="${safeExamName}-${scopeName}-${resultStatus}-marks.xlsx"`);
  return res.send(workbook);
}));

/**
 * GET /results/progress-card-assistant/context
 * Class-teacher-only roster and exam context for physical progress-card work.
 */
router.get('/progress-card-assistant/context', requireAnyPermission(['results.view', 'marks.view']), asyncHandler(async (req, res) => {
  const context = await resolveProgressCardClassTeacher(req, res);
  if (!context) return;
  const { classSection } = context;
  const rankingMethod = await getSchoolRankingMethod(req.schoolId);

  if (!classSection) {
    return sendSuccess(res, req.schoolId, {
      class_section: null,
      students: [],
      exams: [],
      ranking_method: rankingMethod,
    });
  }

  const [students, exams] = await Promise.all([
    sql`
      SELECT
        student.id, student.admission_no, enrollment.roll_number,
        person.display_name, person.photo_url
      FROM student_enrollments enrollment
      JOIN students student ON student.id = enrollment.student_id
        AND student.school_id = ${req.schoolId}
        AND student.deleted_at IS NULL
        AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      JOIN persons person ON person.id = student.person_id
      WHERE enrollment.class_section_id = ${classSection.id}
        AND enrollment.school_id = ${req.schoolId}
        AND enrollment.status = 'active'
        AND enrollment.deleted_at IS NULL
      ORDER BY enrollment.roll_number NULLS LAST, student.admission_no, person.display_name
    `,
    sql`
      SELECT DISTINCT exam.id, exam.name, exam.exam_type, exam.start_date, exam.end_date,
        exam.results_published
      FROM exams exam
      JOIN exam_subjects paper ON paper.exam_id = exam.id
        AND paper.class_id = ${classSection.class_id}
        AND (paper.class_section_id IS NULL OR paper.class_section_id = ${classSection.id})
        AND paper.school_id = ${req.schoolId}
        AND paper.deleted_at IS NULL
      WHERE exam.school_id = ${req.schoolId}
        AND exam.academic_year_id = ${classSection.academic_year_id}
        AND exam.deleted_at IS NULL
      ORDER BY exam.start_date DESC NULLS LAST, exam.name DESC
    `,
  ]);

  return sendSuccess(res, req.schoolId, {
    class_section: {
      id: classSection.id,
      class_name: classSection.class_name,
      section_name: classSection.section_name,
      academic_year: classSection.academic_year,
    },
    students,
    exams,
    ranking_method: rankingMethod,
  });
}));

/**
 * GET /results/progress-card-assistant/student/:studentId?exam_id=...
 * Full subject-detail worksheet for one student in the class teacher's class.
 */
router.get('/progress-card-assistant/student/:studentId', requireAnyPermission(['results.view', 'marks.view']), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const examId = typeof req.query.exam_id === 'string' ? req.query.exam_id.trim() : '';
  if (!UUID_RE.test(studentId) || !UUID_RE.test(examId)) {
    return res.status(400).json({ error: 'Valid studentId and exam_id are required' });
  }

  const context = await resolveProgressCardClassTeacher(req, res);
  if (!context) return;
  const { classSection } = context;
  if (!classSection) {
    return res.status(403).json({ error: 'Only the assigned class teacher can use this assistant' });
  }

  const [student] = await sql`
    SELECT
      student.id, student.admission_no, enrollment.id AS enrollment_id,
      enrollment.roll_number, person.display_name, person.photo_url
    FROM student_enrollments enrollment
    JOIN students student ON student.id = enrollment.student_id
      AND student.school_id = ${req.schoolId}
      AND student.deleted_at IS NULL
      AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    JOIN persons person ON person.id = student.person_id
    WHERE student.id = ${studentId}
      AND enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
    LIMIT 1
  `;
  if (!student) return res.status(404).json({ error: 'Student not found in your class' });

  const [exam] = await sql`
    SELECT id, name, exam_type, start_date, end_date, results_published
    FROM exams
    WHERE id = ${examId}
      AND school_id = ${req.schoolId}
      AND academic_year_id = ${classSection.academic_year_id}
      AND deleted_at IS NULL
    LIMIT 1
  `;
  if (!exam) return res.status(404).json({ error: 'Exam not found for this academic year' });

  const rawSubjects = await sql`
    SELECT
      subject.id AS subject_id, subject.name AS subject_name,
      paper.id AS exam_subject_id, paper.assessment_schema, paper.max_marks, paper.consolidated_max_marks,
      paper.participation_max_marks, paper.written_work_max_marks,
      paper.project_work_max_marks, paper.slip_test_max_marks,
      mark.id AS mark_id, mark.marks_obtained, mark.consolidated_marks_obtained,
      mark.participation_marks, mark.written_work_marks,
      mark.project_work_marks, mark.slip_test_marks, mark.is_absent
    FROM exam_subjects paper
    JOIN subjects subject ON subject.id = paper.subject_id AND subject.school_id = ${req.schoolId}
    LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
      AND mark.student_enrollment_id = ${student.enrollment_id}
      AND mark.school_id = ${req.schoolId}
    WHERE paper.exam_id = ${exam.id}
      AND paper.class_id = ${classSection.class_id}
      AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects es2
        WHERE es2.exam_id = ${exam.id}
          AND es2.class_section_id = ${classSection.id}
          AND es2.subject_id = paper.subject_id
          AND es2.school_id = ${req.schoolId}
          AND es2.deleted_at IS NULL
      )))
      AND paper.school_id = ${req.schoolId}
      AND paper.deleted_at IS NULL
    ORDER BY subject.name
  `;

  const numberOrNull = (value) => value == null ? null : Number(value);
  const enteredRawSubjects = filterEnteredProgressReportSubjects(rawSubjects);
  const subjects = enteredRawSubjects.map((subject) => {
    const obtained = subjectObtained(subject);
    const maximum = Number(subject.max_marks || 0);
    const componentMaximums = componentMaximumsFromRow(subject);
    return {
      ...subject,
      max_marks: maximum,
      marks_obtained: obtained,
      consolidated_max_marks: Number(subject.consolidated_max_marks || 25),
      consolidated_marks_obtained: numberOrNull(subject.consolidated_marks_obtained),
      participation_marks: numberOrNull(subject.participation_marks),
      written_work_marks: numberOrNull(subject.written_work_marks),
      project_work_marks: numberOrNull(subject.project_work_marks),
      slip_test_marks: numberOrNull(subject.slip_test_marks),
      component_maximums: componentMaximums,
      component_total: subject.mark_id && subject.assessment_schema === 'component' ? (subject.is_absent ? 0 : obtained) : null,
      weightage_20: subject.mark_id && subject.assessment_schema === 'component'
        && (subject.is_absent || obtained != null) ? componentWeightage20(subject.is_absent ? 0 : obtained, componentMaximums)
        : null,
      percentage: subject.mark_id
        ? subjectPercentage(subject.is_absent ? 0 : obtained, maximum)
        : null,
      entry_status: subject.is_absent ? 'absent' : subject.mark_id && obtained != null ? 'complete' : 'missing',
    };
  });

  // Raw paper rows, aggregated in JavaScript by the shared marks service so the
  // rank a student sees is derived from the same percentage the report shows.
  const cohortRows = await sql`
    SELECT
      enrolled_student.id AS student_id, enrolled_student.admission_no,
      paper.id AS exam_subject_id, paper.max_marks, paper.assessment_schema,
      mark.id AS mark_id, mark.marks_obtained, mark.is_absent,
      mark.participation_marks, mark.written_work_marks, mark.project_work_marks, mark.slip_test_marks
    FROM student_enrollments enrollment
    JOIN students enrolled_student ON enrolled_student.id = enrollment.student_id
      AND enrolled_student.school_id = ${req.schoolId}
      AND enrolled_student.deleted_at IS NULL
      AND enrolled_student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    CROSS JOIN exam_subjects paper
    LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
      AND mark.student_enrollment_id = enrollment.id
      AND mark.school_id = ${req.schoolId}
    WHERE enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
      AND paper.exam_id = ${exam.id}
      AND paper.class_id = ${classSection.class_id}
      AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects es2
        WHERE es2.exam_id = ${exam.id}
          AND es2.class_section_id = ${classSection.id}
          AND es2.subject_id = paper.subject_id
          AND es2.school_id = ${req.schoolId}
          AND es2.deleted_at IS NULL
      )))
      AND paper.school_id = ${req.schoolId}
      AND paper.deleted_at IS NULL
  `;
  const cohortByStudent = new Map();
  for (const row of cohortRows) {
    const studentKey = String(row.student_id);
    if (!cohortByStudent.has(studentKey)) {
      cohortByStudent.set(studentKey, {
        student_id: row.student_id,
        admission_no: row.admission_no,
        subjects: [],
      });
    }
    cohortByStudent.get(studentKey).subjects.push(row);
  }
  const cohort = [...cohortByStudent.values()].map((entry) => {
    const totals = summarizeStudentMarks({ papers: rawSubjects, subjects: entry.subjects });
    return {
      student_id: entry.student_id,
      admission_no: entry.admission_no,
      total_obtained: totals.total_obtained,
      total_max: totals.total_max,
      percentage: totals.percentage,
    };
  });

  const attendanceRows = await sql`
    SELECT
      enrollment.student_id,
      COUNT(daily.id)::int AS working_days,
      COALESCE(SUM(CASE
        WHEN daily.status IN ('present', 'late') THEN 1
        WHEN daily.status = 'half_day' THEN 0.5
        ELSE 0
      END), 0)::float AS days_present,
      ROUND(
        100 * COALESCE(SUM(CASE
          WHEN daily.status IN ('present', 'late') THEN 1
          WHEN daily.status = 'half_day' THEN 0.5
          ELSE 0
        END), 0)::numeric / NULLIF(COUNT(daily.id), 0),
        2
      ) AS attendance_percentage
    FROM student_enrollments enrollment
    JOIN academic_years year ON year.id = enrollment.academic_year_id
      AND year.id = ${classSection.academic_year_id}
      AND year.school_id = ${req.schoolId}
      AND year.deleted_at IS NULL
    LEFT JOIN daily_attendance daily ON daily.student_enrollment_id = enrollment.id
      AND daily.school_id = ${req.schoolId}
      AND daily.attendance_date BETWEEN year.start_date AND year.end_date
      AND daily.deleted_at IS NULL
    WHERE enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
    GROUP BY enrollment.student_id
  `;
  const monthlyAttendanceRows = await sql`
    SELECT
      TO_CHAR(DATE_TRUNC('month', daily.attendance_date), 'YYYY-MM') AS month,
      TO_CHAR(DATE_TRUNC('month', daily.attendance_date), 'FMMonth YYYY') AS month_label,
      COUNT(daily.id)::int AS working_days,
      COALESCE(SUM(CASE
        WHEN daily.status IN ('present', 'late') THEN 1
        WHEN daily.status = 'half_day' THEN 0.5
        ELSE 0
      END), 0)::float AS days_present,
      ROUND(
        100 * COALESCE(SUM(CASE
          WHEN daily.status IN ('present', 'late') THEN 1
          WHEN daily.status = 'half_day' THEN 0.5
          ELSE 0
        END), 0)::numeric / NULLIF(COUNT(daily.id), 0),
        2
      ) AS percentage
    FROM daily_attendance daily
    JOIN academic_years year ON year.id = ${classSection.academic_year_id}
      AND year.school_id = ${req.schoolId}
      AND year.deleted_at IS NULL
    WHERE daily.student_enrollment_id = ${student.enrollment_id}
      AND daily.school_id = ${req.schoolId}
      AND daily.attendance_date BETWEEN year.start_date AND year.end_date
      AND daily.deleted_at IS NULL
    GROUP BY DATE_TRUNC('month', daily.attendance_date)
    ORDER BY DATE_TRUNC('month', daily.attendance_date)
  `;
  const attendanceByStudent = new Map(attendanceRows.map((row) => [String(row.student_id), row]));
  const rankingMethod = await getRequestedRankingMethod(req);
  const rankedCohort = rankResultRows(cohort.map((row) => ({
    ...row,
    attendance_percentage: attendanceByStudent.get(String(row.student_id))?.attendance_percentage ?? null,
  })), rankingMethod);
  const rankedStudent = rankedCohort.find((row) => String(row.student_id) === String(student.id));
  const attendance = attendanceByStudent.get(String(student.id)) || {
    working_days: 0,
    days_present: 0,
    attendance_percentage: null,
  };

  const totals = summarizeStudentMarks({ papers: rawSubjects, subjects });

  return sendSuccess(res, req.schoolId, {
    class_section: {
      id: classSection.id,
      class_name: classSection.class_name,
      section_name: classSection.section_name,
      academic_year: classSection.academic_year,
    },
    student,
    exam,
    subjects,
    summary: {
      total_obtained: totals.total_obtained ?? 0,
      total_max: totals.total_max,
      exam_total_max: totals.exam_total_max,
      percentage: totals.percentage ?? 0,
      rank: rankedStudent?.rank ?? null,
      subject_count: totals.subject_count,
      completed_subjects: totals.entered_subjects,
      missing_subjects: totals.missing_subjects,
      unassessable_subjects: totals.unassessable_subjects,
      is_complete: totals.is_complete,
      ranking_method: rankingMethod,
    },
    attendance: {
      working_days: Number(attendance.working_days || 0),
      days_present: Number(attendance.days_present || 0),
      percentage: numberOrNull(attendance.attendance_percentage),
      monthly: monthlyAttendanceRows.map((month) => ({
        month: month.month,
        month_label: month.month_label,
        working_days: Number(month.working_days || 0),
        days_present: Number(month.days_present || 0),
        percentage: numberOrNull(month.percentage),
      })),
    },
  });
}));

/**
 * GET /results/progress-card-assistant/student/:studentId/final-calculations
 * Uploaded FA results plus derived Summative-I, Summative-II and Annual results.
 */
router.get('/progress-card-assistant/student/:studentId/final-calculations', requireAnyPermission(['results.view', 'marks.view']), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  if (!UUID_RE.test(studentId)) return res.status(400).json({ error: 'Invalid studentId' });

  const context = await resolveProgressCardClassTeacher(req, res);
  if (!context) return;
  const { classSection } = context;
  if (!classSection) {
    return res.status(403).json({ error: 'Only the assigned class teacher can use this assistant' });
  }

  const rows = await sql`
    SELECT
      student.id AS student_id, student.admission_no, enrollment.roll_number,
      person.display_name, person.photo_url,
      subject.id AS subject_id, subject.name AS subject_name,
      exam.id AS exam_id, exam.name AS exam_name, exam.exam_type,
      exam.start_date, paper.max_marks,
      mark.id AS mark_id, mark.marks_obtained, mark.is_absent
    FROM student_enrollments enrollment
    JOIN students student ON student.id = enrollment.student_id
      AND student.school_id = ${req.schoolId}
      AND student.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      AND student.deleted_at IS NULL
    JOIN persons person ON person.id = student.person_id
    JOIN exams exam ON exam.school_id = ${req.schoolId}
      AND exam.academic_year_id = ${classSection.academic_year_id}
      AND exam.exam_type IN ('fa_results', 'sa_results')
      AND exam.deleted_at IS NULL
    JOIN exam_subjects paper ON paper.exam_id = exam.id
      AND COALESCE(paper.is_exam_only, FALSE) = FALSE
      AND paper.class_id = ${classSection.class_id}
      AND (paper.class_section_id = ${classSection.id} OR (paper.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects es2
        WHERE es2.exam_id = exam.id
          AND es2.class_section_id = ${classSection.id}
          AND es2.subject_id = paper.subject_id
          AND es2.school_id = ${req.schoolId}
          AND es2.deleted_at IS NULL
      )))
      AND paper.school_id = ${req.schoolId}
      AND paper.deleted_at IS NULL
    JOIN subjects subject ON subject.id = paper.subject_id
      AND subject.school_id = ${req.schoolId}
      AND subject.deleted_at IS NULL
    LEFT JOIN marks mark ON mark.exam_subject_id = paper.id
      AND mark.student_enrollment_id = enrollment.id
      AND mark.school_id = ${req.schoolId}
    WHERE enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
    ORDER BY exam.start_date DESC NULLS LAST, exam.created_at DESC, subject.name
  `;

  const studentMap = new Map();
  for (const row of rows) {
    const sourceKey = canonicalFinalSourceKey(row.exam_type, row.exam_name);
    if (!sourceKey) continue;
    const studentKey = String(row.student_id);
    if (!studentMap.has(studentKey)) {
      studentMap.set(studentKey, {
        student: {
          id: row.student_id,
          admission_no: row.admission_no,
          roll_number: row.roll_number,
          display_name: row.display_name,
          photo_url: row.photo_url,
        },
        subjects: new Map(),
      });
    }
    const studentEntry = studentMap.get(studentKey);
    const subjectKey = String(row.subject_id);
    if (!studentEntry.subjects.has(subjectKey)) {
      studentEntry.subjects.set(subjectKey, {
        subject_id: row.subject_id,
        subject_name: row.subject_name,
        sources: {},
      });
    }
    const subjectEntry = studentEntry.subjects.get(subjectKey);
    // Rows are newest first. Keep the latest configured exam for each canonical source.
    if (!(sourceKey in subjectEntry.sources)) {
      subjectEntry.sources[sourceKey] = !row.mark_id || (row.marks_obtained == null && !row.is_absent)
        ? { status: 'missing', score: null, maximum: Number(row.max_marks || 0) }
        : row.is_absent
          ? { status: 'absent', score: 0, maximum: Number(row.max_marks || 0) }
          : {
            status: 'graded',
            score: Number(row.marks_obtained),
            maximum: Number(row.max_marks || 0),
          };
    }
  }

  const selectedEntry = studentMap.get(String(studentId));
  if (!selectedEntry) return res.status(404).json({ error: 'Student or formative/summative papers not found in your class' });

  const calculateStudentSubjects = (entry) => [...entry.subjects.values()]
    .map((subject) => {
      const calculated = calculateFinalSubjectResult(subject.sources);
      const sourceMarks = Object.fromEntries(
        ['fa1', 'fa2', 'fa3', 'fa4', 'sa1', 'sa2'].map((key) => {
          const source = subject.sources[key] || { status: 'missing', score: null, maximum: null };
          return [key, {
            ...source,
            contribution: key.startsWith('fa')
              ? weightedContribution(source, 20)
              : weightedContribution(source, 80),
          }];
        }),
      );
      return { ...subject, sources: sourceMarks, ...calculated };
    })
    .sort((a, b) => a.subject_name.localeCompare(b.subject_name));

  const calculatedCohort = [...studentMap.values()].map((entry) => {
    const subjects = calculateStudentSubjects(entry);
    return {
      ...entry.student,
      subjects,
      summaries: {
        fa1: summarizeFormativeSubjects(subjects, 'fa1', 'FA-1'),
        fa2: summarizeFormativeSubjects(subjects, 'fa2', 'FA-2'),
        fa3: summarizeFormativeSubjects(subjects, 'fa3', 'FA-3'),
        fa4: summarizeFormativeSubjects(subjects, 'fa4', 'FA-4'),
        summative_1: summarizeCalculatedSubjects(subjects, 'summative_1'),
        summative_2: summarizeCalculatedSubjects(subjects, 'summative_2'),
        annual: summarizeCalculatedSubjects(subjects, 'annual'),
      },
    };
  });

  const attendanceRows = await sql`
    SELECT
      enrollment.student_id,
      ROUND(
        100 * COALESCE(SUM(CASE
          WHEN attendance.status IN ('present', 'late') THEN 1
          WHEN attendance.status = 'half_day' THEN 0.5
          ELSE 0
        END), 0)::numeric / NULLIF(COUNT(attendance.id), 0),
        2
      ) AS attendance_percentage
    FROM student_enrollments enrollment
    LEFT JOIN daily_attendance attendance ON attendance.student_enrollment_id = enrollment.id
      AND attendance.school_id = ${req.schoolId}
      AND attendance.deleted_at IS NULL
    WHERE enrollment.class_section_id = ${classSection.id}
      AND enrollment.school_id = ${req.schoolId}
      AND enrollment.status = 'active'
      AND enrollment.deleted_at IS NULL
    GROUP BY enrollment.student_id
  `;
  const attendanceByStudent = new Map(
    attendanceRows.map((row) => [String(row.student_id), row.attendance_percentage]),
  );
  const rankingMethod = await getRequestedRankingMethod(req);
  const periods = ['fa1', 'fa2', 'fa3', 'fa4', 'summative_1', 'summative_2', 'annual'];
  const ranksByPeriod = Object.fromEntries(periods.map((period) => {
    const rankable = calculatedCohort.flatMap((entry) => {
      const summary = entry.summaries[period];
      if (summary.status !== 'complete' || summary.percentage == null) return [];
      return [{
        student_id: entry.id,
        admission_no: entry.admission_no,
        percentage: summary.percentage,
        attendance_percentage: attendanceByStudent.get(String(entry.id)) ?? null,
      }];
    });
    return [period, new Map(
      rankResultRows(rankable, rankingMethod).map((entry) => [String(entry.student_id), entry.rank]),
    )];
  }));

  const selectedCalculated = calculatedCohort.find((entry) => String(entry.id) === String(studentId));
  for (const period of periods) {
    selectedCalculated.summaries[period].rank = ranksByPeriod[period].get(String(studentId)) ?? null;
  }

  return sendSuccess(res, req.schoolId, {
    class_section: {
      id: classSection.id,
      class_name: classSection.class_name,
      section_name: classSection.section_name,
      academic_year: classSection.academic_year,
    },
    student: selectedCalculated,
    ranking_method: rankingMethod,
    formulas: {
      fa1: 'Direct uploaded FA-1 marks',
      fa2: 'Direct uploaded FA-2 marks',
      fa3: 'Direct uploaded FA-3 marks',
      fa4: 'Direct uploaded FA-4 marks',
      summative_1: '20% × average(FA-1, FA-2) + 80% × SA-1 exam',
      summative_2: '20% × average(FA-3, FA-4) + 80% × SA-2 exam',
      annual: '20% × average(FA-1…FA-4) + 80% × average(SA-1, SA-2)',
    },
  });
}));

/**
 * GET /results/generate
 * Generate progress report data for a class/exam
 */
router.get('/generate', requirePermission('results.generate'), asyncHandler(async (req, res) => {
  const { exam_id, class_section_id } = req.query;

  if (!exam_id || !class_section_id) {
    return res.status(400).json({ error: 'exam_id and class_section_id are required' });
  }

  // RES6 FIX: Add school_id filter to exam and class section lookups
  const [exam] = await sql`SELECT name, exam_type FROM exams WHERE id = ${exam_id} AND school_id = ${req.schoolId}`;
  const [classSection] = await sql`
    SELECT cs.class_id, c.name as class_name, s.name as section_name
    FROM class_sections cs
    JOIN classes c ON cs.class_id = c.id
    JOIN sections s ON cs.section_id = s.id
    WHERE cs.id = ${class_section_id}
      AND cs.school_id = ${req.schoolId}
      AND c.school_id = ${req.schoolId}
      AND s.school_id = ${req.schoolId}
  `;
  if (!exam || !classSection) {
    return res.status(404).json({ error: 'Exam or class section not found' });
  }

  // Get all students with their results
  const results = await sql`
    SELECT 
      st.id as student_id, st.admission_no,
      p.display_name as student_name,
      COALESCE(
        json_agg(json_build_object(
          'subject', sub.name,
          'marks_obtained', m.marks_obtained,
          'is_absent', m.is_absent,
          'remarks', m.remarks,
          'max_marks', es.max_marks
        ) ORDER BY sub.name) FILTER (WHERE m.id IS NOT NULL),
        '[]'::json
      ) as subjects,
      COALESCE(
        SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END)
          FILTER (WHERE m.id IS NOT NULL),
        0
      ) as total_obtained,
      COALESCE(SUM(es.max_marks) FILTER (WHERE m.id IS NOT NULL), 0) as total_max,
      ROUND(
        COALESCE(
          SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END)
            FILTER (WHERE m.id IS NOT NULL),
          0
        )::numeric
        / NULLIF(SUM(es.max_marks) FILTER (WHERE m.id IS NOT NULL), 0) * 100,
        2
      ) as percentage
    FROM student_enrollments se
    JOIN students st ON se.student_id = st.id
    JOIN persons p ON st.person_id = p.id
    LEFT JOIN exam_subjects es ON es.exam_id = ${exam_id}
      AND es.class_id = ${classSection?.class_id}
      AND (es.class_section_id = ${class_section_id} OR (es.class_section_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM exam_subjects es2
        WHERE es2.exam_id = ${exam_id}
          AND es2.class_section_id = ${class_section_id}
          AND es2.subject_id = es.subject_id
          AND es2.school_id = ${req.schoolId}
          AND es2.deleted_at IS NULL
      )))
      AND es.school_id = ${req.schoolId}
      AND es.deleted_at IS NULL
    LEFT JOIN subjects sub ON es.subject_id = sub.id
    LEFT JOIN marks m ON m.student_enrollment_id = se.id
      AND m.exam_subject_id = es.id
      AND m.school_id = ${req.schoolId}
    WHERE se.class_section_id = ${class_section_id}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
      AND st.deleted_at IS NULL
      AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      AND st.school_id = ${req.schoolId}
    GROUP BY st.id, st.admission_no, p.display_name
  `;

  const attendanceRows = await sql`
    SELECT
      se.student_id,
      ROUND(
        (
          COUNT(da.id) FILTER (WHERE da.status IN ('present', 'late'))
          + 0.5 * COUNT(da.id) FILTER (WHERE da.status = 'half_day')
        )::numeric / NULLIF(COUNT(da.id), 0) * 100,
        2
      ) AS attendance_percentage
    FROM student_enrollments se
    LEFT JOIN daily_attendance da
      ON da.student_enrollment_id = se.id
     AND da.school_id = ${req.schoolId}
     AND da.deleted_at IS NULL
    WHERE se.class_section_id = ${class_section_id}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
    GROUP BY se.student_id
  `;
  const attendanceByStudent = new Map(
    attendanceRows.map((row) => [String(row.student_id), row.attendance_percentage]),
  );
  const [rankingSetting] = await sql`
    SELECT value
    FROM school_settings
    WHERE school_id = ${req.schoolId} AND key = 'result_ranking_method'
    LIMIT 1
  `;
  const rankingMethod = normalizeResultRankingMethod(rankingSetting?.value);
  const rankedResults = rankResultRows(
    results.map((result) => ({
      ...result,
      attendance_percentage: attendanceByStudent.get(String(result.student_id)) ?? null,
    })),
    rankingMethod,
  );

  return sendSuccess(res, req.schoolId, {
    exam: exam?.name,
    exam_type: exam?.exam_type,
    class: classSection?.class_name,
    section: classSection?.section_name,
    ranking_method: rankingMethod,
    total_students: rankedResults.length,
    results: rankedResults
  });
}));

/**
 * GET /results/summary/student/:studentId
 * Get summary of exam results for a student, grouped by exam type
 * Used for the main Results screen cards
 */
router.get('/summary/student/:studentId', requirePermission('results.view'), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { academic_year_id } = req.query;
  const resultVisibility = () => canPreviewUnpublishedResults(req)
    ? sql``
    : familyResultVisibility();

  // Query to get counts and latest info for each exam type
  // Only includes exams where the student has at least one mark entry
  const summary = await sql`
    SELECT 
      e.exam_type,
      COUNT(DISTINCT e.id) as exam_count,
      MAX(e.start_date) as last_exam_date
    FROM marks m
    JOIN exam_subjects es ON m.exam_subject_id = es.id
    JOIN exams e ON es.exam_id = e.id
    JOIN student_enrollments se ON m.student_enrollment_id = se.id
    WHERE se.student_id = ${studentId}
      AND e.school_id = ${req.schoolId}
      AND es.school_id = ${req.schoolId}
      AND m.school_id = ${req.schoolId}
      ${resultVisibility()}
      ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
    GROUP BY e.exam_type
    ORDER BY MAX(e.start_date) DESC
  `;

  return sendSuccess(res, req.schoolId, summary);
}));

/**
 * GET /results/list/student/:studentId
 * Get list of exams for a specific type
 */
router.get('/list/student/:studentId', requirePermission('results.view'), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { exam_type, academic_year_id, page, limit } = req.query;

  if (!exam_type) {
    return res.status(400).json({ error: 'exam_type is required' });
  }

  const usePaging = page !== undefined || limit !== undefined;
  const lim = Math.min(parseInt(limit, 10) || 15, 50);
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const offset = (pg - 1) * lim;
  const resultVisibility = () => canPreviewUnpublishedResults(req)
    ? sql``
    : familyResultVisibility();

  const exams = usePaging
    ? await sql`
    SELECT 
      e.id, e.name, e.name_te, e.exam_type, e.start_date, e.end_date, e.status,
      ay.code as academic_year,
      COUNT(DISTINCT es.subject_id) as subjects_count,
      SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) as total_obtained,
      SUM(es.max_marks) as total_max,
      ROUND(CAST(SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) AS NUMERIC) / NULLIF(SUM(es.max_marks), 0) * 100, 2) as percentage
    FROM marks m
    JOIN exam_subjects es ON m.exam_subject_id = es.id
    JOIN exams e ON es.exam_id = e.id
    JOIN academic_years ay ON e.academic_year_id = ay.id
    JOIN student_enrollments se ON m.student_enrollment_id = se.id
    WHERE se.student_id = ${studentId}
      AND e.exam_type = ${exam_type}
      AND e.school_id = ${req.schoolId}
      AND es.school_id = ${req.schoolId}
      AND m.school_id = ${req.schoolId}
      ${resultVisibility()}
      ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
    GROUP BY e.id, e.name, e.exam_type, e.start_date, e.end_date, e.status, ay.code
    ORDER BY e.start_date DESC
    LIMIT ${lim} OFFSET ${offset}
  `
    : await sql`
    SELECT 
      e.id, e.name, e.name_te, e.exam_type, e.start_date, e.end_date, e.status,
      ay.code as academic_year,
      COUNT(DISTINCT es.subject_id) as subjects_count,
      SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) as total_obtained,
      SUM(es.max_marks) as total_max,
      ROUND(CAST(SUM(CASE WHEN m.is_absent THEN 0 ELSE m.marks_obtained END) AS NUMERIC) / NULLIF(SUM(es.max_marks), 0) * 100, 2) as percentage
    FROM marks m
    JOIN exam_subjects es ON m.exam_subject_id = es.id
    JOIN exams e ON es.exam_id = e.id
    JOIN academic_years ay ON e.academic_year_id = ay.id
    JOIN student_enrollments se ON m.student_enrollment_id = se.id
    WHERE se.student_id = ${studentId}
      AND e.exam_type = ${exam_type}
      AND e.school_id = ${req.schoolId}
      AND es.school_id = ${req.schoolId}
      AND m.school_id = ${req.schoolId}
      ${resultVisibility()}
      ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
    GROUP BY e.id, e.name, e.exam_type, e.start_date, e.end_date, e.status, ay.code
    ORDER BY e.start_date DESC
  `;

  if (usePaging) {
    const [countRow] = await sql`
      SELECT count(DISTINCT e.id)::int as total
      FROM marks m
      JOIN exam_subjects es ON m.exam_subject_id = es.id
      JOIN exams e ON es.exam_id = e.id
      JOIN student_enrollments se ON m.student_enrollment_id = se.id
      WHERE se.student_id = ${studentId}
        AND e.exam_type = ${exam_type}
        AND e.school_id = ${req.schoolId}
        AND es.school_id = ${req.schoolId}
        AND m.school_id = ${req.schoolId}
        ${resultVisibility()}
        ${academic_year_id ? sql`AND e.academic_year_id = ${academic_year_id}` : sql``}
    `;
    return sendSuccess(res, req.schoolId, {
      records: exams,
      meta: {
        total: countRow.total,
        page: pg,
        limit: lim,
        total_pages: Math.ceil(countRow.total / lim) || 1,
      },
    });
  }

  return sendSuccess(res, req.schoolId, exams);
}));

/**
 * GET /results/marks
 * Fetch existing marks for a specific exam/subject/class
 * Used to pre-fill the marks entry form
 */
router.get('/marks', requirePermission('marks.view'), asyncHandler(async (req, res) => {
  const { class_section_id, exam_category, sub_exam, subject_id } = req.query;

  if (!class_section_id || !exam_category || !sub_exam || !subject_id) {
    return res.status(400).json({
      error: 'Missing required query params: class_section_id, exam_category, sub_exam, subject_id'
    });
  }

  // 1. Resolve Class Section info (B2: school_id scoped)
  const [classSection] = await sql`
    SELECT cs.class_id, cs.academic_year_id 
    FROM class_sections cs 
    WHERE cs.id = ${class_section_id} AND cs.school_id = ${req.schoolId}
  `;

  if (!classSection) {
    return res.status(404).json({ error: 'Class section not found' });
  }

  const { class_id, academic_year_id } = classSection;

  const examOnlyRead = await loadLegacyExamOnlyMarks(sql, {
    schoolId: req.schoolId,
    classSection: { id: class_section_id, class_id, academic_year_id },
    examCategory: exam_category,
    subExam: sub_exam,
    subjectId: subject_id,
    user: req.user,
  });
  if (examOnlyRead && examOnlyRead.status && examOnlyRead.status !== 200) {
    return res.status(examOnlyRead.status).json(examOnlyRead.body);
  }

  const attendance = await sql`
    SELECT
      se.student_id,
      ROUND(
        (
          COUNT(da.id) FILTER (WHERE da.status IN ('present', 'late'))
          + 0.5 * COUNT(da.id) FILTER (WHERE da.status = 'half_day')
        )::numeric / NULLIF(COUNT(da.id), 0) * 100,
        2
      ) AS attendance_percentage
    FROM student_enrollments se
    JOIN students st ON st.id = se.student_id
      AND st.school_id = ${req.schoolId}
      AND st.deleted_at IS NULL
      AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    LEFT JOIN daily_attendance da
      ON da.student_enrollment_id = se.id
     AND da.school_id = ${req.schoolId}
     AND da.deleted_at IS NULL
    WHERE se.class_section_id = ${class_section_id}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
    GROUP BY se.student_id
  `;

  if (examOnlyRead?.paper) {
    return sendSuccess(res, req.schoolId, {
      marks: examOnlyRead.marks,
      attendance,
      max_marks: examOnlyRead.maxMarks,
      consolidated_max_marks: examOnlyRead.maxMarks,
      assessment_schema: 'consolidated',
      component_maximums: parseComponentMaximums(),
    });
  }

  // 2. Find Exam (B2: school_id scoped)
  const [exam] = await sql`
    SELECT id
    FROM exams
    WHERE academic_year_id = ${academic_year_id}
      AND exam_type = ${exam_category}
      AND name = ${sub_exam}
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
    LIMIT 1
  `;

  if (!exam) {
    const defaultMaximum = exam_category === 'sa_results' ? 80 : 25;
    return sendSuccess(res, req.schoolId, {
      marks: [],
      attendance,
      max_marks: defaultMaximum,
      consolidated_max_marks: defaultMaximum,
      assessment_schema: 'consolidated',
      component_maximums: parseComponentMaximums(),
    });
  }

  // 3. Find Exam Subject (B2: school_id scoped)
  const [examSubject] = await sql`
    SELECT id, max_marks, assessment_schema, consolidated_max_marks,
      participation_max_marks, written_work_max_marks,
      project_work_max_marks, slip_test_max_marks
    FROM exam_subjects
    WHERE exam_id = ${exam.id}
      AND subject_id = ${subject_id}
      AND class_id = ${class_id}
      AND (class_section_id = ${class_section_id} OR class_section_id IS NULL)
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
    ORDER BY CASE WHEN class_section_id = ${class_section_id} THEN 0 ELSE 1 END
    LIMIT 1
  `;

  if (!examSubject) {
    const defaultMaximum = exam_category === 'sa_results' ? 80 : 25;
    return sendSuccess(res, req.schoolId, {
      marks: [],
      attendance,
      max_marks: defaultMaximum,
      consolidated_max_marks: defaultMaximum,
      assessment_schema: 'consolidated',
      component_maximums: parseComponentMaximums(),
    });
  }

  // 4. Fetch Marks for enrolled students (B2: scoped via student_enrollments)
  const marks = await sql`
    SELECT 
      se.student_id,
      m.marks_obtained,
      m.consolidated_marks_obtained,
      m.participation_marks,
      m.written_work_marks,
      m.project_work_marks,
      m.slip_test_marks,
      m.is_absent,
      m.remarks
    FROM student_enrollments se
    JOIN students st ON st.id = se.student_id
      AND st.school_id = ${req.schoolId}
      AND st.deleted_at IS NULL
      AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    JOIN marks m ON m.student_enrollment_id = se.id AND m.school_id = ${req.schoolId}
    WHERE se.class_section_id = ${class_section_id}
      AND se.school_id = ${req.schoolId}
      AND m.exam_subject_id = ${examSubject.id}
      AND se.status = 'active'
  `;

  return sendSuccess(res, req.schoolId, {
    marks,
    attendance,
    max_marks: examSubject.max_marks || 25,
    consolidated_max_marks: examSubject.consolidated_max_marks || 25,
    assessment_schema: examSubject.assessment_schema || 'consolidated',
    component_maximums: componentMaximumsFromRow(examSubject),
  });
}));

/**
 * POST /results/upload
 * Dynamic Results Upload Endpoint
 * Handles on-the-fly creation of exams and exam_subjects if they don't exist
 */
router.post('/upload', requirePermission('marks.enter'), asyncHandler(async (req, res) => {
  const { class_section_id, exam_category, sub_exam, subject_id, results, max_marks } = req.body;
  const assessmentSchema = req.body.assessment_schema || 'consolidated';

  if (!class_section_id || !exam_category || !sub_exam || !subject_id || !results || !Array.isArray(results)) {
    return res.status(400).json({
      error: 'Missing required fields: class_section_id, exam_category, sub_exam, subject_id, results (array)'
    });
  }

  if (!['component', 'consolidated'].includes(assessmentSchema)) {
    return res.status(400).json({ error: 'assessment_schema must be component or consolidated' });
  }

  const [examOnlySubject] = await sql`
    SELECT id, is_exam_only
    FROM subjects
    WHERE id = ${subject_id}
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
  `;
  if (examOnlySubject?.is_exam_only) {
    const [classSection] = await sql`
      SELECT cs.id, cs.class_id, cs.academic_year_id
      FROM class_sections cs
      WHERE cs.id = ${class_section_id} AND cs.school_id = ${req.schoolId}
    `;
    if (!classSection) return res.status(404).json({ error: 'Class section not found' });
    const outcome = await sql.begin(tx => saveLegacyExamOnlyUpload(tx, {
      schoolId: req.schoolId,
      classSection,
      examCategory: exam_category,
      subExam: sub_exam,
      subjectId: subject_id,
      results,
      assessmentSchema,
      user: req.user,
    }));
    if (!outcome) {
      return res.status(404).json({ error: 'No special exam paper is configured for this class and subject' });
    }
    if (outcome.envelope) return sendSuccess(res, req.schoolId, outcome.body, outcome.status);
    return res.status(outcome.status).json(outcome.body);
  }

  const componentMaximums = parseComponentMaximums(req.body.component_maximums);
  const requestedMaxMarks = assessmentSchema === 'component'
    ? componentTotalMax(componentMaximums)
    : Number(max_marks || 25);
  if (!Number.isFinite(requestedMaxMarks) || requestedMaxMarks <= 0 || requestedMaxMarks > 3996) {
    return res.status(400).json({ error: 'max_marks must be between 1 and 3996' });
  }

  const normalizedResults = [];
  for (const result of results) {
    if (!result?.student_id) {
      return res.status(400).json({ error: 'Every result requires student_id' });
    }

    const isAbsent = result.is_absent === true || (
      typeof result.marks === 'string' && ABSENT_RESULT_MARKS.has(result.marks.trim().toUpperCase())
    );

    if (isAbsent) {
      normalizedResults.push({
        student_id: result.student_id,
        marks: null,
        participation_marks: null,
        written_work_marks: null,
        project_work_marks: null,
        slip_test_marks: null,
        is_absent: true,
      });
    } else if (assessmentSchema === 'component') {
      const parseComponentMark = (value) => {
        if (value == null || value === '') return null;
        if (typeof value === 'string' && ABSENT_RESULT_MARKS.has(value.trim().toUpperCase())) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : NaN;
      };
      const participation = parseComponentMark(result.participation_marks);
      const writtenWork = parseComponentMark(result.written_work_marks);
      const projectWork = parseComponentMark(result.project_work_marks);
      const slipTest = parseComponentMark(result.slip_test_marks);
      const componentValues = [participation, writtenWork, projectWork, slipTest];
      const overMax =
        (participation != null && (participation < 0 || participation > componentMaximums.participation)) ||
        (writtenWork != null && (writtenWork < 0 || writtenWork > componentMaximums.written_work)) ||
        (projectWork != null && (projectWork < 0 || projectWork > componentMaximums.project_work)) ||
        (slipTest != null && (slipTest < 0 || slipTest > componentMaximums.slip_test));
      if (componentValues.some((value) => Number.isNaN(value)) || overMax) {
        return res.status(400).json({
          error: `Component marks exceed their limits (${componentMaximums.participation}, ${componentMaximums.written_work}, ${componentMaximums.project_work}, ${componentMaximums.slip_test})`
        });
      }
      const allComponentsAbsent = componentValues.every((value) => value == null);
      if (allComponentsAbsent) {
        normalizedResults.push({
          student_id: result.student_id,
          marks: null,
          participation_marks: null,
          written_work_marks: null,
          project_work_marks: null,
          slip_test_marks: null,
          is_absent: true,
        });
      } else {
        normalizedResults.push({
          student_id: result.student_id,
          marks: (participation ?? 0) + (writtenWork ?? 0) + (projectWork ?? 0) + (slipTest ?? 0),
          participation_marks: participation,
          written_work_marks: writtenWork,
          project_work_marks: projectWork,
          slip_test_marks: slipTest,
          is_absent: false,
        });
      }
    } else {
      const marks = Number(result.marks);
      if (!Number.isFinite(marks) || marks < 0 || marks > requestedMaxMarks) {
        return res.status(400).json({ error: `Marks must be between 0 and ${requestedMaxMarks}` });
      }
      normalizedResults.push({ student_id: result.student_id, marks, is_absent: false });
    }
  }

  // 1. Resolve Academic Year & Class ID (B2: school_id scoped)
  const [classSection] = await sql`
    SELECT cs.class_id, cs.academic_year_id 
    FROM class_sections cs 
    WHERE cs.id = ${class_section_id} AND cs.school_id = ${req.schoolId}
  `;

  if (!classSection) {
    return res.status(404).json({ error: 'Class section not found' });
  }

  const { class_id, academic_year_id } = classSection;

  const upload = await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`exam-upload:${req.schoolId}:${academic_year_id}:${exam_category}:${sub_exam}`}, 0))`;
    // 2. Find or Create Exam (B2: school_id scoped)
    let [exam] = await tx`
      SELECT e.id, e.name, e.exam_type, e.results_published, e.timetable_params,
        EXISTS (
          SELECT 1 FROM exam_subjects configured_paper
          WHERE configured_paper.exam_id = e.id
            AND configured_paper.school_id = ${req.schoolId}
            AND configured_paper.class_section_id IS NOT NULL
            AND configured_paper.deleted_at IS NULL
        ) AS has_section_papers
      FROM exams e
      WHERE e.academic_year_id = ${academic_year_id}
        AND e.exam_type = ${exam_category}
        AND e.name = ${sub_exam}
        AND e.school_id = ${req.schoolId}
        AND e.deleted_at IS NULL
      LIMIT 1
    `;

    if (!exam) {
      let autoNameTe = null;
      try { const te = await translateFields({ name: sub_exam }); autoNameTe = te.name || null; } catch (e) {}
      [exam] = await tx`
        INSERT INTO exams (school_id, name, name_te, academic_year_id, exam_type, start_date, status)
        VALUES (${req.schoolId}, ${sub_exam}, ${autoNameTe}, ${academic_year_id}, ${exam_category}, CURRENT_DATE, 'ongoing')
        RETURNING id, name, exam_type, results_published, timetable_params
      `;
    }

    const lockedExam = await lockMarksExam(tx, req.schoolId, exam.id);
    if (!lockedExam || lockedExam.results_published) return null;

    // 3. Find or Create Exam Subject (B2: school_id scoped)
    let [examSubject] = await tx`
      SELECT id, max_marks, assessment_schema, consolidated_max_marks,
        participation_max_marks, written_work_max_marks,
        project_work_max_marks, slip_test_max_marks, is_exam_only
      FROM exam_subjects
      WHERE exam_id = ${exam.id}
        AND subject_id = ${subject_id}
        AND class_id = ${class_id}
        AND (class_section_id = ${class_section_id} OR class_section_id IS NULL)
        AND school_id = ${req.schoolId}
        AND deleted_at IS NULL
      ORDER BY CASE WHEN class_section_id = ${class_section_id} THEN 0 ELSE 1 END
      LIMIT 1
    `;

    const targetMaxMarks = requestedMaxMarks;
    const targetPassingMarks = Math.ceil(targetMaxMarks * 0.35); // 35% passing
    const usesPerSectionPapers =
      exam.timetable_params?.mode === 'per_section' || exam.has_section_papers === true;
    const targetClassSectionId = usesPerSectionPapers ? class_section_id : null;
    const consolidatedMaxMarks = assessmentSchema === 'consolidated'
      ? targetMaxMarks
      : Number(examSubject?.consolidated_max_marks || 25);
    const storedComponentMaximums = componentMaximumsFromRow(examSubject);
    const componentMaximumsChanged =
      storedComponentMaximums.participation !== componentMaximums.participation ||
      storedComponentMaximums.written_work !== componentMaximums.written_work ||
      storedComponentMaximums.project_work !== componentMaximums.project_work ||
      storedComponentMaximums.slip_test !== componentMaximums.slip_test;

    if (!examSubject) {
      [examSubject] = await tx`
        INSERT INTO exam_subjects (
          school_id, exam_id, subject_id, class_id, class_section_id, max_marks, passing_marks,
          assessment_schema, consolidated_max_marks,
          participation_max_marks, written_work_max_marks,
          project_work_max_marks, slip_test_max_marks
        )
        VALUES (
          ${req.schoolId}, ${exam.id}, ${subject_id}, ${class_id}, ${targetClassSectionId}, ${targetMaxMarks},
          ${targetPassingMarks}, ${assessmentSchema}, ${consolidatedMaxMarks},
          ${componentMaximums.participation}, ${componentMaximums.written_work},
          ${componentMaximums.project_work}, ${componentMaximums.slip_test}
        )
        RETURNING id, max_marks, assessment_schema, consolidated_max_marks,
          participation_max_marks, written_work_max_marks,
          project_work_max_marks, slip_test_max_marks
      `;
    } else if (
      !examSubject.is_exam_only && (
        Number(examSubject.max_marks) !== targetMaxMarks ||
        examSubject.assessment_schema !== assessmentSchema ||
        Number(examSubject.consolidated_max_marks) !== consolidatedMaxMarks ||
        componentMaximumsChanged
      )
    ) {
      [examSubject] = await tx`
        UPDATE exam_subjects
        SET max_marks = ${targetMaxMarks},
            passing_marks = ${targetPassingMarks},
            assessment_schema = ${assessmentSchema},
            consolidated_max_marks = ${consolidatedMaxMarks},
            participation_max_marks = ${componentMaximums.participation},
            written_work_max_marks = ${componentMaximums.written_work},
            project_work_max_marks = ${componentMaximums.project_work},
            slip_test_max_marks = ${componentMaximums.slip_test}
        WHERE id = ${examSubject.id}
        AND school_id = ${req.schoolId}
        RETURNING id, max_marks, assessment_schema, consolidated_max_marks,
          participation_max_marks, written_work_max_marks,
          project_work_max_marks, slip_test_max_marks
      `;
    }

    // 4. Process Results (Bulk Upsert Marks)
    const enteredBy = req.user?.internal_id;
    const processedResults = [];

    for (const r of normalizedResults) {
      const { student_id, marks } = r;

      // We need student_enrollment_id, not student_id directly for the marks table
      // But we have student_id and class_section_id
      const [enrollment] = await tx`
        SELECT se.id
        FROM student_enrollments se
        JOIN students s ON s.id = se.student_id
          AND s.school_id = ${req.schoolId}
          AND s.deleted_at IS NULL
          AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        WHERE se.student_id = ${student_id}
          AND se.class_section_id = ${class_section_id}
          AND se.school_id = ${req.schoolId}
          AND se.status = 'active'
        LIMIT 1
      `;

      if (!enrollment) {
        processedResults.push({ student_id, error: 'Active enrollment not found' });
        continue;
      }

      try {
        const result = await tx.savepoint(async rowTx => {
          const [existingMark] = await rowTx`
            SELECT id, marks_obtained, is_absent FROM marks
            WHERE exam_subject_id = ${examSubject.id}
              AND student_enrollment_id = ${enrollment.id}
              AND school_id = ${req.schoolId}
            FOR UPDATE
          `;

          // Upsert Mark (B2: school_id required)
          const [markEntry] = await rowTx`
            INSERT INTO marks (
              school_id, exam_subject_id, student_enrollment_id, marks_obtained,
              consolidated_marks_obtained, participation_marks, written_work_marks,
              project_work_marks, slip_test_marks, is_absent, entered_by
            )
            VALUES (
              ${req.schoolId},
              ${examSubject.id},
              ${enrollment.id},
              ${marks},
              ${assessmentSchema === 'consolidated' ? marks : null},
              ${r.participation_marks ?? null},
              ${r.written_work_marks ?? null},
              ${r.project_work_marks ?? null},
              ${r.slip_test_marks ?? null},
              ${r.is_absent},
              ${enteredBy}
            )
            ON CONFLICT (school_id, exam_subject_id, student_enrollment_id)
            DO UPDATE SET
              marks_obtained = EXCLUDED.marks_obtained,
              consolidated_marks_obtained = CASE
                WHEN EXCLUDED.is_absent THEN NULL
                ELSE COALESCE(EXCLUDED.consolidated_marks_obtained, marks.consolidated_marks_obtained)
              END,
              participation_marks = CASE WHEN EXCLUDED.is_absent THEN NULL ELSE EXCLUDED.participation_marks END,
              written_work_marks = CASE WHEN EXCLUDED.is_absent THEN NULL ELSE EXCLUDED.written_work_marks END,
              project_work_marks = CASE WHEN EXCLUDED.is_absent THEN NULL ELSE EXCLUDED.project_work_marks END,
              slip_test_marks = CASE WHEN EXCLUDED.is_absent THEN NULL ELSE EXCLUDED.slip_test_marks END,
              is_absent = EXCLUDED.is_absent,
              entered_by = EXCLUDED.entered_by,
              updated_at = NOW()
            RETURNING id
          `;
          await recordMarkRevision(rowTx, {
            schoolId: req.schoolId, userId: enteredBy, markId: markEntry.id, examSubjectId: examSubject.id,
            enrollmentId: enrollment.id, previous: existingMark, next: r, reason: 'Teacher grade update',
          });
          return {
            student_id,
            mark_id: markEntry.id,
            success: true,
            isNew: !existingMark,
            enrollment_id: enrollment.id
          };
        });
        processedResults.push(result);
      } catch (err) {
        processedResults.push({ student_id, error: err.message });
      }
    }

    return { exam, examSubject, processedResults };
  });
  if (!upload) {
    return res.status(409).json({ error: 'Results are published. Ask an admin to unpublish them before changing marks.' });
  }
  const { exam, examSubject, processedResults } = upload;

  const successfulResults = processedResults.filter((result) => result.success);
  if (successfulResults.length === 0) {
    return res.status(422).json({
      error: processedResults[0]?.error || 'No marks could be uploaded',
      results: processedResults,
    });
  }

  return sendSuccess(res, req.schoolId, {
    message:
      successfulResults.length === processedResults.length
        ? 'Marks uploaded successfully'
        : `${successfulResults.length} mark(s) uploaded; ${processedResults.length - successfulResults.length} failed`,
    exam_id: exam.id,
    exam_subject_id: examSubject.id,
    uploaded_count: successfulResults.length,
    failed_count: processedResults.length - successfulResults.length,
    results: processedResults.map((r) => ({
      student_id: r.student_id,
      mark_id: r.mark_id,
      success: r.success,
      error: r.error
    }))
  });
}));

// ============== EXAM TIMETABLE ==============
// One exam_subjects row = one paper (exam x class x subject) with a date and
// session time. The admin generates these from parameters, edits them
// cell-by-cell, then publishes; students and teachers only ever see published
// timetables.

/**
 * POST /results/exams/:id/timetable/generate
 * Auto-generate (or regenerate) the timetable from parameters.
 * Body: { class_ids, start_date, end_date, start_time?, end_time?,
 *         include_saturdays?, exclude_holidays?, excluded_dates?, gap_days?,
 *         max_marks?, passing_marks?, subject_order?, mode? }
 */
router.post('/exams/:id/timetable/generate', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  try {
    const result = await generateExamTimetable({
      schoolId: req.schoolId,
      examId: req.params.id,
      params: req.body,
    });
    await removeExamCalendarEvents(req.schoolId, req.params.id);
    return sendSuccess(res, req.schoolId, { message: 'Timetable generated', ...result });
  } catch (err) {
    if (err instanceof ExamTimetableError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    throw err;
  }
}));

/**
 * GET /results/exams/:id/timetable
 * Full schedule for the admin editor: exam meta + every paper + marks flag.
 */
router.get('/exams/:id/timetable', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [exam] = await sql`
    SELECT e.id, e.name, e.name_te, e.exam_type,
           e.start_date::text AS start_date, e.end_date::text AS end_date, e.status,
           e.timetable_published, e.timetable_published_at, e.timetable_params,
           e.results_published, e.results_published_at, e.results_published_by,
           e.academic_year_id, ay.code AS academic_year
    FROM exams e
    JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE e.id = ${id} AND e.school_id = ${req.schoolId} AND e.deleted_at IS NULL
  `;
  if (!exam) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  const papers = await sql`
    SELECT
      es.id, es.class_id, es.class_section_id, es.subject_id, es.exam_date::text AS exam_date,
      es.start_time::text AS start_time, es.end_time::text AS end_time,
      es.max_marks, es.passing_marks, es.syllabus,
      es.is_exam_only, es.marks_responsibility,
      c.name AS class_name,
      sec.name AS section_name,
      COALESCE(es.subject_name_snapshot, s.name) AS subject_name, s.name_te AS subject_name_te,
      EXISTS (SELECT 1 FROM marks m WHERE m.exam_subject_id = es.id) AS has_marks,
      CASE
        WHEN es.is_exam_only AND es.marks_responsibility = 'class_teacher' THEN NOT EXISTS (
          SELECT 1
          FROM class_sections teacher_section
          WHERE teacher_section.school_id = ${req.schoolId}
            AND teacher_section.academic_year_id = ${exam.academic_year_id}
            AND teacher_section.deleted_at IS NULL
            AND teacher_section.class_id = es.class_id
            AND (es.class_section_id IS NULL OR teacher_section.id = es.class_section_id)
            AND teacher_section.class_teacher_id IS NULL
        )
        ELSE NULL
      END AS class_teacher_assigned,
      -- Whether a subject teacher is assigned for this class+subject in the
      -- exam's year. Schools may keep that assignment in Academics or only in
      -- the timetable, so the hint must check both sources.
      (
        EXISTS (
          SELECT 1 FROM class_subjects csub
          JOIN class_sections cs ON csub.class_section_id = cs.id AND cs.deleted_at IS NULL
          WHERE (es.class_section_id IS NULL AND cs.class_id = es.class_id OR cs.id = es.class_section_id)
            AND csub.subject_id = es.subject_id
            AND cs.academic_year_id = ${exam.academic_year_id}
            AND cs.school_id = ${req.schoolId}
            AND csub.teacher_id IS NOT NULL
            AND csub.deleted_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM timetable_slots ts
          JOIN class_sections cs ON ts.class_section_id = cs.id AND cs.deleted_at IS NULL
          WHERE (es.class_section_id IS NULL AND cs.class_id = es.class_id OR cs.id = es.class_section_id)
            AND ts.subject_id = es.subject_id
            AND ts.academic_year_id = ${exam.academic_year_id}
            AND cs.academic_year_id = ${exam.academic_year_id}
            AND cs.school_id = ${req.schoolId}
            AND ts.school_id = ${req.schoolId}
            AND ts.teacher_id IS NOT NULL
            AND ts.deleted_at IS NULL
        )
      ) AS has_teacher
    FROM exam_subjects es
    JOIN classes c ON es.class_id = c.id
    LEFT JOIN class_sections cs_paper ON es.class_section_id = cs_paper.id AND cs_paper.deleted_at IS NULL
    LEFT JOIN sections sec ON cs_paper.section_id = sec.id AND sec.deleted_at IS NULL
    JOIN subjects s ON es.subject_id = s.id
    WHERE es.exam_id = ${id} AND es.school_id = ${req.schoolId} AND es.deleted_at IS NULL
    ORDER BY es.exam_date NULLS LAST, es.start_time NULLS LAST, c.sort_order NULLS LAST, c.name, sec.name NULLS FIRST, s.name
  `;

  const resultReadiness = await getExamResultReadiness({
    schoolId: req.schoolId,
    examId: id,
  });

  return sendSuccess(res, req.schoolId, {
    exam,
    papers,
    result_readiness: resultReadiness,
  });
}));

/**
 * GET /results/exams/:id/hall-tickets?class_id=&section_id=
 * Complete, academic-year-safe source data for one class/section hall-ticket
 * batch. The PDF itself is rendered client-side so it can be downloaded on web
 * and shared from native apps.
 */
router.get('/exams/:id/hall-tickets', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const classId = String(req.query.class_id || '').trim();
  const sectionId = String(req.query.section_id || '').trim();

  if (!classId || !sectionId) {
    return res.status(400).json({ error: 'class_id and section_id are required' });
  }

  const [exam] = await sql`
    SELECT e.id, e.name, e.name_te, e.exam_type,
           e.start_date::text AS start_date, e.end_date::text AS end_date,
           e.academic_year_id, ay.code AS academic_year
    FROM exams e
    JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE e.id = ${id}
      AND e.school_id = ${req.schoolId}
      AND e.deleted_at IS NULL
  `;
  if (!exam) {
    return res.status(404).json({ error: 'Exam not found' });
  }

  const [classSection] = await sql`
    SELECT cs.id, cs.class_id, cs.section_id,
           c.name AS class_name, s.name AS section_name
    FROM class_sections cs
    JOIN classes c ON cs.class_id = c.id
    JOIN sections s ON cs.section_id = s.id
    WHERE cs.school_id = ${req.schoolId}
      AND cs.academic_year_id = ${exam.academic_year_id}
      AND cs.class_id = ${classId}
      AND cs.section_id = ${sectionId}
      AND cs.deleted_at IS NULL
    LIMIT 1
  `;
  if (!classSection) {
    return res.status(404).json({ error: 'Class and section are not mapped for this exam academic year' });
  }

  const rawPapers = await sql`
    SELECT
      es.id, es.class_id, es.class_section_id, es.subject_id, es.exam_date::text AS exam_date,
      es.start_time::text AS start_time, es.end_time::text AS end_time,
      es.max_marks, es.passing_marks, es.syllabus,
      c.name AS class_name,
      s.name AS subject_name, s.name_te AS subject_name_te,
      false AS has_marks, false AS has_teacher
    FROM exam_subjects es
    JOIN classes c ON es.class_id = c.id
    JOIN subjects s ON es.subject_id = s.id
    WHERE es.exam_id = ${id}
      AND es.class_id = ${classId}
      AND (es.class_section_id = ${classSection.id} OR es.class_section_id IS NULL)
      AND es.school_id = ${req.schoolId}
      AND es.deleted_at IS NULL
    ORDER BY es.exam_date NULLS LAST, es.start_time NULLS LAST, s.name
  `;

  const papers = selectEffectiveSectionPapers(rawPapers, classSection.id);

  if (papers.length === 0) {
    return res.status(404).json({ error: 'No exam papers are scheduled for this class' });
  }

  const students = await sql`
    SELECT
      st.id,
      p.display_name,
      p.photo_url,
      st.admission_no,
      se.roll_number,
      father_info.father_name
    FROM student_enrollments se
    JOIN students st ON se.student_id = st.id
    JOIN persons p ON st.person_id = p.id
    LEFT JOIN LATERAL (
      SELECT pp.display_name AS father_name
      FROM student_parents sp
      JOIN parents par ON sp.parent_id = par.id AND par.deleted_at IS NULL
      JOIN persons pp ON par.person_id = pp.id
      JOIN relationship_types rt ON sp.relationship_id = rt.id AND rt.name = 'Father'
      WHERE sp.student_id = st.id
        AND sp.school_id = ${req.schoolId}
        AND sp.deleted_at IS NULL
      ORDER BY sp.is_primary_contact DESC NULLS LAST, sp.created_at
      LIMIT 1
    ) father_info ON true
    WHERE se.school_id = ${req.schoolId}
      AND se.class_section_id = ${classSection.id}
      AND se.academic_year_id = ${exam.academic_year_id}
      AND se.status = 'active'
      AND se.deleted_at IS NULL
      AND st.deleted_at IS NULL
      AND st.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    ORDER BY se.roll_number NULLS LAST, p.display_name, st.admission_no
  `;

  return sendSuccess(res, req.schoolId, {
    exam,
    class_section: classSection,
    papers,
    students,
  });
}));

/**
 * PATCH /results/exam-subjects/:id
 * Manual edit of one paper: date, session time, marks settings.
 */
router.patch('/exam-subjects/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { exam_date, start_time, end_time, max_marks, passing_marks, syllabus } = req.body;

  let normalizedSyllabus;
  if (syllabus !== undefined) {
    try {
      normalizedSyllabus = normalizeSyllabus(syllabus);
    } catch (err) {
      if (err instanceof ExamTimetableError) {
        return res.status(err.status).json({ error: err.message });
      }
      throw err;
    }
  }

  const [paper] = await sql`
    SELECT es.id, es.exam_id, es.exam_date::text AS exam_date,
           es.max_marks, es.passing_marks, es.start_time::text AS start_time, es.end_time,
           e.results_published
    FROM exam_subjects es
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    WHERE es.id = ${id} AND es.school_id = ${req.schoolId} AND es.deleted_at IS NULL
  `;
  if (!paper) {
    return res.status(404).json({ error: 'Exam paper not found' });
  }
  if (paper.results_published) {
    return res.status(409).json({ error: 'Unpublish the exam results before changing a paper.' });
  }

  const newMax = max_marks !== undefined ? Number(max_marks) : Number(paper.max_marks);
  const newPass = passing_marks !== undefined ? Number(passing_marks) : Number(paper.passing_marks);
  if (!(newMax > 0) || Number.isNaN(newPass) || newPass < 0 || newPass > newMax) {
    return res.status(400).json({ error: 'passing_marks must be between 0 and max_marks' });
  }

  // Never let max_marks drop below marks a teacher has already entered.
  if (max_marks !== undefined) {
    const [{ highest }] = await sql`
      SELECT MAX(marks_obtained) AS highest FROM marks WHERE exam_subject_id = ${id}
    `;
    if (highest !== null && Number(highest) > newMax) {
      return res.status(400).json({ error: `Cannot set max marks below already-recorded marks (${highest})` });
    }
  }

  const newStart = start_time !== undefined ? (start_time || null) : paper.start_time;
  const newEnd = end_time !== undefined ? (end_time || null) : paper.end_time;
  if (newStart && newEnd && String(newEnd) <= String(newStart)) {
    return res.status(400).json({ error: 'end_time must be after start_time' });
  }

  const [updated] = await sql`
    UPDATE exam_subjects
    SET exam_date = ${exam_date !== undefined ? (exam_date || null) : sql`exam_date`},
        start_time = ${newStart},
        end_time = ${newEnd},
        max_marks = ${newMax},
        passing_marks = ${newPass},
        syllabus = ${syllabus !== undefined ? (normalizedSyllabus === null ? null : sql.json(normalizedSyllabus)) : sql`syllabus`}
    WHERE id = ${id} AND school_id = ${req.schoolId}
    RETURNING id, class_id, class_section_id, subject_id, exam_date::text AS exam_date, start_time::text AS start_time, end_time::text AS end_time, max_marks, passing_marks, syllabus
  `;

  // Seating is keyed by (date, session start): if either moved, existing room
  // and seat assignments no longer match the schedule — clear them and say so.
  const sittingMoved =
    (updated.exam_date || null) !== (paper.exam_date || null) ||
    sessionKey(updated.start_time) !== sessionKey(paper.start_time);
  let seatingCleared = 0;
  if (sittingMoved) {
    seatingCleared = await clearExamSeating(sql, req.schoolId, paper.exam_id);
  }

  // Editing a paper reverts timetable to draft; zero notifications sent during draft changes
  await revertExamTimetableToDraft(req.schoolId, paper.exam_id);

  return sendSuccess(res, req.schoolId, {
    message:
      seatingCleared > 0
        ? 'Paper updated. Seating & invigilation were cleared because the schedule changed — reallocate rooms.'
        : 'Paper updated',
    seating_cleared: seatingCleared,
    paper: updated,
  });
}));

/**
 * PATCH /results/exam-subjects/:id/syllabus
 * Teacher-scoped: the subject teacher sets the syllabus & weightage for a paper
 * of a subject they actually teach. Only the syllabus is touched — dates, times
 * and marks stay admin-only. Body: { syllabus: [{ topic, marks }] | null }.
 */
router.patch('/exam-subjects/:id/syllabus', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;

  let normalizedSyllabus;
  try {
    normalizedSyllabus = normalizeSyllabus(req.body?.syllabus);
  } catch (err) {
    if (err instanceof ExamTimetableError) {
      return res.status(err.status).json({ error: err.message });
    }
    throw err;
  }

  // Resolve the caller's staff row.
  const [staff] = await sql`
    SELECT st.id
    FROM staff st
    JOIN persons p ON st.person_id = p.id
    JOIN users u ON u.person_id = p.id
    WHERE u.id = ${req.user.internal_id || req.user.id}
      AND u.school_id = ${req.schoolId}
      AND u.deleted_at IS NULL
      AND st.school_id = ${req.schoolId}
      AND st.deleted_at IS NULL
  `;
  const isAdmin = req.user.roles?.includes('admin');
  if (!staff && !isAdmin) {
    return res.status(404).json({ error: 'Staff profile not found' });
  }

  // Load the paper (school-scoped) with its exam's academic year.
  const [paper] = await sql`
    SELECT es.id, es.exam_id, es.class_id, es.class_section_id, es.subject_id, e.academic_year_id
    FROM exam_subjects es
    JOIN exams e ON es.exam_id = e.id AND e.deleted_at IS NULL
    WHERE es.id = ${id} AND es.school_id = ${req.schoolId} AND es.deleted_at IS NULL
  `;
  if (!paper) {
    return res.status(404).json({ error: 'Exam paper not found' });
  }

  // Authorize: admins always; otherwise the caller must teach this subject in
  // this class/section for the exam's academic year.
  if (!isAdmin) {
    const [teaches] = await sql`
      SELECT 1
      WHERE EXISTS (
        SELECT 1
        FROM class_subjects csub
        JOIN class_sections cs ON csub.class_section_id = cs.id AND cs.deleted_at IS NULL
        WHERE csub.teacher_id = ${staff.id}
          AND csub.subject_id = ${paper.subject_id}
          AND ((${paper.class_section_id}::uuid IS NULL AND cs.class_id = ${paper.class_id}) OR cs.id = ${paper.class_section_id})
          AND cs.academic_year_id = ${paper.academic_year_id}
          AND cs.school_id = ${req.schoolId}
          AND csub.school_id = ${req.schoolId}
          AND csub.deleted_at IS NULL
      ) OR EXISTS (
        SELECT 1
        FROM timetable_slots slot
        JOIN class_sections cs ON slot.class_section_id = cs.id AND cs.deleted_at IS NULL
        WHERE slot.teacher_id = ${staff.id}
          AND slot.subject_id = ${paper.subject_id}
          AND ((${paper.class_section_id}::uuid IS NULL AND cs.class_id = ${paper.class_id}) OR cs.id = ${paper.class_section_id})
          AND slot.academic_year_id = ${paper.academic_year_id}
          AND cs.academic_year_id = ${paper.academic_year_id}
          AND cs.school_id = ${req.schoolId}
          AND slot.school_id = ${req.schoolId}
          AND slot.deleted_at IS NULL
      )
      LIMIT 1
    `;
    if (!teaches) {
      return res.status(403).json({ error: 'You can only edit the syllabus for subjects you teach' });
    }
  }

  const [updated] = await sql`
    UPDATE exam_subjects
    SET syllabus = ${normalizedSyllabus === null ? null : sql.json(normalizedSyllabus)}
    WHERE id = ${id} AND school_id = ${req.schoolId}
    RETURNING id, syllabus
  `;

  // Editing syllabus reverts timetable to draft; zero notifications sent during draft changes
  await revertExamTimetableToDraft(req.schoolId, paper.exam_id);

  return sendSuccess(res, req.schoolId, { message: 'Syllabus updated', paper: updated });
}));

/**
 * DELETE /results/exam-subjects/:id
 * Remove a paper from the schedule (blocked once marks exist).
 */
router.delete('/exam-subjects/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [paper] = await sql`
    SELECT es.id, e.results_published
    FROM exam_subjects es
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    WHERE es.id = ${id} AND es.school_id = ${req.schoolId} AND es.deleted_at IS NULL
  `;
  if (!paper) {
    return res.status(404).json({ error: 'Exam paper not found' });
  }
  if (paper.results_published) {
    return res.status(409).json({ error: 'Unpublish the exam results before removing a paper.' });
  }

  const [hasMarks] = await sql`SELECT 1 FROM marks WHERE exam_subject_id = ${id} LIMIT 1`;
  if (hasMarks) {
    return res.status(400).json({ error: 'Cannot remove: marks already recorded for this paper' });
  }

  const [deleted] = await sql`
    UPDATE exam_subjects SET deleted_at = now()
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    RETURNING id, exam_id, exam_date
  `;
  if (!deleted) {
    return res.status(404).json({ error: 'Exam paper not found' });
  }

  // A scheduled paper leaving the timetable invalidates the derived seating.
  let seatingCleared = 0;
  if (deleted.exam_date) {
    seatingCleared = await clearExamSeating(sql, req.schoolId, deleted.exam_id);
  }
  // Removing a paper reverts timetable to draft; zero notifications sent during draft changes
  await revertExamTimetableToDraft(req.schoolId, deleted.exam_id);
  return sendSuccess(res, req.schoolId, {
    message:
      seatingCleared > 0
        ? 'Paper removed. Seating & invigilation were cleared — reallocate rooms.'
        : 'Paper removed',
    seating_cleared: seatingCleared,
  });
}));

/**
 * POST /results/exams/:id/timetable/publish
 * Body: { published: boolean }. Publishing requires every paper to have a date.
 * Governed publish flow:
 * - Transactional execution with row-level locking (`FOR UPDATE`).
 * - Validates papers and dates prior to committing publish state.
 * - Idempotency: double-clicking or retrying Publish when already published at the current version skips duplicate notifications.
 * - If published is true and version is new (or unpublish -> republish): updates timetable_published = TRUE, timetable_published_version = timetable_version.
 * - Calendar events synced with notify: false.
 * - Dispatches exactly ONE consolidated notification per intended recipient (student/parent) only AFTER transaction commit.
 * - If transaction fails or rolls back: ZERO notifications sent.
 */
router.post('/exams/:id/timetable/publish', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const published = req.body?.published !== false;

  if (!published) {
    const unpublishResult = await sql.begin(async (tx) => {
      const [exam] = await tx`
        SELECT id, timetable_version FROM exams
        WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
        FOR UPDATE
      `;
      if (!exam) {
        const err = new Error('Exam not found');
        err.status = 404;
        throw err;
      }

      const [updated] = await tx`
        UPDATE exams
        SET timetable_published = FALSE,
            timetable_published_at = NULL,
            timetable_version = timetable_version + 1
        WHERE id = ${id} AND school_id = ${req.schoolId}
        RETURNING id, name, timetable_published, timetable_published_at, timetable_version, timetable_published_version
      `;
      return updated;
    });

    await removeExamCalendarEvents(req.schoolId, id);

    res.set('Cache-Control', 'no-store');
    return sendSuccess(res, req.schoolId, {
      message: 'Exam timetable unpublished',
      exam: unpublishResult,
      notified: false,
    });
  }

  // Transactionally validate and commit the published state
  const { updatedExam, papers, shouldNotify, isAlreadyPublished } = await sql.begin(async (tx) => {
    const [exam] = await tx`
      SELECT id, name, academic_year_id, timetable_published, timetable_published_at, timetable_version, timetable_published_version
      FROM exams
      WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
      FOR UPDATE
    `;
    if (!exam) {
      const err = new Error('Exam not found');
      err.status = 404;
      throw err;
    }

    const papers = await tx`
      SELECT id, subject_id, class_id, class_section_id, exam_date, start_time, end_time, syllabus
      FROM exam_subjects
      WHERE exam_id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    `;
    if (papers.length === 0) {
      const err = new Error('Generate the timetable before publishing');
      err.status = 400;
      throw err;
    }
    const undated = papers.filter((p) => !p.exam_date);
    if (undated.length > 0) {
      const err = new Error(`${undated.length} paper(s) have no date set`);
      err.status = 400;
      throw err;
    }

    const currentVersion = exam.timetable_version || 1;
    const publishedVersion = exam.timetable_published_version || 0;
    const alreadyPublished = Boolean(exam.timetable_published && publishedVersion === currentVersion);

    if (alreadyPublished) {
      return { updatedExam: exam, papers, shouldNotify: false, isAlreadyPublished: true };
    }

    const [updated] = await tx`
      UPDATE exams
      SET timetable_published = TRUE,
          timetable_published_at = now(),
          timetable_published_version = timetable_version
      WHERE id = ${id} AND school_id = ${req.schoolId}
      RETURNING id, name, academic_year_id, timetable_published, timetable_published_at, timetable_version, timetable_published_version
    `;

    return { updatedExam: updated, papers, shouldNotify: true, isAlreadyPublished: false };
  });

  // Post-commit operations (strictly only executed if transaction committed):
  // 1. Sync papers to academic calendar without sending calendar notifications
  await syncExamPapersToCalendar(req.schoolId, id, papers, { notify: false });

  // 2. Dispatch exactly 1 consolidated notification per recipient for new published version
  let recipientCount = 0;
  if (shouldNotify) {
    const notifyRes = await notifyPublishedTimetableUsers(req.schoolId, updatedExam, {
      version: updatedExam.timetable_published_version,
    });
    recipientCount = notifyRes.recipientCount;
  }

  res.set('Cache-Control', 'no-store');
  return sendSuccess(res, req.schoolId, {
    message: isAlreadyPublished
      ? 'Exam timetable is already published'
      : 'Exam timetable published',
    exam: updatedExam,
    notified: shouldNotify,
    recipient_count: recipientCount,
  });
}));

/**
 * GET /results/exams/:id/missing-marks/export
 * Admin Excel list of staff/class/section/subject gaps for follow-up.
 */
router.get('/exams/:id/missing-marks/export', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid exam id' });

  const [[exam], [school], readiness] = await Promise.all([
    sql`
      SELECT id, name FROM exams
      WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
      LIMIT 1
    `,
    sql`SELECT name FROM schools WHERE id = ${req.schoolId} LIMIT 1`,
    getExamResultReadiness({ schoolId: req.schoolId, examId: id }),
  ]);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  if (readiness.missing_entries === 0) {
    return res.status(409).json({ error: 'All configured marks have already been uploaded' });
  }

  const workbook = buildMissingMarksWorkbook({
    schoolName: school?.name,
    examName: exam.name,
    readiness,
  });
  const safeExamName = String(exam.name || 'exam').replace(/[^A-Za-z0-9_-]+/g, '-');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeExamName}-unuploaded-marks.xlsx"`);
  return res.send(workbook);
}));

/**
 * POST /results/exams/:id/results/publish
 * Body: { published: boolean }. Partial publication is allowed after at least
 * one mark exists; family views include only each student's saved subjects.
 */
router.post('/exams/:id/results/publish', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  if (!canPreviewUnpublishedResults(req)) {
    return res.status(403).json({ error: 'Only an admin can publish exam results' });
  }
  const published = req.body?.published !== false;

  try {
    const result = await setExamResultsPublished({
      schoolId: req.schoolId,
      examId: req.params.id,
      published,
      publishedBy: req.user?.internal_id,
    });

    if (published && result.changed) {
      void notifyPublishedResultUsers(req.schoolId, result.exam);
      emitSchoolEvent(AUTOMATION_EVENTS.ASSESSMENT_PUBLISHED, {
        schoolId: req.schoolId,
        examId: result.exam?.id || req.params.id,
      });
    }

    return sendSuccess(res, req.schoolId, {
      message: published ? 'Exam results published' : 'Exam results unpublished',
      exam: result.exam,
      result_readiness: result.readiness,
    });
  } catch (error) {
    if (error instanceof ExamResultPublishingError) {
      return res.status(error.status).json({
        error: error.message,
        ...(error.details ? { result_readiness: error.details } : {}),
      });
    }
    throw error;
  }
}));

/**
 * GET /results/exam-timetable/class-subjects?class_ids=a,b,c
 * Union of subjects taught by the given classes (for the generator wizard's
 * subject picker). class_count says how many of the selected classes teach it.
 */
router.get('/exam-timetable/class-subjects', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const classIds = String(req.query.class_ids || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const classSectionIds = String(req.query.class_section_ids || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (classIds.length === 0 && classSectionIds.length === 0) {
    return sendSuccess(res, req.schoolId, []);
  }

  const requestedAcademicYearId = String(req.query.academic_year_id || '').trim();
  const [academicYear] = requestedAcademicYearId
    ? await sql`
        SELECT id
        FROM academic_years
        WHERE id = ${requestedAcademicYearId}
          AND school_id = ${req.schoolId}
        LIMIT 1
      `
    : await sql`
        SELECT id
        FROM academic_years
        WHERE school_id = ${req.schoolId}
        ORDER BY
          CASE WHEN CURRENT_DATE BETWEEN start_date AND end_date THEN 0 ELSE 1 END,
          start_date DESC
        LIMIT 1
      `;
  if (!academicYear) {
    return res.status(404).json({ error: 'Academic year not found' });
  }

  const rows = await sql`
    WITH taught_subjects AS (
      SELECT cs.class_id, cs.id AS class_section_id, csub.subject_id
      FROM class_subjects csub
      JOIN class_sections cs ON csub.class_section_id = cs.id
      WHERE ${classSectionIds.length > 0 ? sql`cs.id = ANY(${classSectionIds})` : sql`cs.class_id = ANY(${classIds})`}
        AND cs.academic_year_id = ${academicYear.id}
        AND cs.school_id = ${req.schoolId}
        AND csub.school_id = ${req.schoolId}
        AND csub.deleted_at IS NULL
        AND cs.deleted_at IS NULL

      UNION

      SELECT cs.class_id, cs.id AS class_section_id, ts.subject_id
      FROM timetable_slots ts
      JOIN class_sections cs ON ts.class_section_id = cs.id
      WHERE ${classSectionIds.length > 0 ? sql`cs.id = ANY(${classSectionIds})` : sql`cs.class_id = ANY(${classIds})`}
        AND cs.academic_year_id = ${academicYear.id}
        AND ts.academic_year_id = ${academicYear.id}
        AND cs.school_id = ${req.schoolId}
        AND ts.school_id = ${req.schoolId}
        AND ts.deleted_at IS NULL
        AND cs.deleted_at IS NULL
    )
    SELECT sub.id, sub.name, sub.name_te,
           ${classSectionIds.length > 0 ? sql`COUNT(DISTINCT taught.class_section_id)::int` : sql`COUNT(DISTINCT taught.class_id)::int`} AS class_count
    FROM taught_subjects taught
    JOIN subjects sub ON taught.subject_id = sub.id
    WHERE sub.school_id = ${req.schoolId}
      AND sub.deleted_at IS NULL
      AND COALESCE(sub.is_exam_only, FALSE) = FALSE
    GROUP BY sub.id, sub.name, sub.name_te
    ORDER BY sub.name
  `;

  return sendSuccess(res, req.schoolId, rows);
}));

/**
 * GET /results/exam-timetable/section/:classSectionId
 * Student/parent read. Published timetables only (unless caller can manage
 * exams), scoped to the section's class and academic year. The section id is
 * verified against the caller's school, so no cross-tenant reads.
 */
router.get('/exam-timetable/section/:classSectionId', requireAuth, asyncHandler(async (req, res) => {
  const { classSectionId } = req.params;

  const canSeeUnpublished =
    req.user.roles?.includes('admin') || req.user.permissions?.includes('exams.manage');

  const rows = await getSectionExamSchedule({
    schoolId: req.schoolId,
    classSectionId,
    includeUnpublished: canSeeUnpublished,
  });
  if (rows === null) {
    return res.status(404).json({ error: 'Class section not found' });
  }

  res.set('Cache-Control', 'no-store');
  return sendSuccess(res, req.schoolId, rows);
}));

/**
 * GET /results/exam-timetable/teacher
 * Teacher read: published exam papers for every class the teacher teaches,
 * with a flag on the papers of their own subject(s).
 */
router.get('/exam-timetable/teacher', requireAuth, asyncHandler(async (req, res) => {
  const [staff] = await sql`
    SELECT st.id
    FROM staff st
    JOIN persons p ON st.person_id = p.id
    JOIN users u ON u.person_id = p.id
    WHERE u.id = ${req.user.internal_id || req.user.id}
      AND u.school_id = ${req.schoolId}
      AND u.deleted_at IS NULL
      AND st.school_id = ${req.schoolId}
      AND st.deleted_at IS NULL
  `;
  if (!staff) {
    return res.status(404).json({ error: 'Staff profile not found' });
  }

  const rows = await getTeacherExamSchedule({
    schoolId: req.schoolId,
    staffId: staff.id,
  });

  res.set('Cache-Control', 'no-store');
  return sendSuccess(res, req.schoolId, rows);
}));

// ============== EXAM ROOMS (registry) ==============
// Reusable per-school rooms used by the seating allocator. Fully editable.

/**
 * GET /results/exam-rooms
 */
router.get('/exam-rooms', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const rooms = await sql`
    SELECT id, name, row_count AS rows, column_count AS columns, capacity, sort_order
    FROM exam_rooms
    WHERE school_id = ${req.schoolId} AND deleted_at IS NULL
    ORDER BY sort_order, name
  `;
  return sendSuccess(res, req.schoolId, rooms);
}));

/**
 * POST /results/exam-rooms  { name, rows, columns }
 */
router.post('/exam-rooms', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const legacyCapacity = req.body?.capacity !== undefined ? Number(req.body.capacity) : null;
  const rows = Number(req.body?.rows ?? (legacyCapacity ? 1 : NaN));
  const columns = Number(req.body?.columns ?? legacyCapacity);
  if (!name) return res.status(400).json({ error: 'Room name is required' });
  if (!Number.isInteger(rows) || rows < 1 || rows > 100) {
    return res.status(400).json({ error: 'Rows must be a whole number between 1 and 100' });
  }
  if (!Number.isInteger(columns) || columns < 1 || columns > 100) {
    return res.status(400).json({ error: 'Columns must be a whole number between 1 and 100' });
  }
  const capacity = rows * columns;

  try {
    const [room] = await sql`
      INSERT INTO exam_rooms (school_id, name, row_count, column_count, capacity)
      VALUES (${req.schoolId}, ${name}, ${rows}, ${columns}, ${capacity})
      RETURNING id, name, row_count AS rows, column_count AS columns, capacity, sort_order
    `;
    return sendSuccess(res, req.schoolId, { message: 'Room added', room }, 201);
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(400).json({ error: 'A room with this name already exists' });
    }
    throw err;
  }
}));

/**
 * PATCH /results/exam-rooms/:id  { name?, rows?, columns? }
 */
router.patch('/exam-rooms/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const name = req.body?.name !== undefined ? String(req.body.name).trim() : null;
  const legacyCapacity = req.body?.capacity !== undefined ? Number(req.body.capacity) : null;
  const rows = req.body?.rows !== undefined ? Number(req.body.rows) : legacyCapacity !== null ? 1 : null;
  const columns = req.body?.columns !== undefined
    ? Number(req.body.columns)
    : legacyCapacity;
  if (name !== null && !name) return res.status(400).json({ error: 'Room name cannot be empty' });
  if (rows !== null && (!Number.isInteger(rows) || rows < 1 || rows > 100)) {
    return res.status(400).json({ error: 'Rows must be a whole number between 1 and 100' });
  }
  if (columns !== null && (!Number.isInteger(columns) || columns < 1 || columns > 100)) {
    return res.status(400).json({ error: 'Columns must be a whole number between 1 and 100' });
  }

  try {
    const [room] = await sql`
      UPDATE exam_rooms
      SET name = COALESCE(${name}, name),
          row_count = COALESCE(${rows}, row_count),
          column_count = COALESCE(${columns}, column_count),
          capacity = COALESCE(${rows}, row_count) * COALESCE(${columns}, column_count)
      WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
      RETURNING id, name, row_count AS rows, column_count AS columns, capacity, sort_order
    `;
    if (!room) return res.status(404).json({ error: 'Room not found' });
    return sendSuccess(res, req.schoolId, { message: 'Room updated', room });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(400).json({ error: 'A room with this name already exists' });
    }
    throw err;
  }
}));

/**
 * DELETE /results/exam-rooms/:id — blocked while the room is in an active allocation.
 */
router.delete('/exam-rooms/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [inUse] = await sql`
    SELECT 1 FROM exam_room_allocations
    WHERE room_id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    LIMIT 1
  `;
  if (inUse) {
    return res.status(400).json({ error: 'Room is used in an exam allocation. Reallocate first.' });
  }
  const [deleted] = await sql`
    UPDATE exam_rooms SET deleted_at = now()
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    RETURNING id
  `;
  if (!deleted) return res.status(404).json({ error: 'Room not found' });
  return sendSuccess(res, req.schoolId, { message: 'Room removed' });
}));

// ============== EXAM SEATING & INVIGILATION ==============

/**
 * POST /results/exams/:id/allocations/generate
 * Body: {
 *   room_ids (fill order),
 *   room_configs: [{ room_id, class_ids }],
 *   strategy: 'maximize'|'mixed'|'balanced'|'sequential',
 *   invigilator_staff_ids
 * }
 */
router.post('/exams/:id/allocations/generate', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  try {
    const result = await generateExamAllocations({
      schoolId: req.schoolId,
      examId: req.params.id,
      params: req.body,
    });
    return sendSuccess(res, req.schoolId, { message: 'Seating allocated', ...result });
  } catch (err) {
    if (err instanceof ExamTimetableError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    throw err;
  }
}));

/**
 * GET /results/exams/:id/allocations
 * Room allocations for the admin editor, flat (client groups by sitting).
 */
router.get('/exams/:id/allocations', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [exam] = await sql`
    SELECT id, allocation_params FROM exams
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const allocations = await sql`
    SELECT
      era.id, era.exam_date::text AS exam_date, era.session_start::text AS session_start,
      era.room_id, r.name AS room_name, r.row_count AS rows, r.column_count AS columns, r.capacity,
      era.invigilator_staff_id, p.display_name AS invigilator_name,
      (SELECT COUNT(*)::int FROM exam_seat_assignments esa
        WHERE esa.room_allocation_id = era.id AND esa.deleted_at IS NULL) AS seats_count,
      (SELECT string_agg(DISTINCT c.name, ', ') FROM exam_seat_assignments esa
        JOIN classes c ON esa.class_id = c.id
        WHERE esa.room_allocation_id = era.id AND esa.deleted_at IS NULL) AS class_names
    FROM exam_room_allocations era
    JOIN exam_rooms r ON era.room_id = r.id
    LEFT JOIN staff st ON era.invigilator_staff_id = st.id
    LEFT JOIN persons p ON st.person_id = p.id
    WHERE era.exam_id = ${id} AND era.school_id = ${req.schoolId} AND era.deleted_at IS NULL
    ORDER BY era.exam_date, era.session_start, r.name
  `;

  return sendSuccess(res, req.schoolId, {
    allocations,
    allocation_params: exam.allocation_params,
  });
}));

/**
 * POST /results/exams/:id/allocations
 * Manually add an (empty) room to a sitting. { exam_date, session_start?, room_id }
 */
router.post('/exams/:id/allocations', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { exam_date, session_start, room_id } = req.body || {};
  if (!exam_date || !room_id) {
    return res.status(400).json({ error: 'exam_date and room_id are required' });
  }
  const [exam] = await sql`
    SELECT id FROM exams WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const [room] = await sql`
    SELECT id FROM exam_rooms WHERE id = ${room_id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
  if (!room) return res.status(404).json({ error: 'Room not found' });

  try {
    const [alloc] = await sql`
      INSERT INTO exam_room_allocations (school_id, exam_id, exam_date, session_start, room_id)
      VALUES (${req.schoolId}, ${id}, ${exam_date}, ${sessionKey(session_start)}, ${room_id})
      RETURNING id
    `;
    return sendSuccess(res, req.schoolId, { message: 'Room added to sitting', allocation_id: alloc.id }, 201);
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(400).json({ error: 'This room is already allocated for that sitting' });
    }
    throw err;
  }
}));

/**
 * GET /results/exam-allocations/:id/students
 * Seat list of one room in one sitting.
 */
router.get('/exam-allocations/:id/students', requirePermission('exams.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [alloc] = await sql`
    SELECT id FROM exam_room_allocations
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
  if (!alloc) return res.status(404).json({ error: 'Allocation not found' });

  const students = await sql`
    SELECT esa.id AS seat_id, esa.seat_no, esa.student_enrollment_id,
           c.name AS class_name, sec.name AS section_name,
           se.roll_number, p.display_name, s.admission_no
    FROM exam_seat_assignments esa
    JOIN student_enrollments se ON esa.student_enrollment_id = se.id
    JOIN class_sections cs ON se.class_section_id = cs.id
    JOIN sections sec ON cs.section_id = sec.id
    JOIN classes c ON esa.class_id = c.id
    JOIN students s ON se.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    WHERE esa.room_allocation_id = ${id} AND esa.school_id = ${req.schoolId} AND esa.deleted_at IS NULL
    ORDER BY esa.seat_no NULLS LAST, p.display_name
  `;
  return sendSuccess(res, req.schoolId, students);
}));

/**
 * PATCH /results/exam-allocations/:id  { invigilator_staff_id: uuid|null }
 */
router.patch('/exam-allocations/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const staffId = req.body?.invigilator_staff_id ?? null;

  if (staffId) {
    const [staffRow] = await sql`
      SELECT id FROM staff WHERE id = ${staffId} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    `;
    if (!staffRow) return res.status(404).json({ error: 'Staff member not found' });
  }

  try {
    const [updated] = await sql`
      UPDATE exam_room_allocations
      SET invigilator_staff_id = ${staffId}
      WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
      RETURNING id, invigilator_staff_id
    `;
    if (!updated) return res.status(404).json({ error: 'Allocation not found' });
    return sendSuccess(res, req.schoolId, { message: 'Invigilator updated', allocation: updated });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(400).json({ error: 'This staff member already invigilates another room in the same sitting' });
    }
    throw err;
  }
}));

/**
 * DELETE /results/exam-allocations/:id — only when the room has no seated students.
 */
router.delete('/exam-allocations/:id', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [hasSeats] = await sql`
    SELECT 1 FROM exam_seat_assignments
    WHERE room_allocation_id = ${id} AND deleted_at IS NULL LIMIT 1
  `;
  if (hasSeats) {
    return res.status(400).json({ error: 'Move the seated students out before removing this room' });
  }
  const [deleted] = await sql`
    UPDATE exam_room_allocations SET deleted_at = now()
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    RETURNING id
  `;
  if (!deleted) return res.status(404).json({ error: 'Allocation not found' });
  return sendSuccess(res, req.schoolId, { message: 'Room removed from sitting' });
}));

/**
 * POST /results/exam-seats/:id/move  { to_allocation_id }
 * Move one student to another room of the same sitting.
 */
router.post('/exam-seats/:id/move', requirePermission('exams.manage'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { to_allocation_id } = req.body || {};
  if (!to_allocation_id) return res.status(400).json({ error: 'to_allocation_id is required' });

  const [seat] = await sql`
    SELECT esa.id, esa.exam_id, esa.exam_date, esa.session_start, esa.room_allocation_id
    FROM exam_seat_assignments esa
    WHERE esa.id = ${id} AND esa.school_id = ${req.schoolId} AND esa.deleted_at IS NULL
  `;
  if (!seat) return res.status(404).json({ error: 'Seat not found' });
  if (String(seat.room_allocation_id) === String(to_allocation_id)) {
    return res.status(400).json({ error: 'Student is already in that room' });
  }

  const [target] = await sql`
    SELECT era.id, era.exam_id, era.exam_date, era.session_start, r.capacity,
           (SELECT COUNT(*)::int FROM exam_seat_assignments x
             WHERE x.room_allocation_id = era.id AND x.deleted_at IS NULL) AS seats_count,
           (SELECT COALESCE(MAX(x.seat_no), 0) FROM exam_seat_assignments x
             WHERE x.room_allocation_id = era.id AND x.deleted_at IS NULL) AS max_seat
    FROM exam_room_allocations era
    JOIN exam_rooms r ON era.room_id = r.id
    WHERE era.id = ${to_allocation_id} AND era.school_id = ${req.schoolId} AND era.deleted_at IS NULL
  `;
  if (!target) return res.status(404).json({ error: 'Target room allocation not found' });
  if (
    String(target.exam_id) !== String(seat.exam_id) ||
    String(target.exam_date) !== String(seat.exam_date) ||
    String(target.session_start) !== String(seat.session_start)
  ) {
    return res.status(400).json({ error: 'Target room belongs to a different sitting' });
  }
  if (target.seats_count >= target.capacity) {
    return res.status(400).json({ error: 'Target room is already full' });
  }

  const [moved] = await sql`
    UPDATE exam_seat_assignments
    SET room_allocation_id = ${to_allocation_id}, seat_no = ${Number(target.max_seat) + 1}
    WHERE id = ${id} AND school_id = ${req.schoolId}
    RETURNING id, room_allocation_id, seat_no
  `;
  return sendSuccess(res, req.schoolId, { message: 'Student moved', seat: moved });
}));

/**
 * GET /results/exam-timetable/my-duties
 * Staff read: invigilation duties for published exams.
 */
router.get('/exam-timetable/my-duties', requireAuth, asyncHandler(async (req, res) => {
  const [staff] = await sql`
    SELECT st.id
    FROM staff st
    JOIN persons p ON st.person_id = p.id
    JOIN users u ON u.person_id = p.id
    WHERE u.id = ${req.user.id} AND st.school_id = ${req.schoolId}
  `;
  if (!staff) {
    return res.status(404).json({ error: 'Staff profile not found' });
  }

  const duties = await sql`
    SELECT
      era.id, era.exam_date::text AS exam_date, era.session_start::text AS session_start,
      e.id AS exam_id, e.name AS exam_name, e.name_te AS exam_name_te, e.exam_type,
      r.name AS room_name,
      (SELECT COUNT(*)::int FROM exam_seat_assignments esa
        WHERE esa.room_allocation_id = era.id AND esa.deleted_at IS NULL) AS seats_count,
      (SELECT string_agg(DISTINCT c.name, ', ') FROM exam_seat_assignments esa
        JOIN classes c ON esa.class_id = c.id
        WHERE esa.room_allocation_id = era.id AND esa.deleted_at IS NULL) AS class_names,
      (SELECT MAX(es2.end_time)::text FROM exam_subjects es2
        WHERE es2.exam_id = e.id AND es2.exam_date = era.exam_date
          AND COALESCE(es2.start_time, '00:00'::time) = era.session_start
          AND es2.deleted_at IS NULL) AS session_end
    FROM exam_room_allocations era
    JOIN exams e ON era.exam_id = e.id
    JOIN exam_rooms r ON era.room_id = r.id
    WHERE era.school_id = ${req.schoolId}
      AND era.invigilator_staff_id = ${staff.id}
      AND era.deleted_at IS NULL
      AND e.deleted_at IS NULL
      AND e.status <> 'cancelled'
      AND e.timetable_published = TRUE
    ORDER BY era.exam_date, era.session_start
  `;
  return sendSuccess(res, req.schoolId, duties);
}));

/**
 * GET /results/exam-timetable/my-allocations?student_id=
 * Student/parent read: the student's room + seat for published exams.
 */
router.get('/exam-timetable/my-allocations', requireAuth, asyncHandler(async (req, res) => {
  const { student_id } = req.query;
  if (!student_id) return res.status(400).json({ error: 'student_id is required' });

  const [student] = await sql`
    SELECT id FROM students
    WHERE id = ${student_id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
  if (!student) return res.status(404).json({ error: 'Student not found' });

  const seats = await sql`
    SELECT esa.exam_id, esa.exam_date::text AS exam_date,
           esa.session_start::text AS session_start,
           esa.seat_no, r.name AS room_name
    FROM exam_seat_assignments esa
    JOIN student_enrollments se ON esa.student_enrollment_id = se.id
    JOIN exam_room_allocations era ON esa.room_allocation_id = era.id
    JOIN exam_rooms r ON era.room_id = r.id
    JOIN exams e ON esa.exam_id = e.id
    WHERE esa.school_id = ${req.schoolId}
      AND se.student_id = ${student_id}
      AND esa.deleted_at IS NULL
      AND era.deleted_at IS NULL
      AND e.deleted_at IS NULL
      AND e.timetable_published = TRUE
    ORDER BY esa.exam_date, esa.session_start
  `;
  return sendSuccess(res, req.schoolId, seats);
}));

export default router;
