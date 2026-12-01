import { createHash } from 'node:crypto';
import { formatInTimeZone } from 'date-fns-tz';
import sql from '../db.js';
import logger from '../utils/logger.js';
import { sendNotificationToUsersWithReport } from './notificationService.js';

export const LEAVE_SUBMISSION_JOB = 'leave-submission-notifications';
const TIMEZONE = 'Asia/Kolkata';
const CRON = '0 8,20 * * *';
const MINUTE_MS = 60_000;
const BATCH_SIZE = 5;
const MAX_ATTEMPTS = 4;
const NON_RETRYABLE = new Set([
  'kill_switch', 'messaging/invalid-registration-token', 'messaging/registration-token-not-registered',
]);

export async function registerLeaveSubmissionJobs(boss) {
  await boss.work(LEAVE_SUBMISSION_JOB, { newJobCheckIntervalSeconds: 1 }, async () => {
    const result = await sendQueuedLeaveSubmissions();
    logger.info(result, 'Scheduled leave submission notification run finished');
  });
  await boss.schedule(LEAVE_SUBMISSION_JOB, CRON, {}, {
    tz: TIMEZONE, singletonKey: 'scheduled', retryLimit: 0, expireInMinutes: 5,
  });
}

export async function sendQueuedLeaveSubmissions({ db = sql, send = sendNotificationToUsersWithReport, now = Date.now } = {}) {
  const startedAt = now();
  const result = { completed: 0, deferred: 0, failed: 0, schoolErrors: 0 };
  if (!['08:00', '20:00'].includes(formatInTimeZone(startedAt, TIMEZONE, 'HH:mm'))) return result;

  const slotStart = Math.floor(startedAt / MINUTE_MS) * MINUTE_MS;
  const slot = new Date(slotStart);
  const dispatchDeadline = slotStart + MINUTE_MS;
  const schools = await db`SELECT id FROM schools WHERE is_active = true ORDER BY id`;
  for (const { id: schoolId } of schools) {
    if (now() >= dispatchDeadline) break;
    try {
      while (now() < dispatchDeadline) {
        const rows = await db`
          WITH batch AS (
            SELECT leave_id FROM leave_submission_outbox
            WHERE school_id = ${schoolId} AND queued_at < ${slot}
              AND failed_at IS NULL AND (last_attempt_slot IS NULL OR last_attempt_slot < ${slot})
            ORDER BY queued_at, leave_id LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
          )
          UPDATE leave_submission_outbox AS outbox
          SET last_attempt_slot = ${slot}, attempts = outbox.attempts + 1
          FROM batch WHERE outbox.leave_id = batch.leave_id AND outbox.school_id = ${schoolId}
          RETURNING outbox.leave_id, outbox.attempts, outbox.delivered_token_hashes
        `;
        if (rows.length === 0) break;
        const outcomes = await Promise.allSettled(rows.map(async (row) => {
          const tokenHashes = new Set(row.delivered_token_hashes);
          let retry = false;
          try {
            const recipients = await db`
              SELECT DISTINCT users.id FROM leave_applications AS leave
              JOIN users ON users.school_id = leave.school_id
              JOIN user_roles ON user_roles.user_id = users.id
              JOIN roles ON roles.id = user_roles.role_id AND roles.code = 'admin'
              WHERE leave.id = ${row.leave_id} AND leave.school_id = ${schoolId} AND leave.status = 'pending'
                AND users.account_status = 'active' AND users.deleted_at IS NULL
            `;
            if (recipients.length > 0) {
              if (now() >= dispatchDeadline) {
                retry = true;
              } else {
                const report = await send(recipients.map(({ id }) => id), 'LEAVE_SUBMITTED', {
                  message: 'New leave request submitted.',
                }, {
                  schoolId, recipientSchoolId: schoolId, dispatchDeadline, requireInbox: true,
                  idempotencyKey: `leave-submission:${row.leave_id}`,
                  deliveredTokenHashes: [...tokenHashes],
                });
                for (const outcome of report.tokenResults) {
                  if (outcome.success) tokenHashes.add(createHash('sha256').update(outcome.token).digest('hex'));
                }
                retry = report.recipientRows.some(({ status, error_code }) => status === 'failed' && !NON_RETRYABLE.has(error_code));
              }
            }
          } catch {
            retry = true;
          }

          if (!retry) {
            await db`DELETE FROM leave_submission_outbox WHERE school_id = ${schoolId}
              AND leave_id = ${row.leave_id} AND last_attempt_slot = ${slot}`;
            return 'completed';
          }

          const terminal = row.attempts >= MAX_ATTEMPTS;
          await db`UPDATE leave_submission_outbox
            SET delivered_token_hashes = ${db.array([...tokenHashes])}::text[],
                failed_at = CASE WHEN ${terminal} THEN now() ELSE NULL END
            WHERE school_id = ${schoolId} AND leave_id = ${row.leave_id} AND last_attempt_slot = ${slot}`;
          if (terminal) logger.warn({ schoolId, leaveId: row.leave_id }, 'Leave submission notification retry limit reached');
          return terminal ? 'failed' : 'deferred';
        }));
        for (const outcome of outcomes) {
          if (outcome.status === 'fulfilled') result[outcome.value] += 1;
          else logger.error({ schoolId, err: outcome.reason }, 'Could not finalize a queued leave submission notification');
        }
      }
    } catch (err) {
      result.schoolErrors += 1;
      logger.error({ schoolId, err }, 'Could not process scheduled leave submission notifications for school');
    }
  }
  return result;
}
