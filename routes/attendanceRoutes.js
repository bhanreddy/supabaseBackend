import { randomUUID } from 'node:crypto';
import { selfAttendanceAccess } from '../middleware/selfAttendance.js';
import express from 'express';
import sql from '../db.js';
import { requirePermission, requireAuth } from '../middleware/auth.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../utils/activeStudentFilter.js';
import { shouldSendAttendanceNotification } from '../services/attendanceNotificationService.js';
import { getAttendanceRiskInsights, updateStudentIntervention } from '../services/attendanceRiskService.js';
import { emitSchoolEvent, AUTOMATION_EVENTS } from '../services/automationEventService.js';

const router = express.Router();
import { sendNotificationToUsers } from '../services/notificationService.js';
import { queueWhatsAppMessages } from '../services/whatsappService.js';
import { recordAdminAttendanceBatch } from '../services/staffAttendanceV2Service.js';
import { resolveSchoolDay } from '../services/workingDayResolver.js';
import { enrichStudentsWithStreaks } from '../services/attendanceStreakService.js';
import { attendanceCalendarSchema, requireAttendanceCalendarSchema } from '../services/attendanceCalendarSchema.js';

const ATTENDANCE_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Resolve a YYYY-MM-DD value to the timetable weekday without timezone drift. */
function weekdayForAttendanceDate(rawDate) {
  const value = String(rawDate || '');
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00.000Z`)
    : new Date(value);
  const index = Number.isNaN(parsed.getTime()) ? new Date().getDay() : parsed.getUTCDay();
  return ATTENDANCE_DAYS[index];
}

/**
 * The weekday whose timetable template applies to a given calendar date.
 *
 * Uniform schools keep a single template stored on Monday (Tue–Sat rows are
 * deleted on switch), so slot-based attendance detection must always look at
 * Monday regardless of the real weekday — otherwise no teacher-based class is
 * found Tue–Sat and only class teachers (via the static fallback) can mark.
 * Per-day schools store a row per weekday, so we use the real weekday.
 */
async function timetableDayForDate(schoolId, rawDate) {
  try {
    const dayStatus = await resolveSchoolDay(schoolId, rawDate);
    if (dayStatus?.timetableOverride) {
      return dayStatus.timetableOverride;
    }
  } catch (e) {}

  const [row] = await sql`SELECT timetable_mode FROM schools WHERE id = ${schoolId}`;
  return row?.timetable_mode === 'per_day'
    ? weekdayForAttendanceDate(rawDate)
    : 'monday';
}

/**
 * Resolve which half-day session ('morning' | 'afternoon') a mark applies to.
 * The frontend should send it explicitly; if omitted we fall back to the wall
 * clock — before 13:00 counts as the morning (first period) session, otherwise
 * the afternoon (first period after lunch) session.
 */
function resolveSession(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'morning' || s === 'afternoon') return s;
  return new Date().getHours() < 13 ? 'morning' : 'afternoon';
}

/**
 * sort_order of the first teaching period after lunch.
 * Slots store period_number = periods.sort_order, so matching by period_number
 * is more reliable than comparing slot start_time to lunch end (slot times can
 * drift, and a default 13:00 cutoff misses Period 6 when lunch ends at 12:45).
 */
function firstAfternoonPeriodNumber(schoolId) {
  return sql`
    (
      SELECT p.sort_order
      FROM periods p
      WHERE p.school_id = ${schoolId}
        AND COALESCE(p.is_break, false) = false
        AND p.sort_order > COALESCE(
          -- Prefer an explicitly-named lunch period
          (SELECT sort_order FROM periods
            WHERE school_id = ${schoolId} AND name ILIKE '%lunch%'
            ORDER BY sort_order DESC LIMIT 1),
          -- else the longest break (midday break, whatever it's named)
          (SELECT sort_order FROM periods
            WHERE school_id = ${schoolId} AND is_break = true
            ORDER BY (end_time - start_time) DESC, start_time LIMIT 1),
          -- else treat periods starting at/after 13:00 as afternoon
          (SELECT MIN(sort_order) - 1 FROM periods
            WHERE school_id = ${schoolId}
              AND COALESCE(is_break, false) = false
              AND start_time >= TIME '13:00')
        )
      ORDER BY p.sort_order
      LIMIT 1
    )
  `;
}

/**
 * Auto-detect which class section a teacher should mark for the given session.
 *   morning   → their assigned class-teacher section, then their period-1 section
 *   afternoon → the class where they teach the first period AFTER lunch
 * An exact-date substitution always wins. For morning attendance, the assigned
 * class-teacher section must win over another period-1 subject slot: a class
 * teacher can teach period 1 in a different section, and sending them there
 * makes their own class disappear. Afternoon does NOT use a class-teacher
 * fallback — a teacher with no post-lunch first period gets no afternoon class,
 * rather than wrongly reusing their morning class.
 * Returns the class_section_id (uuid) or null.
 */
async function detectSubstitutionClassForSession(
  exec,
  { staffId, yearId, schoolId, session, date }
) {
  const [row] = session === 'afternoon'
    ? await exec`
        SELECT ts.class_section_id AS id
        FROM timetable_substitutions cover
        JOIN timetable_slots ts ON ts.id = cover.timetable_slot_id
        JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = ${schoolId}
        WHERE cover.school_id = ${schoolId}
          AND cover.academic_year_id = ${yearId}
          AND cover.substitution_date = ${date}
          AND cover.substitute_teacher_id = ${staffId}
          AND cover.period_number = ${firstAfternoonPeriodNumber(schoolId)}
          AND cover.cancelled_at IS NULL
        ORDER BY cover.created_at DESC
        LIMIT 1
      `
    : await exec`
        SELECT ts.class_section_id AS id
        FROM timetable_substitutions cover
        JOIN timetable_slots ts ON ts.id = cover.timetable_slot_id
        JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = ${schoolId}
        WHERE cover.school_id = ${schoolId}
          AND cover.academic_year_id = ${yearId}
          AND cover.substitution_date = ${date}
          AND cover.substitute_teacher_id = ${staffId}
          AND cover.period_number = 1
          AND cover.cancelled_at IS NULL
        ORDER BY cover.created_at DESC
        LIMIT 1
      `;
  return row?.id || null;
}

async function detectClassSectionForSession(
  exec,
  { staffId, yearId, schoolId, session, dayOfWeek, date }
) {
  // Exact-date cover duty takes precedence over the permanent timetable.
  // Tomorrow this query naturally returns nothing and the normal teacher
  // assignment resumes without a cleanup job.
  const substitutionClass = await detectSubstitutionClassForSession(exec, {
    staffId, yearId, schoolId, session, date,
  });
  if (substitutionClass) return substitutionClass;

  if (session === 'afternoon') {
    // Afternoon belongs to the teacher of the FIRST period after lunch. Strict:
    // no class-teacher fallback (that's what made the morning class reappear here).
    const [row] = await exec`
      SELECT ts.class_section_id AS id
      FROM timetable_slots ts
      JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = ${schoolId}
      WHERE ts.teacher_id = ${staffId}
        AND ts.academic_year_id = ${yearId}
        AND ts.period_number = ${firstAfternoonPeriodNumber(schoolId)}
        AND LOWER(ts.day_of_week::text) = ${dayOfWeek}
        AND ts.deleted_at IS NULL
      ORDER BY ts.class_section_id
      LIMIT 1
    `;
    return row?.id || null;
  }

  // Morning: class teachers must see their own section even when they also
  // teach Period 1 in another section. This is intentionally before the
  // Period-1 lookup; the latter remains the fallback for subject teachers.
  const [classTeacherRow] = await exec`
    SELECT id FROM class_sections
    WHERE class_teacher_id = ${staffId}
      AND academic_year_id = ${yearId}
      AND school_id = ${schoolId}
      AND deleted_at IS NULL
    ORDER BY id
    LIMIT 1
  `;
  if (classTeacherRow) return classTeacherRow.id;

  // Non-class-teacher morning attendance belongs to their Period-1 section.
  const [row] = await exec`
    SELECT ts.class_section_id AS id
    FROM timetable_slots ts
    JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = ${schoolId}
    WHERE ts.teacher_id = ${staffId}
      AND ts.academic_year_id = ${yearId}
      AND ts.period_number = 1
      AND LOWER(ts.day_of_week::text) = ${dayOfWeek}
      AND ts.deleted_at IS NULL
    ORDER BY ts.class_section_id
    LIMIT 1
  `;
  return row?.id || null;
}

/** Exact-date capability granted by an active cover assignment. */
async function isSubstitutionAuthorizedForSession(
  exec,
  { staffId, classSectionId, schoolId, session, date }
) {
  const [cover] = session === 'afternoon'
    ? await exec`
        SELECT 1 AS ok
        FROM timetable_substitutions substitution
        JOIN timetable_slots ts ON ts.id = substitution.timetable_slot_id
        WHERE substitution.school_id = ${schoolId}
          AND substitution.substitution_date = ${date}
          AND substitution.substitute_teacher_id = ${staffId}
          AND substitution.period_number = ${firstAfternoonPeriodNumber(schoolId)}
          AND substitution.cancelled_at IS NULL
          AND ts.class_section_id = ${classSectionId}
        LIMIT 1
      `
    : await exec`
        SELECT 1 AS ok
        FROM timetable_substitutions substitution
        JOIN timetable_slots ts ON ts.id = substitution.timetable_slot_id
        WHERE substitution.school_id = ${schoolId}
          AND substitution.substitution_date = ${date}
          AND substitution.substitute_teacher_id = ${staffId}
          AND substitution.period_number = 1
          AND substitution.cancelled_at IS NULL
          AND ts.class_section_id = ${classSectionId}
        LIMIT 1
      `;
  return Boolean(cover);
}

/**
 * Is this teacher allowed to mark the given class section for the given session?
 *   morning   → static class teacher OR period-1 subject teacher
 *   afternoon → static class teacher OR first-period-after-lunch subject teacher
 */
async function isAuthorizedForSession(
  exec,
  { staffId, classSectionId, schoolId, session, dayOfWeek, date }
) {
  const hasSubstitution = await isSubstitutionAuthorizedForSession(exec, {
    staffId, classSectionId, schoolId, session, date,
  });
  if (hasSubstitution) return true;

  if (session === 'afternoon') {
    const [row] = await exec`
      SELECT 1 AS ok FROM class_sections
        WHERE id = ${classSectionId} AND school_id = ${schoolId} AND class_teacher_id = ${staffId}
      UNION ALL
      SELECT 1 AS ok FROM timetable_slots ts
        WHERE ts.class_section_id = ${classSectionId}
          AND ts.teacher_id = ${staffId}
          AND ts.period_number = ${firstAfternoonPeriodNumber(schoolId)}
          AND LOWER(ts.day_of_week::text) = ${dayOfWeek}
          AND ts.deleted_at IS NULL
      LIMIT 1
    `;
    return !!row;
  }

  const [row] = await exec`
    SELECT 1 AS ok FROM class_sections cs
      WHERE cs.id = ${classSectionId} AND cs.school_id = ${schoolId} AND cs.class_teacher_id = ${staffId}
    UNION ALL
    SELECT 1 AS ok FROM timetable_slots ts
      WHERE ts.class_section_id = ${classSectionId}
        AND ts.teacher_id = ${staffId} AND ts.period_number = 1
        AND LOWER(ts.day_of_week::text) = ${dayOfWeek}
        AND ts.deleted_at IS NULL
    LIMIT 1
  `;
  return !!row;
}

/**
 * GET /attendance
 * Get attendance records with filters
 * Query params: date, class_section_id, student_id, from_date, to_date
 */
router.get('/', requirePermission('attendance.view'), asyncHandler(async (req, res) => {
  const { date, class_section_id, student_id, from_date, to_date, lastSyncedAt, page = 1 } = req.query;
  const classListLimit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '200'), 10) || 200));
  const listLimit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
  const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
  const offset = (pageNum - 1) * listLimit;

  // Build dynamic query based on filters
  let attendance;

  if (date && class_section_id) {
    // Get full student list with attendance for a specific date and class
    const studentList = await sql`
      SELECT
        da.id, da.attendance_date, da.status, da.morning_status, da.afternoon_status, da.marked_at,
        s.id as student_id, s.admission_no, s.admission_date, se.roll_number, se.start_date, se.id as enrollment_id,
        p.display_name as student_name, p.photo_url,
        marker.display_name as marked_by_name
      FROM student_enrollments se
      JOIN students s ON se.student_id = s.id
      JOIN persons p ON s.person_id = p.id
      LEFT JOIN daily_attendance da ON da.student_enrollment_id = se.id 
        AND da.attendance_date = ${date}
        AND da.deleted_at IS NULL
      LEFT JOIN users u ON da.marked_by = u.id
      LEFT JOIN persons marker ON u.person_id = marker.id
      WHERE se.class_section_id = ${class_section_id}
        AND se.school_id = ${req.schoolId}
        AND se.status = 'active'
        AND ${date}::date BETWEEN se.start_date AND COALESCE(se.end_date, '9999-12-31'::date)
        AND se.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
        AND s.school_id = ${req.schoolId}
        ${lastSyncedAt ? sql`AND (da.updated_at >= ${lastSyncedAt} OR da.marked_at >= ${lastSyncedAt})` : sql``}
      ORDER BY se.roll_number ASC NULLS LAST, p.display_name ASC
      LIMIT ${classListLimit}
    `;

    attendance = await enrichStudentsWithStreaks(sql, {
      schoolId: req.schoolId,
      classSectionId: class_section_id,
      targetDate: date,
      students: studentList,
    });
  } else if (student_id && from_date && to_date) {
    // Get attendance history for a student
    attendance = await sql`
      SELECT 
        da.id, da.attendance_date, da.status, da.marked_at,
        c.name as class_name, sec.name as section_name
      FROM daily_attendance da
      JOIN student_enrollments se ON da.student_enrollment_id = se.id
      JOIN class_sections cs ON se.class_section_id = cs.id
      JOIN classes c ON cs.class_id = c.id
      JOIN sections sec ON cs.section_id = sec.id
      WHERE se.student_id = ${student_id}
        AND se.school_id = ${req.schoolId}
        AND da.school_id = ${req.schoolId}
        AND da.attendance_date BETWEEN ${from_date} AND ${to_date}
        AND da.deleted_at IS NULL
        ${lastSyncedAt ? sql`AND (da.updated_at >= ${lastSyncedAt} OR da.marked_at >= ${lastSyncedAt})` : sql``}
      ORDER BY da.attendance_date DESC
      LIMIT ${listLimit} OFFSET ${offset}
    `;
  } else if (date) {
    // Get all attendance for a date
    attendance = await sql`
      SELECT 
        da.id, da.attendance_date, da.status,
        s.id as student_id, s.admission_no,
        p.display_name as student_name,
        c.name as class_name, sec.name as section_name
      FROM daily_attendance da
      JOIN student_enrollments se ON da.student_enrollment_id = se.id
      JOIN students s ON se.student_id = s.id
      JOIN persons p ON s.person_id = p.id
      JOIN class_sections cs ON se.class_section_id = cs.id
      JOIN classes c ON cs.class_id = c.id
      JOIN sections sec ON cs.section_id = sec.id
      WHERE da.attendance_date = ${date}
        AND da.deleted_at IS NULL
        AND s.school_id = ${req.schoolId}
      ORDER BY c.name, sec.name, p.display_name
      LIMIT ${listLimit} OFFSET ${offset}
    `;
  } else {
    return res.status(400).json({
      error: 'Please provide filters: date, or (student_id + from_date + to_date)'
    });
  }

  return sendSuccess(res, req.schoolId, attendance);
}));

/**
 * POST /attendance
 * Mark attendance (bulk)
 * Body: { class_section_id, date, attendance: [{ student_id, status }] }
 */
// Mark attendance (bulk)
router.post('/', requireAuth, asyncHandler(async (req, res) => {
  let { class_section_id, date, attendance, records, session } = req.body;
  if (!attendance && records) attendance = records;
  const isAdmin = req.user?.roles.includes('admin');

  if (!date || !attendance || !Array.isArray(attendance)) {
    return res.status(400).json({
      error: 'date and attendance array are required'
    });
  }

  // Which half-day session this mark applies to. Each session is worth half a
  // day; the DB trigger derives the overall day status from both sessions.
  session = resolveSession(session);
  const sessionColumn = session === 'afternoon' ? 'afternoon_status' : 'morning_status';
  const dayOfWeek = await timetableDayForDate(req.schoolId, date);

  // Resolve the teacher's staff id once (needed for detection + authorization).
  let staff = null;
  if (!isAdmin) {
    [staff] = await sql`SELECT id FROM staff WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId}`;
  }

  // 1. Automatic Detection for Teachers (session-aware)
  if (!class_section_id && !isAdmin) {
    const [currentYear] = await sql`SELECT id FROM academic_years WHERE now() BETWEEN start_date AND end_date AND school_id = ${req.schoolId} LIMIT 1`;
    if (staff && currentYear) {
      class_section_id = await detectClassSectionForSession(sql, {
        staffId: staff.id, yearId: currentYear.id, schoolId: req.schoolId,
        session, dayOfWeek, date,
      });
    }
  }

  if (!class_section_id) {
    return res.status(400).json({ error: 'class_section_id is required' });
  }

  // Resolve after class detection so a class-only holiday cannot close other classes.
  const dayStatus = await resolveSchoolDay(req.schoolId, date, sql, { classSectionId: class_section_id });
  if (!dayStatus.attendanceAllowed && (dayStatus.enhanced || (dayStatus.isHoliday && !req.body.override_holiday && !isAdmin))) {
    return res.status(400).json({ error: `Attendance is not expected on ${date}: ${dayStatus.reason}. Configure an authorized special working day before marking.`,
      code: 'HOLIDAY_ATTENDANCE_DISABLED', holiday: dayStatus.holidayTitle });
  }

  // 2. Strict Authorization: Verify User may mark THIS session (unless Admin).
  //    Morning → class teacher / period-1 teacher.
  //    Afternoon → class teacher / first-period-after-lunch teacher.
  if (!isAdmin) {
    const hasPermanentPermission = req.user.permissions.includes('attendance.mark');
    const hasExactDateCover = staff && await isSubstitutionAuthorizedForSession(sql, {
      staffId: staff.id, classSectionId: class_section_id, schoolId: req.schoolId,
      session, date,
    });
    if (!hasPermanentPermission && !hasExactDateCover) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }

    const authorized = staff && await isAuthorizedForSession(sql, {
      staffId: staff.id, classSectionId: class_section_id, schoolId: req.schoolId,
      session, dayOfWeek, date,
    });
    if (!authorized) {
      const who = session === 'afternoon'
        ? 'the Class Teacher (or the teacher of the first period after lunch)'
        : 'the Class Teacher (or the Period 1 Subject Teacher)';
      return res.status(403).json({ error: `Only ${who} can mark ${session} attendance for this class` });
    }
  }

  const markedBy = req.user?.internal_id || null;

  const { results, changedResults } = await sql.begin(async (tx) => {
    const rows = (attendance || [])
      .filter((r) => r?.student_id && r?.status)
      .map((r) => ({ student_id: String(r.student_id), status: r.status }));
    const lastByStudent = new Map();
    for (const r of rows) {
      lastByStudent.set(r.student_id, r.status);
    }
    const studentIds = [...lastByStudent.keys()];
    if (studentIds.length === 0) return { results: [], changedResults: [] };

    const enrollments = await tx`
      SELECT se.id AS enrollment_id, se.student_id
      FROM student_enrollments se
      JOIN students s ON s.id = se.student_id
        AND s.school_id = ${req.schoolId}
        AND s.deleted_at IS NULL
        AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
      WHERE se.class_section_id = ${class_section_id}
        AND se.school_id = ${req.schoolId}
        AND se.status = 'active'
        AND ${date}::date BETWEEN se.start_date AND COALESCE(se.end_date, '9999-12-31'::date)
        AND se.deleted_at IS NULL
        AND se.student_id = ANY(${studentIds}::uuid[])
    `;
    if (enrollments.length !== studentIds.length) {
      const validStudentIds = new Set(enrollments.map((e) => String(e.student_id)));
      const rejectedStudentIds = studentIds.filter((studentId) => !validStudentIds.has(studentId));
      const rejectedStudents = await tx`
        SELECT p.display_name
        FROM students s
        JOIN persons p ON p.id = s.person_id
        WHERE s.id = ANY(${rejectedStudentIds}::uuid[])
          AND s.school_id = ${req.schoolId}
        ORDER BY p.display_name
      `;
      const names = rejectedStudents.map((student) => student.display_name).join(', ');
      const error = new Error(
        `${names || 'One or more students'} cannot be submitted for the selected date. Unmark ${rejectedStudents.length === 1 ? 'that student' : 'those students'} and submit the remaining attendance.`
      );
      error.status = 409;
      throw error;
    }
    const eMap = new Map(enrollments.map((e) => [String(e.student_id), e.enrollment_id]));
    const envIds = [];
    const statuses = [];
    for (const sid of studentIds) {
      const eid = eMap.get(sid);
      if (!eid) continue;
      envIds.push(eid);
      statuses.push(lastByStudent.get(sid));
    }
    if (envIds.length === 0) return { results: [], changedResults: [] };

    // Write only the current session's column; the other session (if already
    // marked earlier today) is preserved. `status` is seeded here but the
    // compute_attendance_day_status() trigger derives the authoritative overall
    // value from both session columns.
    const upserted = await tx`
      INSERT INTO daily_attendance (
        school_id, student_enrollment_id, attendance_date,
        ${sql(sessionColumn)}, status, marked_by, updated_at, deleted_at
      )
      SELECT
        ${req.schoolId},
        u.enrollment_id,
        ${date}::date,
        u.status::attendance_status_enum,
        u.status::attendance_status_enum,
        ${markedBy},
        NOW(),
        NULL
      FROM unnest(
        ${envIds}::uuid[],
        ${statuses}::text[]
      ) AS u(enrollment_id, status)
      ON CONFLICT (student_enrollment_id, attendance_date)
      WHERE deleted_at IS NULL
      DO UPDATE SET
        ${sql(sessionColumn)} = EXCLUDED.${sql(sessionColumn)},
        marked_by = EXCLUDED.marked_by,
        updated_at = NOW(),
        deleted_at = NULL
      WHERE daily_attendance.${sql(sessionColumn)} IS DISTINCT FROM EXCLUDED.${sql(sessionColumn)}
      RETURNING id, status, morning_status, afternoon_status, student_enrollment_id
    `;
    // Only inserted/changed rows are returned by the conditional upsert. Read
    // all submitted rows so unchanged records still count as successfully saved
    // (including retries from the offline queue).
    const saved = await tx`
      SELECT id, status, morning_status, afternoon_status, student_enrollment_id
      FROM daily_attendance
      WHERE school_id = ${req.schoolId}
        AND student_enrollment_id = ANY(${envIds}::uuid[])
        AND attendance_date = ${date}::date
        AND deleted_at IS NULL
    `;
    const changedIds = new Set(upserted.map((row) => String(row.id)));
    const invStudent = new Map(enrollments.map((e) => [String(e.enrollment_id), String(e.student_id)]));
    const results = saved.map((row) => ({
      student_id: invStudent.get(String(row.student_enrollment_id)),
      id: row.id,
      status: row.status,
      morning_status: row.morning_status,
      afternoon_status: row.afternoon_status,
      // The status the teacher just submitted for this session (drives notifications).
      session_status: session === 'afternoon' ? row.afternoon_status : row.morning_status,
    }));
    return {
      results,
      changedResults: results.filter((row) => changedIds.has(String(row.id))),
    };
  });

  // ... (Database transaction successful)

  // 3. Trigger Notifications (Async - Fire & Forget)
  // We do not await this to return the response quickly, or we can await if we want to ensure log consistency.
  // Given "stabilization", we should probably await inside a try/catch or just promise-chain it.
  // The user requirement says "Trigger notification only after successful DB operation".
  // We will run this *after* the response or asynchronously before sending response if fast enough.
  // For reliability, let's await it but catch errors so we don't fail the request.

  (async () => {
    try {
      if (changedResults.length === 0) return;

      const studentIds = changedResults.map((r) => r.student_id).filter(Boolean);
      for (const sid of studentIds) {
        emitSchoolEvent(AUTOMATION_EVENTS.STUDENT_ATTENDANCE_RISK_CHANGED, { schoolId: req.schoolId, studentId: sid });
      }

      // Back-dated attendance may be entered or corrected in bulk, but families
      // must only be alerted for the school's current calendar date.
      const isToday = await shouldSendAttendanceNotification({
        schoolId: req.schoolId,
        attendanceDate: date,
        db: sql,
      });
      if (!isToday) return;

      const notificationDate = date;

      const allTargetUsers = await sql`
        SELECT u.id as user_id, s.id as student_id, 'student'::text as role
        FROM students s
        JOIN users u ON s.person_id = u.person_id AND u.school_id = ${req.schoolId}
        WHERE s.id = ANY(${studentIds}::uuid[])
          AND s.school_id = ${req.schoolId}
          AND u.account_status = 'active'

        UNION ALL

        SELECT u.id as user_id, sp.student_id, 'parent'::text as role
        FROM student_parents sp
        JOIN parents p ON sp.parent_id = p.id AND p.school_id = ${req.schoolId}
        JOIN users u ON p.person_id = u.person_id AND u.school_id = ${req.schoolId}
        WHERE sp.student_id = ANY(${studentIds}::uuid[])
          AND sp.school_id = ${req.schoolId}
          AND u.account_status = 'active'
      `;

      if (allTargetUsers.length === 0) return;

      // Notify based on the status just marked for THIS session, not the derived
      // overall day status (which may still be pending the other session).
      const statusByStudent = new Map(changedResults.map((r) => [String(r.student_id), r.session_status]));
      const absentUserIds = [];
      const presentUserIds = [];

      for (const u of allTargetUsers) {
        const status = statusByStudent.get(String(u.student_id));
        if (!status) continue;
        if (String(status).toLowerCase() === 'absent') {
          absentUserIds.push(u.user_id);
        } else {
          presentUserIds.push(u.user_id);
        }
      }

      const sends = [];
      if (absentUserIds.length > 0) {
        sends.push(
          sendNotificationToUsers([...new Set(absentUserIds)], 'ATTENDANCE_ABSENT', { date: notificationDate })
        );
        sends.push(queueWhatsAppMessages({
          schoolId: req.schoolId,
          eventType: 'ATTENDANCE_ABSENT',
          eventKey: `attendance:${notificationDate}:${session}`,
          candidates: allTargetUsers.filter(({ role, student_id }) => role === 'parent'
            && String(statusByStudent.get(String(student_id))).toLowerCase() === 'absent'),
        }));
      }
      if (presentUserIds.length > 0) {
        sends.push(
          sendNotificationToUsers(
            [...new Set(presentUserIds)],
            'ATTENDANCE_PRESENT',
            { message: `Attendance marked for ${notificationDate}.` }
          )
        );
      }
      if (sends.length > 0) await Promise.all(sends);
    } catch (notificationError) {

    }
  })();

  return sendSuccess(res, req.schoolId, {
    message: `Attendance marked successfully (${session} session)`,
    session,
    count: results.length,
    records: results
  }, 201);
}));

/**
 * DELETE /attendance/day
 * Soft-delete every attendance row for one class on one calendar day
 * (both morning and afternoon). Used when a day was marked by mistake,
 * for example on a general holiday.
 * Query: class_section_id, date (YYYY-MM-DD)
 */
router.delete('/day', requireAuth, asyncHandler(async (req, res) => {
  const class_section_id = String(req.query.class_section_id || '');
  const date = String(req.query.date || '');
  const isAdmin = req.user?.roles.includes('admin');

  if (!class_section_id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'class_section_id and date (YYYY-MM-DD) are required' });
  }

  if (!isAdmin) {
    const [staff] = await sql`SELECT id FROM staff WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId}`;
    if (!staff) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    const hasPermanentPermission = req.user.permissions.includes('attendance.mark');
    const dayOfWeek = await timetableDayForDate(req.schoolId, date);
    const morningOk = await isAuthorizedForSession(sql, {
      staffId: staff.id, classSectionId: class_section_id, schoolId: req.schoolId,
      session: 'morning', dayOfWeek, date,
    });
    const afternoonOk = morningOk ? false : await isAuthorizedForSession(sql, {
      staffId: staff.id, classSectionId: class_section_id, schoolId: req.schoolId,
      session: 'afternoon', dayOfWeek, date,
    });
    if (!hasPermanentPermission && !morningOk && !afternoonOk) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    if (!morningOk && !afternoonOk) {
      return res.status(403).json({ error: 'Only a teacher of this class can clear attendance for this day' });
    }
  }

  const removed = await sql`
    UPDATE daily_attendance da
    SET deleted_at = NOW(), updated_at = NOW()
    FROM student_enrollments se
    WHERE da.student_enrollment_id = se.id
      AND da.school_id = ${req.schoolId}
      AND da.attendance_date = ${date}::date
      AND da.deleted_at IS NULL
      AND se.class_section_id = ${class_section_id}
      AND se.school_id = ${req.schoolId}
    RETURNING da.id, se.student_id
  `;

  for (const row of removed) {
    emitSchoolEvent(AUTOMATION_EVENTS.STUDENT_ATTENDANCE_RISK_CHANGED, {
      schoolId: req.schoolId,
      studentId: row.student_id,
    });
  }

  return sendSuccess(res, req.schoolId, {
    message: 'Attendance cleared for this day',
    date,
    count: removed.length,
  });
}));

/**
 * PUT /attendance/:id
 * Update single attendance record
 */
const updateStudentAttendance = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status, remarks, reason } = req.body;

  if (!status) {
    return res.status(400).json({ error: 'Status is required' });
  }

  const validStatuses = ['present', 'absent', 'late', 'half_day'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${validStatuses.join(', ')}` });
  }

  const suppliedReason = typeof reason === 'string' ? reason.trim() : '';
  if ((req.attendanceCorrectionRequiresReason || reason !== undefined) && !suppliedReason) {
    return res.status(400).json({ error: 'A correction reason is required for the audit history.' });
  }
  const schema = await attendanceCalendarSchema(sql);
  if (req.attendanceCorrectionRequiresReason) await requireAttendanceCalendarSchema(sql);
  const correctionReason = suppliedReason || 'Legacy client correction; no reason supplied';

  // Map the requested overall status onto both half-day sessions so the derived
  // `status` (recomputed by the trigger) matches what the editor intends:
  //   present  -> both sessions present   (full day)
  //   absent   -> both sessions absent
  //   half_day -> morning present, afternoon absent
  //   late     -> both sessions late
  const [morningStatus, afternoonStatus] = status === 'half_day'
    ? ['present', 'absent']
    : [status, status];

  const updated = await sql.begin(async tx => {
    const [previous] = await tx`SELECT * FROM daily_attendance WHERE id = ${id}
      AND school_id = ${req.schoolId} AND deleted_at IS NULL FOR UPDATE`;
    if (!previous) return null;
    const [row] = await tx`
    UPDATE daily_attendance
    SET
      morning_status = ${morningStatus},
      afternoon_status = ${afternoonStatus},
      remarks = COALESCE(${remarks ?? null}, remarks),
      ${schema.correction_reason ? tx`correction_reason = ${correctionReason},` : tx``}
      marked_by = ${req.user?.internal_id || req.user?.id},
      updated_at = NOW()
    WHERE id = ${id}
      AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
    RETURNING *
    `;
    // Before the feature migration, its audit trigger/column are absent. Keep
    // existing corrections usable and write the audit atomically ourselves.
    if (!schema.correction_reason) await tx`INSERT INTO audit_logs(school_id,user_id,action,entity,entity_id,details)
      VALUES(${req.schoolId},${req.user?.internal_id || req.user?.id},'UPDATE','daily_attendance',${id},
        ${tx.json({ old: previous, new: row, reason: correctionReason })})`;
    return row;
  });

  if (!updated) {
    return res.status(404).json({ error: 'Attendance record not found' });
  }

  if (updated.student_enrollment_id) {
    const [enrollment] = await sql`
      SELECT student_id FROM student_enrollments
      WHERE id = ${updated.student_enrollment_id} AND school_id = ${req.schoolId}
    `;
    if (enrollment?.student_id) {
      emitSchoolEvent(AUTOMATION_EVENTS.STUDENT_ATTENDANCE_RISK_CHANGED, {
        schoolId: req.schoolId,
        studentId: enrollment.student_id,
      });
    }
  }

  return sendSuccess(res, req.schoolId, { message: 'Attendance updated', attendance: updated });
});
// Existing installations send { status } only. Keep that authorized operation
// working and record the missing explanation explicitly in the audit history.
router.put('/:id', requirePermission('attendance.edit'), updateStudentAttendance);
// New correction clients use explicit reasons without imposing new mandatory
// request fields on previously released apps.
router.put('/:id/correction', requirePermission('attendance.edit'), (req, _res, next) => {
  req.attendanceCorrectionRequiresReason = true;
  next();
}, updateStudentAttendance);

/**
 * GET /attendance/summary
 * Get attendance summary/statistics
 * Query: student_id, class_section_id, academic_year_id, from_date, to_date
 */
router.get('/summary', requirePermission('attendance.view'), asyncHandler(async (req, res) => {
  const { student_id, class_section_id, from_date, to_date } = req.query;

  if (student_id) {
    // Student attendance summary
    const summary = await sql`
      SELECT
        COUNT(*) FILTER (WHERE da.status = 'present') as present_days,
        COUNT(*) FILTER (WHERE da.status = 'absent') as absent_days,
        COUNT(*) FILTER (WHERE da.status = 'late') as late_days,
        COUNT(*) FILTER (WHERE da.status = 'half_day') as half_days,
        COUNT(*) as total_days,
        -- Half days count as 0.5 of a present day (half + half = full day).
        (COUNT(*) FILTER (WHERE da.status = 'present')
          + 0.5 * COUNT(*) FILTER (WHERE da.status = 'half_day')) as effective_present_days,
        ROUND(
          (COUNT(*) FILTER (WHERE da.status = 'present')
            + 0.5 * COUNT(*) FILTER (WHERE da.status = 'half_day'))::numeric /
          NULLIF(COUNT(*), 0) * 100, 2
        ) as attendance_percentage
      FROM daily_attendance da
      JOIN student_enrollments se ON da.student_enrollment_id = se.id
      WHERE se.student_id = ${student_id}
        AND da.deleted_at IS NULL
        ${from_date ? sql`AND da.attendance_date >= ${from_date}` : sql``}
        ${to_date ? sql`AND da.attendance_date <= ${to_date}` : sql``}
    `;

    return sendSuccess(res, req.schoolId, summary[0]);
  } else if (class_section_id) {
    // Class attendance summary for a date range
    const summary = await sql`
      SELECT 
        da.attendance_date,
        COUNT(*) FILTER (WHERE da.status = 'present') as present,
        COUNT(*) FILTER (WHERE da.status = 'absent') as absent,
        COUNT(*) FILTER (WHERE da.status = 'late') as late,
        COUNT(*) FILTER (WHERE da.status = 'half_day') as half_day,
        COUNT(*) as total
      FROM daily_attendance da
      JOIN student_enrollments se ON da.student_enrollment_id = se.id
      WHERE se.class_section_id = ${class_section_id} AND school_id = ${req.schoolId}
        AND da.deleted_at IS NULL
        ${from_date ? sql`AND da.attendance_date >= ${from_date}` : sql``}
        ${to_date ? sql`AND da.attendance_date <= ${to_date}` : sql``}
      GROUP BY da.attendance_date
      ORDER BY da.attendance_date DESC
    `;

    return sendSuccess(res, req.schoolId, summary);
  } else {
    return res.status(400).json({
      error: 'Please provide student_id or class_section_id'
    });
  }
}));

/**
 * GET /attendance/my-class
 * Automatically detect teacher's assigned class and student list.
 * Optional ?staff_id= lets an admin view/mark another staff member's class
 * (e.g. "view as" from Manage Staff) — requires admin role or attendance.view.
 */
router.get('/my-class', requireAuth, asyncHandler(async (req, res) => {
  const { staff_id } = req.query;
  let staff;

  if (staff_id) {
    if (req.staffPortalAccess && String(staff_id) !== String(req.staffPortalAccess.target_staff_id)) {
      return res.status(403).json({ error: 'Staff portal target mismatch' });
    }
    const isAdmin = req.user.roles.includes('admin');
    const canView = req.user.permissions.includes('attendance.view');
    if (!isAdmin && !canView && !req.staffPortalAccess) {
      return res.status(403).json({ error: 'Forbidden: Missing permission attendance.view' });
    }
    [staff] = await sql`SELECT id FROM staff WHERE id = ${staff_id} AND school_id = ${req.schoolId}`;
  } else {
    // 1. Get staff profile for current user
    [staff] = await sql`SELECT id FROM staff WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId}`;
  }
  if (!staff) {
    return res.status(404).json({ error: 'Staff profile not found' });
  }

  // 2. Get current academic year
  const [currentYear] = await sql`SELECT id FROM academic_years WHERE now() BETWEEN start_date AND end_date AND school_id = ${req.schoolId} LIMIT 1`;
  if (!currentYear) {
    return res.status(404).json({ error: 'No active academic year found' });
  }

  const date = req.query.date || new Date().toISOString().split('T')[0];
  const dayOfWeek = await timetableDayForDate(req.schoolId, date);

  // 3. Find the class section this teacher marks for the requested session.
  //    Morning → assigned class-teacher section, then Period 1;
  //    Afternoon → first period after lunch.
  const session = resolveSession(req.query.session);
  const classSectionId = await detectClassSectionForSession(sql, {
    staffId: staff.id, yearId: currentYear.id, schoolId: req.schoolId,
    session, dayOfWeek, date,
  });
  if (!classSectionId) {
    return res.status(404).json({
      error: session === 'afternoon'
        ? 'No class assigned to you for the first period after lunch this academic year'
        : 'No class assigned to you as a Class Teacher for the current academic year'
    });
  }

  // Users without permanent attendance permissions receive roster access only
  // through an exact-date substitution for this class/session.
  const hasPermanentAttendanceAccess =
    req.user.roles.includes('admin') ||
    req.user.permissions.includes('attendance.view') ||
    req.user.permissions.includes('attendance.mark') ||
    Boolean(req.staffPortalAccess?.admin_user_id);
  if (!hasPermanentAttendanceAccess) {
    const hasExactDateCover = await isSubstitutionAuthorizedForSession(sql, {
      staffId: staff.id,
      classSectionId,
      schoolId: req.schoolId,
      session,
      date,
    });
    if (!hasExactDateCover) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
  }
  const classSection = { id: classSectionId };

  // 4. Load students for this class section (reusing logic)
  const students = await sql`
    SELECT 
      s.id as student_id, s.admission_no, s.admission_date, se.roll_number, se.start_date,
      p.display_name as student_name, p.photo_url,
      se.id as enrollment_id,
      da.id as attendance_id, da.status, da.morning_status, da.afternoon_status, da.marked_at
    FROM student_enrollments se
    JOIN students s ON se.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN daily_attendance da ON da.student_enrollment_id = se.id 
      AND da.attendance_date = ${date}
      AND da.deleted_at IS NULL
    WHERE se.class_section_id = ${classSection.id}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
      AND ${date}::date BETWEEN se.start_date AND COALESCE(se.end_date, '9999-12-31'::date)
      AND se.deleted_at IS NULL
      AND s.deleted_at IS NULL
      AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    ORDER BY se.roll_number ASC NULLS LAST, p.display_name ASC
  `;

  const enrichedStudents = await enrichStudentsWithStreaks(sql, {
    schoolId: req.schoolId,
    classSectionId: classSection.id,
    targetDate: date,
    students,
  });

  const [classInfo] = await sql`
    SELECT c.name as class_name, s.name as section_name
    FROM class_sections cs
    JOIN classes c ON cs.class_id = c.id
    JOIN sections s ON cs.section_id = s.id
    WHERE cs.id = ${classSection.id} AND cs.school_id = ${req.schoolId}
  `;

  return sendSuccess(res, req.schoolId, {
    date,
    session,
    class_section_id: classSection.id,
    class_name: classInfo?.class_name,
    section_name: classInfo?.section_name,
    total_students: enrichedStudents.length,
    marked_count: enrichedStudents.filter((s) => s.status).length,
    morning_marked_count: enrichedStudents.filter((s) => s.morning_status).length,
    afternoon_marked_count: enrichedStudents.filter((s) => s.afternoon_status).length,
    students: enrichedStudents
  });
}));

/**
 * GET /attendance/class/:classSectionId
 * Get class attendance for a specific date (or today)
 * Returns list of students with their attendance status
 */
router.get('/class/:classSectionId', requirePermission('attendance.view'), asyncHandler(async (req, res) => {
  let { classSectionId } = req.params;
  const { date = new Date().toISOString().split('T')[0] } = req.query;
  const dayOfWeek = await timetableDayForDate(req.schoolId, date);

  // 1. Automatic Detection if ID is missing or literal 'undefined'/'null'
  if (!classSectionId || classSectionId === 'undefined' || classSectionId === 'null') {
    const isAdmin = req.user?.roles.includes('admin');
    if (!isAdmin) {
      // Auto-detect for teacher
      const [staff] = await sql`SELECT id FROM staff WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId}`;
      const [currentYear] = await sql`SELECT id FROM academic_years WHERE now() BETWEEN start_date AND end_date AND school_id = ${req.schoolId} LIMIT 1`;

      if (staff && currentYear) {
        // Session-aware: morning → assigned class-teacher section, then Period 1;
        // afternoon → first period after lunch.
        const session = resolveSession(req.query.session);
        classSectionId = await detectClassSectionForSession(sql, {
          staffId: staff.id, yearId: currentYear.id, schoolId: req.schoolId,
          session, dayOfWeek, date,
        }) || classSectionId;
      }
    }
  }

  if (!classSectionId || classSectionId === 'undefined' || classSectionId === 'null') {
    return res.status(400).json({ error: 'Class Section ID required (not automatically detectable for this user)' });
  }

  // Get all students in the class with their attendance status for the date
  const students = await sql`
    SELECT 
      s.id as student_id, s.admission_no, s.admission_date, se.roll_number, se.start_date,
      p.display_name as student_name, p.photo_url,
      se.id as enrollment_id,
      da.id as attendance_id, da.status, da.morning_status, da.afternoon_status, da.marked_at
    FROM student_enrollments se
    JOIN students s ON se.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN daily_attendance da ON da.student_enrollment_id = se.id 
      AND da.attendance_date = ${date}
      AND da.deleted_at IS NULL
    WHERE se.class_section_id = ${classSectionId}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
      AND ${date}::date BETWEEN se.start_date AND COALESCE(se.end_date, '9999-12-31'::date)
      AND se.deleted_at IS NULL
      AND s.deleted_at IS NULL
      AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    ORDER BY se.roll_number ASC NULLS LAST, p.display_name ASC
  `;

  const enrichedStudents = await enrichStudentsWithStreaks(sql, {
    schoolId: req.schoolId,
    classSectionId,
    targetDate: date,
    students,
  });

  // Get class info
  const [classInfo] = await sql`
    SELECT c.name as class_name, s.name as section_name
    FROM class_sections cs
    JOIN classes c ON cs.class_id = c.id
    JOIN sections s ON cs.section_id = s.id
    WHERE cs.id = ${classSectionId} AND cs.school_id = ${req.schoolId}
  `;

  return sendSuccess(res, req.schoolId, {
    date,
    class_section_id: classSectionId,
    class_name: classInfo?.class_name,
    section_name: classInfo?.section_name,
    total_students: enrichedStudents.length,
    marked_count: enrichedStudents.filter((s) => s.status).length,
    morning_marked_count: enrichedStudents.filter((s) => s.morning_status).length,
    afternoon_marked_count: enrichedStudents.filter((s) => s.afternoon_status).length,
    students: enrichedStudents
  });
}));

/**
 * GET /attendance/staff
 * Get staff attendance for a specific date
 * Query: date
 */
router.get('/staff', requirePermission('attendance.view'), asyncHandler(async (req, res) => {
  const { date } = req.query;

  if (!date) {
    return res.status(400).json({ error: 'Date is required' });
  }

  const attendance = await sql`
        SELECT 
            s.id as staff_id, s.staff_code, s.person_id,
            p.display_name as staff_name, p.photo_url,
            sd.name as designation,
            sa.id as attendance_id, sa.attendance_date, sa.status, sa.marked_at,
            sa.check_in_time, sa.check_out_time, sa.verification_source,
            sa.is_verified, sa.is_finalized
        FROM staff s
        JOIN persons p ON s.person_id = p.id AND p.school_id = s.school_id
            AND p.deleted_at IS NULL
        LEFT JOIN staff_designations sd ON s.designation_id = sd.id AND sd.school_id = s.school_id
        LEFT JOIN staff_attendance sa ON s.id = sa.staff_id 
            AND sa.school_id = s.school_id
            AND sa.attendance_date = ${date}
            AND sa.deleted_at IS NULL
        WHERE s.deleted_at IS NULL
          AND s.school_id = ${req.schoolId}
          AND s.status_id = 1 -- Only active staff
        ORDER BY p.display_name
    `;

  return sendSuccess(res, req.schoolId, attendance);
}));

/**
 * POST /attendance/staff
 * Mark staff attendance (bulk)
 * Body: { date, attendance: [{ staff_id, status }], reason?, idempotency_key? }
 */
router.post('/staff', requirePermission('staff_attendance.manage'), asyncHandler(async (req, res) => {
  const { date, attendance, reason, idempotency_key } = req.body || {};
  const legacySubmission = reason === undefined && idempotency_key === undefined;

  if (!date || !Array.isArray(attendance)) {
    return res.status(400).json({ error: 'date and attendance array are required' });
  }
  if (!legacySubmission && (typeof reason !== 'string' || !reason.trim() ||
      typeof idempotency_key !== 'string' || !idempotency_key.trim())) {
    return res.status(400).json({
      error: 'reason and idempotency_key must both be provided'
    });
  }

  const markedBy = req.user?.internal_id || req.user?.id;
  const rows = (attendance || []).filter((r) => r?.staff_id && r?.status);
  if (rows.length === 0) {
    return res.status(400).json({ error: 'No valid staff attendance records provided' });
  }

  let upserted;
  try {
    upserted = await recordAdminAttendanceBatch({
      schoolId: req.schoolId,
      adminUserId: markedBy,
      attendanceDate: date,
      rows,
      reason: legacySubmission ? 'Legacy staff attendance sheet; no reason supplied' : reason,
      idempotencyKey: legacySubmission ? randomUUID() : idempotency_key,
      legacySubmission,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  } catch (err) {
    if (err.code === 'SELF_MODIFICATION_FORBIDDEN') {
      return res.status(403).json({ error: err.message, code: err.code });
    }
    if (err.code === 'STAFF_NOT_FOUND') {
      return res.status(404).json({ error: err.message, code: err.code });
    }
    if (['INVALID_ATTENDANCE_DATE', 'INVALID_ATTENDANCE_STATUS', 'INVALID_ADMIN_REQUEST'].includes(err.code)) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    throw err;
  }
  const results = upserted.map((row) => ({ staff_id: row.staff_id, status: row.status }));

  return sendSuccess(res, req.schoolId, {
    message: 'Staff attendance marked successfully',
    count: results.length,
    records: results
  }, 201);
}));


/**
 * GET /attendance/staff/me
 * Get current staff member's attendance history
 * Query params: from_date, to_date
 */
const staffHistoryAccess = selfAttendanceAccess({ delegatedRead: true });
const usesStaffHistoryPagination = req => req.query.limit !== undefined || req.query.before_date !== undefined;
router.get('/staff/me', requireAuth,
  (req, res, next) => usesStaffHistoryPagination(req) ? staffHistoryAccess(req, res, next) : next(),
  asyncHandler(async (req, res) => {
  // 1. Identify staff based on person_id from auth token
  const [staff] = await sql`SELECT id FROM staff WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId} AND deleted_at IS NULL`;
  if (!staff) {
    return res.status(404).json({ error: 'Ask an administrator to complete your staff profile.', code: 'STAFF_PROFILE_REQUIRED' });
  }

  const { from_date, to_date, before_date } = req.query;
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime()) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value;
  const paginated = usesStaffHistoryPagination(req);
  const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
  if (paginated && ([from_date, to_date, before_date].some(value => value !== undefined && !validDate(value)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 || (from_date && to_date && from_date > to_date))) {
    return res.status(400).json({ error: 'Use valid dates and a limit between 1 and 100.', code: 'INVALID_HISTORY_QUERY' });
  }

  // 2. Fetch history
  const history = await sql`
    SELECT 
      sa.id, sa.attendance_date, sa.status, sa.marked_at
      ${paginated ? sql`, sa.check_in_time, sa.check_out_time, sa.is_verified` : sql``}
    FROM staff_attendance sa
    WHERE sa.staff_id = ${staff.id}
      AND sa.school_id = ${req.schoolId}
      AND sa.deleted_at IS NULL
      ${from_date ? sql`AND sa.attendance_date >= ${from_date}` : sql``}
      ${to_date ? sql`AND sa.attendance_date <= ${to_date}` : sql``}
    ${before_date ? sql`AND sa.attendance_date < ${before_date}` : sql``}
    ORDER BY sa.attendance_date DESC
    ${paginated ? sql`LIMIT ${limit}` : sql``}
  `;

  return sendSuccess(res, req.schoolId, history);
}));

/**
 * GET /attendance/risk-insights
 * School-scoped attendance risk intelligence: identifies students approaching or below threshold.
 */
router.get('/risk-insights', requirePermission('attendance.view'), asyncHandler(async (req, res) => {
  const { class_id, section_id, risk_state, intervention_status, page, limit, lookback_days } = req.query;

  const insights = await getAttendanceRiskInsights(req.schoolId, {
    classId: class_id,
    sectionId: section_id,
    riskState: risk_state,
    interventionStatus: intervention_status,
    page: Number(page) || 1,
    limit: limit !== undefined ? Number(limit) : 1000,
    lookbackDays: lookback_days ? Number(lookback_days) : 60,
  });

  return sendSuccess(res, req.schoolId, insights);
}));

/**
 * PATCH /attendance/interventions/:studentId
 * Update lightweight intervention state for at-risk student.
 */
router.patch('/interventions/:studentId', requirePermission('attendance.edit'), asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { status, notes } = req.body;

  if (!status) {
    return res.status(400).json({ error: 'Intervention status is required' });
  }

  const saved = await updateStudentIntervention(req.schoolId, studentId, {
    status,
    notes,
    updatedBy: req.user.internal_id || req.user.id,
  });

  return sendSuccess(res, req.schoolId, saved);
}));

export default router;
