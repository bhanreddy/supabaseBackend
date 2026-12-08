import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import cronParser from 'cron-parser';

// Isolated process configuration: legacy schedule overrides must not move the
// required 4:30 PM IST digest, and diary scheduling must work without transport.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test',
  SUPABASE_SERVICE_ROLE_KEY: 'test',
  TRANSPORT_JOBS_ENABLED: 'false',
  FEE_RECOVERY_JOBS_ENABLED: 'false',
  DIARY_DIGEST_ENABLED: 'true',
  DIARY_DIGEST_HOUR: '16',
  DIARY_DIGEST_CRON: '0 16 * * *',
  DIARY_DIGEST_TIMEZONE: 'UTC',
  LEAVE_SUBMISSION_SCHEDULED_ENABLED: 'false',
});

const schedules = [];
const workers = new Map();
const digestCalls = [];
const stops = [];
let failCoreStartup = false;
let failOptionalStartup = false;
mock.module('pg-boss', {
  defaultExport: class {
    constructor({ max }) { this.max = max; }
    on() {}
    async start() {
      if (this.max === 3 && failCoreStartup) {
        failCoreStartup = false;
        throw Object.assign(new Error('Temporary database connection failure'), { code: 'ECONNRESET' });
      }
      if (this.max === 1 && failOptionalStartup) throw new Error('Optional registration failed');
    }
    async stop() { stops.push(this.max); }
    async unschedule() {}
    async work(name, options, worker = options) { workers.set(name, worker); }
    async schedule(name, cron, data, options) { schedules.push({ name, cron, data, options }); }
  },
});
mock.module('../db.js', { defaultExport: async () => [] });
// The local avatar-cleanup worker is independent of diary scheduling and must
// not load its Supabase/R2 adapter while this test uses a minimal SQL double.
mock.module('./profilePhotoService.js', {
  namedExports: { profilePhotos: { cleanup: async () => ({ removed: 0, failed: 0 }) } },
});
mock.module('../utils/logger.js', { defaultExport: { info() {}, error() {} } });
mock.module('./diaryDigestService.js', {
  namedExports: { sendDailyDiaryDigests: async (options) => { digestCalls.push(options); return {}; } },
});

for (const [modulePath, namedExports] of [
  ['./transportOutboxService.js', { drainTransportOutboxBatches: async () => 0 }],
  ['./transportMaintenanceService.js', { runTransportMaintenanceForSchool: async () => {} }],
  ['./feeAutomationJobService.js', { runNightlyFeeReminderScan: async () => {}, FEE_REMINDER_JOB_NAME: 'fees' }],
  ['./attendanceAutomationJobService.js', { runNightlyAttendanceRiskScan: async () => {}, ATTENDANCE_RISK_JOB_NAME: 'attendance' }],
  ['./transportSafeguardingService.js', { reconcileSafeguardingAttendance: async () => {} }],
  ['./fineLateFeeEngine.js', { runNightlyFineLateFeeScan: async () => {}, LATE_FEE_SCAN_JOB: 'late-fees' }],
  ['./admissionSlaJobService.js', { runAdmissionSlaScan: async () => {}, ADMISSION_SLA_JOB_NAME: 'admissions' }],
  ['./smartDiary/photoHistory.js', { purgeExpiredDiaryPhotos: async () => {} }],
]) {
  mock.module(modulePath, { namedExports });
}

const { default: config } = await import('../config/env.js');
const { startTransportJobs, stopTransportJobs, isDiaryDigestJobsReady, getOptionalJobStatus, DAILY_DIARY_DIGEST_JOB } = await import('./transportJobService.js');
const { LEAVE_SUBMISSION_JOB } = await import('./leaveSubmissionJobService.js');

test('diary digest is registered at 4:30 PM IST and the worker receives the matching minute cutoff', async () => {
  assert.deepEqual(config.diaryDigestJobs, {
    enabled: true, cutoffHour: 16, cutoffMinute: 30, cron: '30 16 * * *', timezone: 'Asia/Kolkata',
  });
  assert.equal(isDiaryDigestJobsReady(), false);
  try {
    await startTransportJobs();
    assert.equal(isDiaryDigestJobsReady(), true);
    const digestSchedule = schedules.find(({ name }) => name === DAILY_DIARY_DIGEST_JOB);
    assert.ok(digestSchedule);
    assert.equal(digestSchedule.cron, '30 16 * * *');
    assert.equal(digestSchedule.options.tz, 'Asia/Kolkata');
    const next = cronParser.parseExpression(digestSchedule.cron, {
      tz: digestSchedule.options.tz,
      currentDate: '2026-09-28T10:59:00Z',
    }).next().toISOString();
    assert.equal(next, '2026-09-28T11:00:00.000Z');

    await workers.get(DAILY_DIARY_DIGEST_JOB)();
    assert.deepEqual(digestCalls, [{ timezone: 'Asia/Kolkata', cutoffHour: 16, cutoffMinute: 30 }]);
    await startTransportJobs();
    assert.equal(schedules.filter(({ name }) => name === DAILY_DIARY_DIGEST_JOB).length, 1);
    const leaveSchedules = schedules.filter(({ name }) => name === LEAVE_SUBMISSION_JOB);
    assert.equal(leaveSchedules.length, 1);
    assert.equal(getOptionalJobStatus().leave_submission_jobs, 'ready');
    assert.equal(typeof workers.get(LEAVE_SUBMISSION_JOB), 'function');
    const { cron, options } = leaveSchedules[0];
    assert.equal(options.tz, 'Asia/Kolkata');
    assert.equal(options.retryLimit, 0);
    const slots = cronParser.parseExpression(cron, { tz: options.tz, currentDate: '2026-11-20T02:29:00Z' });
    assert.deepEqual([slots.next(), slots.next(), slots.next()].map((slot) => slot.toISOString()), [
      '2026-11-20T02:30:00.000Z', '2026-11-20T14:30:00.000Z', '2026-11-21T02:30:00.000Z',
    ]);
  } finally {
    await stopTransportJobs();
  }
});

test('worker retries close failed connections and optional failure leaves core jobs ready', async () => {
  failCoreStartup = true;
  failOptionalStartup = true;
  stops.length = 0;
  try {
    await startTransportJobs();
    assert.deepEqual(stops, [3, 1]);
    assert.equal(isDiaryDigestJobsReady(), true);
    assert.equal(getOptionalJobStatus().leave_submission_jobs, 'degraded');
  } finally {
    await stopTransportJobs();
  }
});
