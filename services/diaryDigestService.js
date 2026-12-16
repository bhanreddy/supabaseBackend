import sql from '../db.js';
import logger from '../utils/logger.js';
import { sendNotificationToUsers } from './notificationService.js';
import { DAILY_DIARY_DIGEST_SCHEDULE } from './diaryNotificationPolicy.js';
import { queueDiaryWhatsApp } from './whatsappService.js';
import { pilotMode } from './whatsappProvider.js';

export const DIARY_DIGEST_MESSAGE = Object.freeze({
  message: 'The latest diary is ready. Please check all subject updates.',
  message_te: 'తాజా డైరీ సిద్ధంగా ఉంది. అన్ని సబ్జెక్టుల నవీకరణలను చూడండి.',
});

/**
 * Resolve parent accounts for diary activity from local midnight up to the
 * same day's cutoff. Later publications use the immediate notification path.
 *
 * The DISTINCT pair is the core guarantee: multiple subjects and multiple
 * children in the same school still resolve to one notification recipient.
 * Include student logins used by families as well as linked guardian accounts,
 * matching the audience of the diary upload screens.
 */
export async function getDailyDiaryDigestRecipients(timezone, cutoffHour, cutoffMinute, db = sql, includeStudents = false) {
  const rows = await db`
    WITH digest_day AS (
      SELECT (now() AT TIME ZONE ${timezone})::date AS cutoff_date
    ), digest_window AS (
      SELECT cutoff_date,
        cutoff_date::timestamp AT TIME ZONE ${timezone} AS window_start,
        (cutoff_date + make_interval(hours => ${cutoffHour}, mins => ${cutoffMinute}))
          AT TIME ZONE ${timezone} AS window_end
      FROM digest_day
    ), updated_students AS (
      SELECT DISTINCT d.school_id, student.id AS student_id, student.person_id,
        dw.cutoff_date
      FROM diary_entries d
      CROSS JOIN digest_window dw
      JOIN schools school
        ON school.id = d.school_id
       AND school.is_active = TRUE
      JOIN student_enrollments se
        ON se.class_section_id = d.class_section_id
       AND se.school_id = d.school_id
       AND se.status = 'active'
       AND se.deleted_at IS NULL
      JOIN students student
        ON student.id = se.student_id
       AND student.school_id = d.school_id
       AND student.deleted_at IS NULL
      WHERE now() >= dw.window_end
        AND GREATEST(COALESCE(d.updated_at, d.created_at), d.created_at)
              >= dw.window_start
        AND GREATEST(COALESCE(d.updated_at, d.created_at), d.created_at)
              < dw.window_end
        AND d.notification_sent_at IS NULL
        AND d.deleted_at IS NULL
        AND se.start_date <= dw.cutoff_date
        AND (se.end_date IS NULL OR se.end_date >= dw.cutoff_date)
    ), recipient_people AS (
      SELECT school_id, person_id, student_id FROM updated_students
      UNION
      SELECT student.school_id, parent.person_id, student.student_id
      FROM updated_students student
      JOIN student_parents sp
        ON sp.student_id = student.student_id
       AND sp.school_id = student.school_id
       AND sp.deleted_at IS NULL
       AND (sp.valid_from IS NULL OR sp.valid_from <= student.cutoff_date)
       AND (sp.valid_to IS NULL OR sp.valid_to >= student.cutoff_date)
      JOIN parents parent
        ON parent.id = sp.parent_id
       AND parent.school_id = student.school_id
       AND parent.deleted_at IS NULL
    )
    SELECT recipient.school_id, u.id AS user_id, ARRAY_AGG(DISTINCT recipient.student_id ORDER BY recipient.student_id) AS student_ids
    FROM recipient_people recipient
    JOIN users u
      ON u.person_id = recipient.person_id
     AND u.school_id = recipient.school_id
     AND u.account_status = 'active'
     AND u.deleted_at IS NULL
    GROUP BY recipient.school_id, u.id
    ORDER BY recipient.school_id, u.id
  `;
  return includeStudents ? rows : rows.map(({ school_id, user_id }) => ({ school_id, user_id }));
}

/**
 * Send one generic diary digest per parent account, grouped by school.
 * A failure for one tenant is isolated so it cannot duplicate notifications
 * already delivered to another tenant through a pg-boss job retry.
 */
export async function sendDailyDiaryDigests({
  timezone = DAILY_DIARY_DIGEST_SCHEDULE.timezone,
  cutoffHour = DAILY_DIARY_DIGEST_SCHEDULE.cutoffHour,
  cutoffMinute = DAILY_DIARY_DIGEST_SCHEDULE.cutoffMinute,
  db = sql,
  notify = sendNotificationToUsers,
} = {}) {
  const includeStudents = Boolean(pilotMode());
  const rows = await getDailyDiaryDigestRecipients(timezone, cutoffHour, cutoffMinute, db, includeStudents);
  const userIdsBySchool = new Map();

  for (const row of rows) {
    if (!userIdsBySchool.has(row.school_id)) userIdsBySchool.set(row.school_id, new Set());
    userIdsBySchool.get(row.school_id).add(row.user_id);
  }

  const summary = {
    schoolsProcessed: 0,
    schoolsFailed: 0,
    parentsTargeted: 0,
    tokensSent: 0,
    tokensFailed: 0,
  };

  for (const [schoolId, userIdSet] of userIdsBySchool) {
    const userIds = [...userIdSet];
    summary.parentsTargeted += userIds.length;
    let queue;
    if (includeStudents) {
      const candidates = rows.filter((row) => row.school_id === schoolId)
        .flatMap(({ user_id, student_ids }) => (student_ids || []).map((student_id) => ({ user_id, student_id })));
      queue = queueDiaryWhatsApp({ schoolId, candidates }, db);
    }

    try {
      const result = await notify(
        userIds,
        'DIARY_UPDATED',
        DIARY_DIGEST_MESSAGE,
        { role: 'parent', schoolId, deepLink: '/Screen/diary' },
      );
      summary.schoolsProcessed += 1;
      summary.tokensSent += Number(result?.successCount || 0);
      summary.tokensFailed += Number(result?.failureCount || 0);
    } catch (error) {
      summary.schoolsFailed += 1;
      logger.error(
        { err: error, event: 'diary_digest_dispatch_failed', schoolId },
        'Daily diary digest failed for school',
      );
    } finally {
      await queue;
    }
  }

  return summary;
}
