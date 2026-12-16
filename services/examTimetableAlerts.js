import { formatInTimeZone } from 'date-fns-tz';
import sql from '../db.js';
import { sendNotificationToUsers } from './notificationService.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../utils/activeStudentFilter.js';
import { selectEffectiveSectionPapers } from './examTimetableService.js';
import { nextCalendarAlertTime } from './attendanceCalendarAlerts.js';
import { attendanceCalendarSchema } from './attendanceCalendarSchema.js';
import { policyForDate, schoolToday } from './attendanceCalendarModel.js';
import { calendarTimezone } from './calendarTime.js';

const IST = 'Asia/Kolkata';

async function readPapers(db, schoolId, examId) {
  return db`SELECT p.id, p.class_id, p.class_section_id, p.subject_id, s.name AS subject_name,
      p.exam_date::text, p.start_time::text, p.end_time::text
    FROM exam_subjects p
    LEFT JOIN subjects s ON s.id = p.subject_id AND s.school_id = p.school_id
    WHERE p.school_id = ${schoolId} AND p.exam_id = ${examId}
      AND p.deleted_at IS NULL AND p.exam_date IS NOT NULL
    ORDER BY p.exam_date, p.start_time NULLS LAST, s.name, p.id`;
}

// Called inside the same transaction as the exam change. Workers can only
// see committed revisions. A republish may move a pending reminder, never
// replay a reminder that was already sent for that exam day.
export async function queueTimetablePublication(db, schoolId, exam) {
  const version = exam.timetable_published_version;
  const [job] = await db`INSERT INTO exam_timetable_alerts (school_id, exam_id, version, kind)
    VALUES (${schoolId}, ${exam.id}, ${version}, 'PUBLISHED')
    ON CONFLICT DO NOTHING RETURNING id`;
  await db`INSERT INTO exam_timetable_alerts (school_id, exam_id, version, kind, exam_date, due_at)
    SELECT ${schoolId}, ${exam.id}, ${version}, 'REMINDER', exam_date,
      (exam_date - 1 + COALESCE(MIN(start_time), time '09:00')) AT TIME ZONE 'Asia/Kolkata'
    FROM exam_subjects
    WHERE school_id = ${schoolId} AND exam_id = ${exam.id} AND deleted_at IS NULL AND exam_date IS NOT NULL
    GROUP BY exam_date
    HAVING (exam_date - 1 + COALESCE(MIN(start_time), time '09:00')) AT TIME ZONE 'Asia/Kolkata' > now()
    ON CONFLICT (school_id, exam_id, exam_date) WHERE exam_date IS NOT NULL
    DO UPDATE SET version = EXCLUDED.version, due_at = EXCLUDED.due_at, status = 'PENDING', attempts = 0, failure_reason = NULL
    WHERE exam_timetable_alerts.status <> 'SENT' AND exam_timetable_alerts.version < EXCLUDED.version`;
  return job?.id;
}

export async function queueTimetableCancellation(db, schoolId, exam, withdrawn = false) {
  if (!exam.timetable_published || ['cancelled', 'completed'].includes(exam.status)) return;
  const papers = await readPapers(db, schoolId, exam.id);
  if (!papers.length) return;
  const snapshot = { name: exam.name, academic_year_id: exam.academic_year_id, papers, withdrawn };
  const [job] = await db`INSERT INTO exam_timetable_alerts (school_id, exam_id, version, kind, cancellation)
    VALUES (${schoolId}, ${exam.id}, ${exam.timetable_published_version}, 'CANCELLED', ${db.json(snapshot)})
    ON CONFLICT DO NOTHING RETURNING id`;
  return job?.id;
}

async function recipients(db, schoolId, yearId, classIds) {
  return db`
    WITH enrolled AS (
      SELECT cs.id AS section_id, cs.class_id, s.id AS student_id, s.person_id
      FROM class_sections cs
      JOIN student_enrollments se ON se.class_section_id = cs.id AND se.school_id = cs.school_id
        AND se.academic_year_id = cs.academic_year_id AND se.status = 'active' AND se.deleted_at IS NULL
      JOIN students s ON s.id = se.student_id AND s.school_id = cs.school_id
        AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID} AND s.deleted_at IS NULL
      WHERE cs.school_id = ${schoolId} AND cs.academic_year_id = ${yearId}
        AND cs.class_id = ANY(${classIds}::uuid[]) AND cs.deleted_at IS NULL
    ), people AS (
      SELECT section_id, class_id, person_id FROM enrolled
      UNION
      SELECT e.section_id, e.class_id, p.person_id FROM enrolled e
      JOIN student_parents sp ON sp.student_id = e.student_id AND sp.school_id = ${schoolId} AND sp.deleted_at IS NULL
      JOIN parents p ON p.id = sp.parent_id AND p.school_id = ${schoolId} AND p.deleted_at IS NULL
    )
    SELECT u.id AS user_id, people.class_id, people.section_id FROM people
    JOIN users u ON u.person_id = people.person_id AND u.school_id = ${schoolId}
      AND u.account_status = 'active' AND u.deleted_at IS NULL`;
}

// The timetable stores local DATE and TIME values, not UTC timestamps.
function sessionTime(paper) {
  if (!paper.start_time) return 'All day';
  const clock = time => formatInTimeZone(`${paper.exam_date}T${time}+05:30`, IST, 'h:mm a');
  return clock(paper.start_time) + (paper.end_time ? `–${clock(paper.end_time)}` : '');
}

function scheduleText(papers, kind) {
  const first = papers[0];
  const day = iso => formatInTimeZone(`${iso}T00:00:00+05:30`, IST, 'd MMM yyyy');
  const sameDay = first.exam_date === papers.at(-1).exam_date;
  if (sameDay && kind !== 'CANCELLED') {
    const sessions = [...new Set(papers.map(p => `${p.subject_name || 'Paper'} (${sessionTime(p)})`))];
    return `${day(first.exam_date)} · ${sessions.join(', ')} IST`;
  }
  const dateRange = sameDay ? day(first.exam_date) : `${day(first.exam_date)} – ${day(papers.at(-1).exam_date)}`;
  return `${dateRange} · ${papers.length > 1 ? 'First session ' : ''}${sessionTime(first)} IST`;
}

// A parent can have children in multiple sections. Resolve section overrides
// before filtering dates, then group identical messages for the push transport.
export async function notifyPublishedTimetableUsers(schoolId, exam, {
  db = sql, sendNotification = sendNotificationToUsers, kind = 'PUBLISHED', version = exam.timetable_published_version,
  examDate, blocked = new Set(),
} = {}) {
  const papers = exam.papers ?? await readPapers(db, schoolId, exam.id);
  const audience = await recipients(db, schoolId, exam.academic_year_id, [...new Set(papers.map(p => p.class_id))]);
  const perSection = new Map();
  const perUser = new Map();
  for (const { user_id, section_id, class_id } of audience) {
    if (blocked.has(user_id)) continue;
    if (!perSection.has(section_id)) {
      const effective = selectEffectiveSectionPapers(papers.filter(p => p.class_id === class_id), section_id);
      perSection.set(section_id, effective.filter(p => !examDate || p.exam_date === examDate));
    }
    const selected = perSection.get(section_id);
    if (!selected.length) continue;
    if (!perUser.has(user_id)) perUser.set(user_id, new Set());
    for (const p of selected) perUser.get(user_id).add(p);
  }
  const groups = new Map();
  const reminder = kind === 'REMINDER';
  const cancelled = kind === 'CANCELLED';
  const schedules = new Map();
  for (const [userId, selected] of perUser) {
    const ids = [...selected].map(p => p.id).sort().join(',');
    if (!schedules.has(ids)) schedules.set(ids, scheduleText(papers.filter(p => selected.has(p)), kind));
    const text = schedules.get(ids);
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(userId);
  }
  const type = `EXAM_TIMETABLE_${kind}`;
  const key = `exam_timetable_${kind.toLowerCase()}:${exam.id}:${examDate || version}`;
  for (const [schedule, ids] of groups) {
    const params = cancelled
      ? { title: `${exam.name} ${exam.withdrawn ? 'timetable withdrawn' : 'cancelled'}`,
          title_te: `${exam.name} ${exam.withdrawn ? 'టైమ్‌టేబుల్ ఉపసంహరించబడింది' : 'పరీక్ష రద్దు చేయబడింది'}`, message: schedule }
      : reminder ? { title: exam.name, message: schedule }
        : { message: `${exam.name} · ${schedule}. See the timetable and syllabus.`,
          message_te: `${exam.name} · ${schedule}. టైమ్‌టేబుల్ మరియు సిలబస్ చూడండి.` };
    await sendNotification(ids, type, params, {
      schoolId, recipientSchoolId: schoolId, examId: exam.id, idempotencyKey: key, deliverOnce: true,
      deepLink: cancelled ? '/(tabs)/timetable' : `/(tabs)/timetable?examId=${exam.id}`,
    });
  }
  return { recipientCount: perUser.size, userIds: [...perUser.keys()] };
}

async function dispatchJob(tx, notify, row, now) {
  const { school_id: schoolId, exam_id: id, kind, version, exam_date_key: examDate } = row;
  const [current] = await tx`SELECT id, name, status, academic_year_id, timetable_published, timetable_published_version
    FROM exams WHERE school_id = ${schoolId} AND id = ${id} AND deleted_at IS NULL`;
  const published = current?.timetable_published && !['completed', 'cancelled'].includes(current.status);
  if (kind === 'CANCELLED') {
    if (published || (current && current.timetable_published_version !== version)) return;
  } else if (!published || current.timetable_published_version !== version) return;
  if (examDate && schoolToday(IST, new Date(now.getTime() + 86400000)) !== examDate) return;

  const [flag] = await tx`SELECT value FROM school_settings WHERE school_id = ${schoolId} AND key = 'attendance_calendar_v2_enabled'`;
  if (flag?.value === 'true' && (await attendanceCalendarSchema(tx)).ready) {
    // Enhanced schools previously controlled publications through Calendar.
    const [calendar] = await tx`SELECT value FROM school_settings WHERE school_id = ${schoolId} AND key = 'notification_enabled_calendar'`;
    if (['false', 'off', '0', 'disabled'].includes(calendar?.value?.toLowerCase())) return;
    const timezone = await calendarTimezone(tx, schoolId);
    const policies = await tx`SELECT * FROM attendance_calendar_policies WHERE school_id = ${schoolId}`;
    const policy = policyForDate(policies, schoolToday(timezone, now));
    if (!policy.notify_exams) return;
    const due = nextCalendarAlertTime(now, timezone, policy.quiet_start?.slice(0, 5), policy.quiet_end?.slice(0, 5));
    if (due > now) return { defer: due };
  }

  const types = ['EXAM_TIMETABLE_PUBLISHED', `EXAM_TIMETABLE_${kind}`, `CALENDAR_EVENT_${kind}`];
  const blocked = await tx`SELECT user_id FROM notification_preferences WHERE school_id = ${schoolId}
    AND event_type = ANY(${types}) AND channel = 'PUSH' AND is_enabled = false AND deleted_at IS NULL`;
  const exam = kind === 'CANCELLED' ? { ...row.cancellation, id } : current;
  return notifyPublishedTimetableUsers(schoolId, exam, {
    db: tx, sendNotification: notify, kind, version, examDate, blocked: new Set(blocked.map(r => r.user_id)),
  });
}

// The route can claim its announcement immediately after commit. The calendar
// worker picks up quiet-hour deferrals, retries and next-day reminders.
export async function processExamTimetableAlerts({ db, notify, jobId = null, now = new Date() }) {
  return db.begin(async tx => {
    const rows = await tx`SELECT *, exam_date::text AS exam_date_key FROM exam_timetable_alerts
      WHERE status = 'PENDING' AND due_at <= ${now} AND (${jobId}::uuid IS NULL OR id = ${jobId})
      ORDER BY due_at, id LIMIT 20 FOR UPDATE SKIP LOCKED`;
    let recipientCount = 0;
    for (const row of rows) {
      try {
        await tx.savepoint(async sp => {
          const result = await dispatchJob(sp, notify, row, now);
          if (result?.defer) {
            await sp`UPDATE exam_timetable_alerts SET due_at = ${result.defer} WHERE id = ${row.id}`;
          } else if (result?.recipientCount) {
            await sp`UPDATE exam_timetable_alerts SET status = 'SENT', sent_at = now() WHERE id = ${row.id}`;
            recipientCount += result.recipientCount;
          } else {
            await sp`UPDATE exam_timetable_alerts SET status = 'SKIPPED' WHERE id = ${row.id}`;
          }
        });
      } catch (error) {
        await tx`UPDATE exam_timetable_alerts SET attempts = attempts + 1,
          status = CASE WHEN attempts >= 2 THEN 'FAILED' ELSE 'PENDING' END,
          due_at = now() + interval '5 minutes', failure_reason = ${String(error.message).slice(0, 500)} WHERE id = ${row.id}`;
      }
    }
    return recipientCount;
  });
}
