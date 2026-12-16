/** Explicit fresh-install baseline and forward Batch 1 upgrades.
 * Existing databases are never baselined or marked historically migrated.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { applyPaperForgeMigrations } from './paperforge_migrations.mjs';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');
import { applyBatch1Migrations } from './run_batch1_migrations.js';
import { applyBatch2Migrations, verifyBatch2Database } from './run_batch2_migrations.js';
import { applyBatch3Migrations, verifyBatch3Database } from './run_batch3_migrations.js';
import { applyCurriculumMigrations } from './run_curriculum_migrations.js';
import { applyRegisteredMigrations, verifyAuthoringCatalog } from './nexmaxx/migrationPipeline.js';
import { enabledReleaseModules } from '../config/compatibilityRelease.js';
import { applyImageSchema, checkImageSchema } from '../services/images/imageSchema.js';

const feeCollectionReferencesMigration = '20261206_fee_collection_references.sql';
const supportNotificationLeaseMigration = '20261206_support_notification_leases.sql';
const diaryPrivateAttachmentsMigration = '20261206_diary_private_attachments.sql';
const receiptNumberWidthMigration = '20261206_receipt_number_width.sql';
const staffAttendanceV2MigrationName = '20260908_v418_staff_attendance_v2.sql';
const studentLoginQrMigrationName = '20260910_v419_student_login_qr.sql';
const smartPopupManagerMigrationName = '20260911_v421_smart_popup_manager.sql';
const finePenaltyMigrationName = '20260912_v422_fine_penalty_adjustments.sql';
const fineHardeningMigrationName = '20260912_v423_fine_module_hardening.sql';
const celebrationSettingsMigrationName = '20260912_v424_celebration_settings.sql';
const visitorManagementMigrationName = '20260912_v425_premium_visitor_management_system.sql';
const visitorHardeningMigrationName = '20260912_v426_visitor_management_hardening.sql';
const academicCalendarEngineMigrationName = '20260912_v427_academic_calendar_engine.sql';
const academicCalendarHardeningMigrationName = '20260912_v428_academic_calendar_hardening.sql';
const academicCalendarProductionMigrationName = '20260912_v429_academic_calendar_production.sql';
const academicPlannerSchemaMigrationName = '20260912_v429_premium_academic_planner.sql';
const academicPlannerProductionMigrationName = '20260912_v430_academic_planner_production.sql';
const eventManagementMigrationName = '20260913_v431_premium_event_management_system.sql';
const eventMediaMigrationName = '20260913_v432_event_media_docs_volunteers.sql';
const admissionWorkflowMigrationName = '20260913_v433_premium_admission_workflow_system.sql';
const admissionHardeningMigrationName = '20260913_v434_admission_workflow_hardening.sql';
const anecdoteIntelligenceMigrationName = '20260913_v435_anecdote_intelligence_engine.sql';
const anecdoteIntelligenceHardeningMigrationName = '20260913_v436_anecdote_intelligence_hardening.sql';
const omrEngineMigrationName = '20260913_v436_premium_omr_engine.sql';
const omrEngineHardeningMigrationName = '20260913_v437_omr_engine_hardening.sql';
const contentEngineMigrationName = '20260914_v438_content_engine.sql';
const contentEngineHardeningMigrationName = '20260914_v439_content_engine_hardening.sql';
const databaseBackupMigrationName = '20260914_v445_database_backup_subsystem.sql';
const transportReliabilityMigrationName = '20260921_transport_reliability.sql';
const transportGpsPrecisionMigrationName = '20261103_transport_gps_precision.sql';
const examPerSectionTimetableMigrationName = '20260923_exam_per_section_timetable.sql';
const avatarR2CleanupMigrationName = '20260930_avatar_r2_cleanup.sql';
const parentProfilePhotoPermissionMigrationName = '20260925_parent_profile_photo_permission.sql';
const examHallTicketBatchesMigrationName = '20260925_exam_hall_ticket_batches.sql';
const teacherSalaryPayrollMigrationName = '20260925_teacher_salary_payroll.sql';
const leaveSalaryApprovalMigrationName = '20260925_leave_salary_approval.sql';
const leavePayrollRecalculationMigrationName = '20260925_leave_payroll_recalculation.sql';
const payrollAttendanceSummaryMigrationName = '20260925_payroll_manual_attendance_summary.sql';
const crmHandoffCorrelationMigrationName = '20260925_crm_handoff_correlation.sql';
const examOnlySpecialSubjectsMigrationName = '20260926_exam_only_special_subjects.sql';
const accountsLeaveHalfDayMigrationName = '20260930_accounts_leave_half_day.sql';
const accountsLeaveApplyOnlyMigrationName = '20260930_accounts_leave_apply_only.sql';
const attendanceSchoolLocalDateMigrationName = '20261008_attendance_school_local_date.sql';
const examIntelligenceMigrationName = '20261115_exam_intelligence.sql';
const studentAttendanceCalendarMigrationName = '20261115_student_attendance_calendar.sql';
const roleLoginQrMigrationName = '20261013_role_login_qr.sql';
const librarianLibraryMigrationName = '20261104_librarian_library.sql';
const employeeLeaveAccessMigrationName = '20261116_employee_leave_access.sql';
const leavePartialDaysMigrationName = '20261122_leave_partial_day_compatibility.sql';
const releaseModuleMigrationName = '20261122_release_module_grants.sql';
const leaveSubmissionOutboxMigrationName = '20261120_leave_submission_outbox.sql';
const dcgdProgramContentMigrationName = '20261118_dcgd_program_content.sql';
const staffAttendanceLookupMigrationName = '20261014_staff_attendance_lookup_indexes.sql';
const databaseBackupHardeningMigrationName = '20260914_v446_backup_subsystem_hardening.sql';

const curriculumRuntimeMigrations = [
  '20260924_offline_sync_engine.sql',
  '20260924_v458_student_learning_journey.sql',
  '20260925_v459_management_curriculum_command_center.sql',
  '20260925_v460_assessment_pipeline_core.sql',
  '20260925_v461_deterministic_remediation_engine.sql',
  '20260925_v462_content_asset_architecture.sql',
  '20260925_v463_curriculum_analytics_backbone.sql',
  '20261116_question_bank_bundle.sql',
];

async function applyCompatibilityRelease(db) {
  await applyNamedSqlMigration(db, '20260924_exam_timetable_publish_governance.sql', 2026092401, { once: true });
  await applyNamedSqlMigration(db, '20261216_exam_timetable_alerts.sql', 2026121601, { once: true });
  await applyNamedSqlMigration(db, '20261207_privacy_workflows.sql', 2026120701, { once: true });
  await applyNamedSqlMigration(db, '20261207_whatsapp_pilot.sql', 2026120702, { once: true });
  await applyNamedSqlMigration(db, leavePartialDaysMigrationName, 4661118);
  await applyNamedSqlMigration(db, releaseModuleMigrationName, 4691122);
  await applyNamedSqlMigration(db, dcgdProgramContentMigrationName, 4671118);
  const modules = enabledReleaseModules();
  if (modules.has('paperforge_banks')) await applyPaperForgeMigrations(db);
  if (modules.has('curriculum_v2') || modules.has('secure_media') || modules.has('fluency_improver')) {
    await applyCurriculumMigrations(db);
  }
  if (modules.has('curriculum_v2')) await applyRegisteredMigrations(db, curriculumRuntimeMigrations);
  if (modules.has('fluency_improver')) await applyNamedSqlMigration(db, '20261115_fluency_improver.sql', 2026111501, { once: true });
  if (modules.has('school_copilot')) await applyRegisteredMigrations(db, [
    '20261109_sic_conversations.sql', '20261109_sic_event_document_pages.sql', '20261109_sic_feedback.sql',
    '20261211_sic_language_usage.sql',
  ]);
  await applyNamedSqlMigration(db, leaveSubmissionOutboxMigrationName, 4681120);
  if (process.env.AVATAR_STORAGE_PROVIDER === 'r2') await applyNamedSqlMigration(db, avatarR2CleanupMigrationName, 49300930);
  if (process.env.IMAGE_STORAGE_PROVIDER === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') await applyImageSchema(db);
}

async function applyNamedSqlMigration(db, filename, lockKey, { once = false } = {}) {
  const body = fs.readFileSync(new URL(`../migrations/${filename}`, import.meta.url), 'utf8');
  const connection = await db.reserve();
  let transactionOpen = false;
  try {
    await connection`SELECT pg_advisory_lock(${lockKey})`;
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;
    await connection.unsafe('BEGIN');
    transactionOpen = true;
    await connection`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`;
    await connection`REVOKE ALL ON schema_migrations FROM PUBLIC, anon, authenticated`;
    const [recorded] = once
      ? await connection`SELECT 1 FROM schema_migrations WHERE filename = ${filename}`
      : [];
    if (!recorded) {
      await connection.unsafe(body.replace(/^BEGIN;|^COMMIT;/gm, '').trim());
      await connection`INSERT INTO schema_migrations (filename)
        VALUES (${filename}) ON CONFLICT (filename) DO NOTHING`;
    }
    await connection.unsafe('COMMIT');
    transactionOpen = false;
  } finally {
    try {
      if (transactionOpen) await connection.unsafe('ROLLBACK');
      await connection`SELECT pg_advisory_unlock(${lockKey})`;
    } finally { connection.release(); }
  }
}

async function applyStudentLoginQrMigration(db) {
  const body = fs.readFileSync(new URL(`../migrations/${studentLoginQrMigrationName}`, import.meta.url), 'utf8');
  const connection = await db.reserve();
  let transactionOpen = false;
  try {
    await connection`SELECT pg_advisory_lock(4190910)`;
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;
    await connection.unsafe('BEGIN');
    transactionOpen = true;
    await connection.unsafe(body.replace(/^BEGIN;|^COMMIT;/gm, '').trim());
    await connection`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`;
    await connection`REVOKE ALL ON schema_migrations FROM PUBLIC, anon, authenticated`;
    await connection`INSERT INTO schema_migrations (filename)
      VALUES (${studentLoginQrMigrationName}) ON CONFLICT (filename) DO NOTHING`;
    await connection.unsafe('COMMIT');
    transactionOpen = false;
  } finally {
    try {
      if (transactionOpen) await connection.unsafe('ROLLBACK');
      await connection`SELECT pg_advisory_unlock(4190910)`;
    } finally { connection.release(); }
  }
}

async function applySmartPopupManagerMigration(db) {
  const body = fs.readFileSync(new URL(`../migrations/${smartPopupManagerMigrationName}`, import.meta.url), 'utf8');
  const connection = await db.reserve();
  let transactionOpen = false;
  try {
    await connection`SELECT pg_advisory_lock(4210911)`;
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;
    await connection.unsafe('BEGIN');
    transactionOpen = true;
    await connection.unsafe(body.replace(/^BEGIN;|^COMMIT;/gm, '').trim());
    await connection`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`;
    await connection`REVOKE ALL ON schema_migrations FROM PUBLIC, anon, authenticated`;
    await connection`INSERT INTO schema_migrations (filename)
      VALUES (${smartPopupManagerMigrationName}) ON CONFLICT (filename) DO NOTHING`;
    await connection.unsafe('COMMIT');
    transactionOpen = false;
  } finally {
    try {
      if (transactionOpen) await connection.unsafe('ROLLBACK');
      await connection`SELECT pg_advisory_unlock(4210911)`;
    } finally { connection.release(); }
  }
}

async function applyStaffAttendanceV2Migration(db) {
  const body = fs.readFileSync(
    new URL(`../migrations/${staffAttendanceV2MigrationName}`, import.meta.url),
    'utf8'
  );
  const connection = await db.reserve();
  let transactionOpen = false;
  try {
    await connection`SELECT pg_advisory_lock(4180906)`;
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;
    await connection.unsafe('BEGIN');
    transactionOpen = true;
    await connection.unsafe(body.replace(/^BEGIN;|^COMMIT;/gm, '').trim());
    await connection`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;
    await connection`REVOKE ALL ON schema_migrations FROM PUBLIC, anon, authenticated`;
    await connection`INSERT INTO schema_migrations (filename)
      VALUES (${staffAttendanceV2MigrationName}) ON CONFLICT (filename) DO NOTHING`;
    await connection.unsafe('COMMIT');
    transactionOpen = false;
  } finally {
    try {
      if (transactionOpen) await connection.unsafe('ROLLBACK');
      await connection`SELECT pg_advisory_unlock(4180906)`;
    } finally {
      connection.release();
    }
  }
}

const manifestUrl = new URL('../migrations/baselines/20260905_manifest.json', import.meta.url);
export function readReleaseBaseline() {
  const manifest = JSON.parse(fs.readFileSync(manifestUrl, 'utf8'));
  const body = fs.readFileSync(new URL(manifest.file, manifestUrl), 'utf8');
  const seed = fs.readFileSync(new URL(manifest.seed_file, manifestUrl), 'utf8');
  if (createHash('sha256').update(body).digest('hex') !== manifest.sha256) {
    throw new Error('Release baseline checksum mismatch; do not modify an established baseline');
  }
  if (createHash('sha256').update(seed).digest('hex') !== manifest.seed_sha256) {
    throw new Error('Release reference seed checksum mismatch; do not modify an established seed');
  }
  return { manifest, body, seed };
}

export async function initializeReleaseDatabase(db) {
  const { manifest, body, seed } = readReleaseBaseline();
  const connection = await db.reserve();
  let transactionOpen = false;
  try {
    await connection`SELECT pg_advisory_lock(4180906)`;
    await connection.unsafe('BEGIN');
    transactionOpen = true;
    const [tracking] = await connection`SELECT to_regclass('public.schema_baselines') AS name`;
    if (tracking.name) {
      const [existing] = await connection`SELECT sha256, seed_sha256 FROM public.schema_baselines WHERE id = ${manifest.id}`;
      if (!existing || existing.sha256 !== manifest.sha256 || existing.seed_sha256 !== manifest.seed_sha256) {
        throw new Error('Database baseline does not match this release');
      }
    } else {
      const objects = await connection`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid=c.oid AND d.classid='pg_class'::regclass AND d.deptype='e')`;
      if (objects.length) throw new Error('Fresh initialization requires an empty public application schema; use --upgrade for existing databases');
      const [platform] = await connection`SELECT to_regclass('auth.users') AS users,
        to_regprocedure('auth.uid()') AS uid, to_regprocedure('auth.role()') AS role, to_regprocedure('auth.jwt()') AS jwt`;
      if (!platform.users || !platform.uid || !platform.role || !platform.jwt) throw new Error('Supabase auth platform is required; local tests must use the isolated platform fixture');
      await connection.unsafe(body);
      await connection`SET search_path TO public, extensions`;
      await connection.unsafe(seed);
      // Remove portal access to internal automation before committing any new schema.
      const safety = fs.readFileSync(new URL('../migrations/20260905_v418_recovery_safety.sql', import.meta.url), 'utf8').replace(/^BEGIN;|^COMMIT;/gm, '');
      await connection.unsafe(safety);
      await connection`CREATE TABLE public.schema_baselines (id text PRIMARY KEY, sha256 text NOT NULL,
        seed_sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`;
      await connection`REVOKE ALL ON public.schema_baselines FROM PUBLIC, anon, authenticated`;
      await connection`INSERT INTO public.schema_baselines (id,sha256,seed_sha256)
        VALUES (${manifest.id},${manifest.sha256},${manifest.seed_sha256})`;
    }
    await connection.unsafe('COMMIT');
    transactionOpen = false;
  } finally {
    try {
      if (transactionOpen) await connection.unsafe('ROLLBACK');
      await connection`SELECT pg_advisory_unlock(4180906)`;
    }
    finally { connection.release(); }
  }
  await applyBatch1Migrations(db);
  await applyBatch2Migrations(db);
  await applyBatch3Migrations(db);
  await applyStaffAttendanceV2Migration(db);
  await applyNamedSqlMigration(db, staffAttendanceLookupMigrationName, 4601014);
  await applyStudentLoginQrMigration(db);
  await applySmartPopupManagerMigration(db);
  await applyNamedSqlMigration(db, academicCalendarEngineMigrationName, 4270912);
  await applyNamedSqlMigration(db, academicCalendarHardeningMigrationName, 4280912);
  await applyNamedSqlMigration(db, academicCalendarProductionMigrationName, 4290912);
  await applyNamedSqlMigration(db, finePenaltyMigrationName, 4220912);
  await applyNamedSqlMigration(db, fineHardeningMigrationName, 4230912);
  await applyNamedSqlMigration(db, celebrationSettingsMigrationName, 4240912);
  await applyNamedSqlMigration(db, databaseBackupMigrationName, 4450914);
  await applyNamedSqlMigration(db, databaseBackupHardeningMigrationName, 4460914);
  await applyNamedSqlMigration(db, transportReliabilityMigrationName, 4470921);
  await applyNamedSqlMigration(db, transportGpsPrecisionMigrationName, 4611103);
  await applyNamedSqlMigration(db, examPerSectionTimetableMigrationName, 4480923);
  await applyNamedSqlMigration(db, parentProfilePhotoPermissionMigrationName, 4490925);
  await applyNamedSqlMigration(db, examHallTicketBatchesMigrationName, 4500925);
  await applyNamedSqlMigration(db, teacherSalaryPayrollMigrationName, 4510925);
  await applyNamedSqlMigration(db, leaveSalaryApprovalMigrationName, 4520925);
  await applyNamedSqlMigration(db, leavePayrollRecalculationMigrationName, 4530925);
  await applyNamedSqlMigration(db, payrollAttendanceSummaryMigrationName, 4540925);
  await applyNamedSqlMigration(db, examOnlySpecialSubjectsMigrationName, 4550926);
  await applyNamedSqlMigration(db, accountsLeaveHalfDayMigrationName, 4560930);
  await applyNamedSqlMigration(db, accountsLeaveApplyOnlyMigrationName, 4570930);
  await applyNamedSqlMigration(db, attendanceSchoolLocalDateMigrationName, 4581008);
  await applyNamedSqlMigration(db, roleLoginQrMigrationName, 4591013);
  await applyNamedSqlMigration(db, librarianLibraryMigrationName, 4621104);
  await applyNamedSqlMigration(db, employeeLeaveAccessMigrationName, 4651116);
  await applyNamedSqlMigration(db, studentAttendanceCalendarMigrationName, 4631115);
  await applyNamedSqlMigration(db, examIntelligenceMigrationName, 4641115);
  await applyCompatibilityRelease(db);
}

async function verifyDcgdProgramContent(db) {
  const [row] = await db`SELECT to_regclass('public.dcgd_program_content') AS name`;
  if (!row?.name) throw new Error('Missing release table dcgd_program_content. Run the --dcgd-program-content migration.');
}

async function verifyCompatibilityRelease(db) {
  const [leave] = await db`
    SELECT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.leave_applications'::regclass
        AND tgname = 'trg_normalize_legacy_leave_half_day' AND tgenabled IN ('O', 'A')
    ) AS normalizes_legacy,
    EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid = 'public.leave_applications'::regclass
        AND conname = 'chk_leave_half_day_details' AND convalidated
    ) AS validates_details
  `;
  if (!leave?.normalizes_legacy || !leave.validates_details) throw new Error('Apply the rollback-compatible half-day leave migration');

  const [outbox] = await db`SELECT to_regclass('public.leave_submission_outbox') AS name`;
  if (!outbox?.name) throw new Error('Missing leave submission outbox. Run the --leave-submission-outbox migration.');

  if (process.env.NODE_ENV === 'production') {
    const [mixed] = await db`SELECT 1 FROM public.leave_applications WHERE half_day AND start_date <> end_date LIMIT 1`;
    if (mixed) throw new Error('Existing mixed-day leave records require reconciliation before a compatibility release');
  }

  const modules = enabledReleaseModules();
  const required = [];
  if (modules.has('curriculum_v2') || modules.has('secure_media') || modules.has('fluency_improver')) {
    await verifyAuthoringCatalog(db);
  }
  if (modules.has('curriculum_v2')) required.push(
    'sync_change_log', 'mutation_idempotency', 'student_learning_journey',
    'management_curriculum_exceptions', 'assessment_question_snapshots', 'assessment_results',
    'remediation_assignments', 'content_assets', 'curriculum_events', 'curriculum_question_bank_entries',
  );
  if (modules.has('paperforge_banks')) required.push('paperforge_school_banks', 'paperforge_paper_templates', 'paperforge_bank_topics');
  if (modules.has('fluency_improver')) required.push('fluency_consents', 'fluency_sessions', 'fluency_custom_texts');
  if (modules.has('school_copilot')) {
    if (process.env.SIC_ENABLED !== 'true') throw new Error('Set SIC_ENABLED=true before enabling school_copilot');
    await import('../routes/intelligenceCompilerRoutes.js');
    required.push('sic_conversations', 'sic_event_document_pages', 'sic_language_usage');
    const [feedback] = await db`SELECT 1 FROM schema_migrations WHERE filename = '20261109_sic_feedback.sql'`;
    if (!feedback) throw new Error('Missing Copilot feedback migration');
  }
  if (process.env.AVATAR_STORAGE_PROVIDER === 'r2') required.push('avatar_object_cleanup');
  if (process.env.IMAGE_STORAGE_PROVIDER === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') await checkImageSchema(db);
  for (const table of required) {
    const [row] = await db`SELECT to_regclass(${'public.' + table}) AS name`;
    if (!row?.name) throw new Error(`Enabled workflow requires public.${table}`);
  }
}

export async function verifyReleaseDatabase(db) {
  await verifyDcgdProgramContent(db);
  await verifyCompatibilityRelease(db);
  const required = ['school_automation_rules','automation_execution_logs','student_fees','fee_transactions','receipts','fines','fine_categories','fine_policies'];
  for (const name of required) {
    const [row] = await db`SELECT to_regclass(${`public.${name}`}) AS name`;
    if (!row.name) throw new Error(`Missing release table ${name}`);
  }
  const [column] = await db`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='automation_execution_logs' AND column_name='student_id'`;
  if (!column) throw new Error('Fee recovery forward migration is missing');
  for (const name of ['idx_auto_exec_student_created','idx_auto_exec_completed_date','idx_student_fees_recovery_due']) {
    const [index] = await db`SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${name}`;
    if (!index?.indisvalid) throw new Error(`Missing or invalid release index ${name}`);
  }
  const [examSectionColumn] = await db`SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='exam_subjects' AND column_name='class_section_id'`;
  if (!examSectionColumn) throw new Error('Exam per-section timetable migration is missing');
  const [examSectionMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${examPerSectionTimetableMigrationName}`;
  if (!examSectionMigration) throw new Error('Exam per-section timetable migration is not recorded');
  const [parentPhotoMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${parentProfilePhotoPermissionMigrationName}`;
  if (!parentPhotoMigration) throw new Error('Parent profile photo permission migration is not recorded');
  const [hallTicketMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${examHallTicketBatchesMigrationName}`;
  if (!hallTicketMigration) throw new Error('Exam hall-ticket batch migration is not recorded');
  const [teacherSalaryMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${teacherSalaryPayrollMigrationName}`;
  if (!teacherSalaryMigration) throw new Error('Teacher salary payroll migration is not recorded');
  const [teacherSalaryTable] = await db`SELECT to_regclass('public.teacher_payroll_snapshots') AS name`;
  if (!teacherSalaryTable?.name) throw new Error('Teacher salary payroll snapshot table is missing');
  const [leaveSalaryMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${leaveSalaryApprovalMigrationName}`;
  if (!leaveSalaryMigration) throw new Error('Leave salary approval migration is not recorded');
  const [leaveSalaryColumn] = await db`SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='leave_applications' AND column_name='payroll_treatment'`;
  if (!leaveSalaryColumn) throw new Error('Leave payroll treatment column is missing');
  const [leavePayrollRecalculation] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${leavePayrollRecalculationMigrationName}`;
  if (!leavePayrollRecalculation) throw new Error('Leave payroll recalculation migration is not recorded');
  const [attendanceSummaryMigration] = await db`SELECT 1 FROM schema_migrations
    WHERE filename = ${payrollAttendanceSummaryMigrationName}`;
  if (!attendanceSummaryMigration) throw new Error('Payroll attendance summary migration is not recorded');
  for (const name of ['teacher_payroll_attendance_summaries', 'school_payroll_period_overrides']) {
    const [table] = await db`SELECT to_regclass(${`public.${name}`}) AS name`;
    if (!table?.name) throw new Error(`Payroll attendance summary table is missing: ${name}`);
  }
  for (const name of ['exam_hall_ticket_batches', 'exam_hall_ticket_batch_students']) {
    const [table] = await db`SELECT to_regclass(${`public.${name}`}) AS name`;
    if (!table?.name) throw new Error(`Exam hall-ticket tracking table is missing: ${name}`);
  }
  for (const name of ['idx_exam_subjects_active_class','idx_exam_subjects_active_section']) {
    const [index] = await db`SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${name}`;
    if (!index?.indisvalid) throw new Error(`Missing or invalid release index ${name}`);
  }
  for (const name of ['school_automation_rules','automation_execution_logs']) {
    const [access] = await db`SELECT c.relrowsecurity AS rls,
      has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS portal,
      has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS anonymous
      FROM pg_class c WHERE c.oid=${`public.${name}`}::regclass`;
    if (!access.rls || access.portal || access.anonymous) throw new Error(`Internal table access is unsafe: ${name}`);
  }
  const [loginQrAccess] = await db`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
    has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS portal,
    has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS anonymous
    FROM pg_class c WHERE c.oid='public.student_login_qr_credentials'::regclass`;
  if (!loginQrAccess?.rls || !loginQrAccess?.force_rls || loginQrAccess.portal || loginQrAccess.anonymous) {
    throw new Error('Student login QR credential storage is missing or unsafe');
  }
  const referenceCounts = await db`SELECT
    (SELECT count(*)::int FROM genders) AS genders,
    (SELECT count(*)::int FROM student_statuses) AS student_statuses,
    (SELECT count(*)::int FROM staff_statuses) AS staff_statuses,
    (SELECT count(*)::int FROM relationship_types) AS relationship_types`;
  const references = referenceCounts[0];
  if (references.genders < 3 || references.student_statuses < 5 || references.staff_statuses < 4 || references.relationship_types < 5) {
    throw new Error('Required release reference data is incomplete');
  }
  await verifyBatch2Database(db);
  await verifyBatch3Database(db);
  const v2Tables = [
    'campus_attendance_policies',
    'staff_device_registrations',
    'staff_device_sessions',
    'staff_device_request_nonces',
    'attendance_challenges',
    'staff_attendance_events',
    'staff_attendance_exceptions',
    'staff_attendance_audit_logs',
  ];
  for (const name of v2Tables) {
    const [access] = await db`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
      has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS portal,
      has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS anonymous
      FROM pg_class c WHERE c.oid=${`public.${name}`}::regclass`;
    if (!access || !access.rls || !access.force_rls || access.portal || access.anonymous) {
      throw new Error(`Missing or unsafe Staff Attendance V2 table: ${name}`);
    }
  }
  for (const columnName of ['check_in_time', 'check_out_time', 'verification_source', 'is_verified', 'is_finalized']) {
    const [column] = await db`SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='staff_attendance' AND column_name=${columnName}`;
    if (!column) throw new Error(`Missing Staff Attendance V2 column staff_attendance.${columnName}`);
  }
  const [installationColumn] = await db`SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='staff_device_registrations' AND column_name='installation_id'`;
  if (!installationColumn) throw new Error('Missing Staff Attendance V2 installation binding');
  for (const name of [
    'uq_active_registration_per_person',
    'uq_active_registration_per_device',
    'uq_active_registration_per_installation',
    'uq_active_staff_device_session',
    'uq_pending_staff_att_exception',
  ]) {
    const [index] = await db`SELECT i.indisvalid, i.indisunique
      FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=${name}`;
    if (!index?.indisvalid || !index?.indisunique) throw new Error(`Missing Staff Attendance V2 invariant: ${name}`);
  }
  const [missingPermissions] = await db`
    SELECT count(*)::int AS count
    FROM schools s
    CROSS JOIN (VALUES
      ('staff_attendance.self'),
      ('staff_attendance.manage'),
      ('staff_attendance.correct')
    ) expected(code)
    LEFT JOIN permissions p ON p.school_id=s.id AND p.code=expected.code AND p.deleted_at IS NULL
    WHERE p.id IS NULL
  `;
  if (missingPermissions.count) throw new Error('Staff Attendance V2 school permissions are incomplete');
  const [missingMappings] = await db`
    WITH required(role_code, permission_code) AS (VALUES
      ('staff', 'staff_attendance.self'),
      ('teacher', 'staff_attendance.self'),
      ('principal', 'staff_attendance.self'),
      ('principal', 'staff_attendance.manage'),
      ('principal', 'staff_attendance.correct'),
      ('admin', 'staff_attendance.manage'),
      ('admin', 'staff_attendance.correct')
    )
    SELECT count(*)::int AS count
    FROM roles r
    JOIN required expected ON expected.role_code=r.code
    JOIN permissions p ON p.school_id=r.school_id AND p.code=expected.permission_code AND p.deleted_at IS NULL
    LEFT JOIN role_permissions rp ON rp.school_id=r.school_id AND rp.role_id=r.id
      AND rp.permission_id=p.id AND rp.deleted_at IS NULL
    WHERE r.deleted_at IS NULL AND rp.role_id IS NULL
  `;
  if (missingMappings.count) throw new Error('Staff Attendance V2 role mappings are incomplete');
  const [popupTable] = await db`SELECT to_regclass('public.popups') AS name`;
  if (!popupTable?.name) throw new Error('Smart Popup Manager tables are missing');
  const [celebrationSettings] = await db`SELECT to_regclass('public.school_celebration_settings') AS name`;
  if (!celebrationSettings?.name) throw new Error('Celebration settings table is missing');
  const [visitorTables] = await db`SELECT to_regclass('public.visitor_requests') AS name`;
  if (!visitorTables?.name) throw new Error('Visitor management tables are missing');
  const [missingPopupPermissions] = await db`
    SELECT count(*)::int AS count
    FROM schools s
    CROSS JOIN (VALUES
      ('popups.view'),
      ('popups.create'),
      ('popups.update'),
      ('popups.delete'),
      ('popups.publish'),
      ('popups.analytics')
    ) expected(code)
    LEFT JOIN permissions p ON p.school_id=s.id AND p.code=expected.code AND p.deleted_at IS NULL
    WHERE p.id IS NULL
  `;
  if (missingPopupPermissions.count) throw new Error('Smart Popup Manager school permissions are incomplete');
  const [calendarTable] = await db`SELECT to_regclass('public.calendar_events') AS name`;
  if (!calendarTable?.name) throw new Error('Academic calendar tables are missing');
  const [plannerTable] = await db`SELECT to_regclass('public.academic_plans') AS name`;
  if (!plannerTable?.name) throw new Error('Academic planner tables are missing');
  const [contentTable] = await db`SELECT to_regclass('public.content_items') AS name`;
  if (!contentTable?.name) throw new Error('Content engine tables are missing');
  const [contentSchedules] = await db`SELECT to_regclass('public.content_schedules') AS name`;
  if (!contentSchedules?.name) throw new Error('Content engine schedules table is missing');
  const [contentPerms] = await db`
    SELECT count(*)::int AS count
    FROM schools s
    CROSS JOIN (VALUES
      ('content.view'),
      ('content.create'),
      ('content.submit'),
      ('content.approve'),
      ('content.publish'),
      ('content.manage')
    ) expected(code)
    LEFT JOIN permissions p ON p.school_id=s.id AND p.code=expected.code AND p.deleted_at IS NULL
    WHERE p.id IS NULL
  `;
  if (contentPerms.count) throw new Error('Content engine school permissions are incomplete');
  const [backupJobsTable] = await db`SELECT to_regclass('public.backup_jobs') AS name`;
  if (!backupJobsTable?.name) throw new Error('Database backup subsystem tables are missing');
  const [backupEventsTable] = await db`SELECT to_regclass('public.backup_events') AS name`;
  if (!backupEventsTable?.name) throw new Error('Database backup events table is missing');
  const [backupSettingsTable] = await db`SELECT to_regclass('public.backup_settings') AS name`;
  if (!backupSettingsTable?.name) throw new Error('Database backup settings table is missing');
  const [attendanceDateCheck] = await db`SELECT pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conname = 'chk_attendance_date_past'`;
  if (!String(attendanceDateCheck?.definition || '').includes('attendance_date_is_not_future')) {
    throw new Error('Attendance date check still uses the database clock');
  }
  const [libraryCheck] = await db`SELECT to_regclass('public.library_books') AS books,
    to_regclass('public.library_copies') AS copies, to_regclass('public.library_loans') AS loans,
    to_regclass('public.library_reservations') AS reservations, to_regclass('public.library_settings') AS settings,
    to_regclass('public.library_activity') AS activity`;
  if (!libraryCheck || Object.values(libraryCheck).some((value) => !value)) throw new Error('Library tables are missing');
  const [attendanceCalendarCheck] = await db`SELECT to_regclass('public.attendance_calendar_policies') AS policies,
    to_regclass('public.attendance_report_finalizations') AS reports, to_regclass('public.attendance_calendar_alerts') AS alerts`;
  if (!attendanceCalendarCheck || Object.values(attendanceCalendarCheck).some(value => !value)) throw new Error('Student attendance calendar migration is missing');
  const [leavePartialCheck] = await db`
    SELECT count(*)::int AS columns FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'leave_applications'
      AND column_name IN ('half_day_date', 'half_day_period')
  `;
  if (leavePartialCheck?.columns !== 2) throw new Error('Partial-day leave migration is missing');
  if (process.env.SCHOOLIMS_REQUIRE_FINANCE_MIGRATIONS === 'true') {
    const [finance] = await db`
      SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = ${receiptNumberWidthMigration}) AS receipt_width
    `;
    if (!finance?.receipt_width) {
      throw new Error('Apply the receipt number width migration before deploying');
    }
  }
  return { ready: true, migrationScope: 'Batches 1-3 + Staff Attendance V2 + Smart Popup Manager + Academic Calendar + Academic Planner + Content Engine + Database Backups + Library', freshBaseline: readReleaseBaseline().manifest.id };
}

function sessionConnectionUrl(source) {
  return String(source)
    .replace(/pooler\.supabase\.com:6543/i, 'pooler.supabase.com:5432')
    .replace(/[?&]pgbouncer=true/i, '');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['--init','--upgrade','--check','--compatibility-release','--student-login-qr','--library','--attendance-calendar','--exam-intelligence','--leave-partial-days','--leave-submission-outbox','--dcgd-program-content','--paperforge-templates','--receipt-number-width','--diary-private-attachments','--support-notification-leases','--fee-collection-references'].includes(mode)) {
    throw new Error('Usage: node scripts/migrate_release.js --init | --upgrade | --check | --compatibility-release | --student-login-qr | --library | --attendance-calendar | --exam-intelligence | --leave-partial-days | --leave-submission-outbox | --dcgd-program-content | --paperforge-templates | --receipt-number-width | --diary-private-attachments | --support-notification-leases | --fee-collection-references');
  }
  const source = process.env.DATABASE_URL_DIRECT || process.env.DATABASE_URL;
  if (!source) throw new Error('Set DATABASE_URL_DIRECT to a direct/session connection');
  const connectionUrl = sessionConnectionUrl(source);
  if (/pooler\.supabase\.com:6543/i.test(connectionUrl)) {
    throw new Error('Use a direct/session connection, not the transaction pooler');
  }
  const local = /localhost|127\.0\.0\.1/.test(connectionUrl);
  const db = postgres(connectionUrl, { max: 2, prepare: false, ssl: local ? false : 'require' });
  try {
    if (mode==='--init') await initializeReleaseDatabase(db);
    if (mode==='--compatibility-release') await applyCompatibilityRelease(db);
    if (mode==='--upgrade') {
      await applyBatch1Migrations(db);
      await applyBatch2Migrations(db);
      await applyBatch3Migrations(db);
      await applyStaffAttendanceV2Migration(db);
      await applyNamedSqlMigration(db, staffAttendanceLookupMigrationName, 4601014);
      await applyStudentLoginQrMigration(db);
      await applySmartPopupManagerMigration(db);
      await applyNamedSqlMigration(db, finePenaltyMigrationName, 4220912);
      await applyNamedSqlMigration(db, fineHardeningMigrationName, 4230912);
      await applyNamedSqlMigration(db, celebrationSettingsMigrationName, 4240912);
      await applyNamedSqlMigration(db, visitorManagementMigrationName, 4250912);
      await applyNamedSqlMigration(db, visitorHardeningMigrationName, 4260912);
      await applyNamedSqlMigration(db, academicCalendarEngineMigrationName, 4270912);
      await applyNamedSqlMigration(db, academicCalendarHardeningMigrationName, 4280912);
      await applyNamedSqlMigration(db, academicCalendarProductionMigrationName, 4290912);
      await applyNamedSqlMigration(db, academicPlannerSchemaMigrationName, 4300912);
      await applyNamedSqlMigration(db, academicPlannerProductionMigrationName, 4301912);
      await applyNamedSqlMigration(db, eventManagementMigrationName, 4310913);
      await applyNamedSqlMigration(db, eventMediaMigrationName, 4320913);
      await applyNamedSqlMigration(db, admissionWorkflowMigrationName, 4330913);
      await applyNamedSqlMigration(db, admissionHardeningMigrationName, 4340913);
      await applyNamedSqlMigration(db, anecdoteIntelligenceMigrationName, 4350913);
      await applyNamedSqlMigration(db, anecdoteIntelligenceHardeningMigrationName, 4360913);
      await applyNamedSqlMigration(db, omrEngineMigrationName, 4361913);
      await applyNamedSqlMigration(db, omrEngineHardeningMigrationName, 4370913);
      await applyNamedSqlMigration(db, contentEngineMigrationName, 4380914);
      await applyNamedSqlMigration(db, contentEngineHardeningMigrationName, 4390914);
      await applyNamedSqlMigration(db, databaseBackupMigrationName, 4450914);
      await applyNamedSqlMigration(db, databaseBackupHardeningMigrationName, 4460914);
      await applyNamedSqlMigration(db, transportReliabilityMigrationName, 4470921);
      await applyNamedSqlMigration(db, transportGpsPrecisionMigrationName, 4611103);
      await applyNamedSqlMigration(db, examPerSectionTimetableMigrationName, 4480923);
      await applyNamedSqlMigration(db, parentProfilePhotoPermissionMigrationName, 4490925);
      await applyNamedSqlMigration(db, examHallTicketBatchesMigrationName, 4500925);
      await applyNamedSqlMigration(db, teacherSalaryPayrollMigrationName, 4510925);
      await applyNamedSqlMigration(db, leaveSalaryApprovalMigrationName, 4520925);
      await applyNamedSqlMigration(db, leavePayrollRecalculationMigrationName, 4530925);
      await applyNamedSqlMigration(db, payrollAttendanceSummaryMigrationName, 4540925);
      await applyNamedSqlMigration(db, crmHandoffCorrelationMigrationName, 4550925);
      await applyNamedSqlMigration(db, examOnlySpecialSubjectsMigrationName, 4550926);
      await applyNamedSqlMigration(db, accountsLeaveHalfDayMigrationName, 4560930);
      await applyNamedSqlMigration(db, accountsLeaveApplyOnlyMigrationName, 4570930);
      await applyNamedSqlMigration(db, attendanceSchoolLocalDateMigrationName, 4581008);
      await applyNamedSqlMigration(db, roleLoginQrMigrationName, 4591013);
      await applyNamedSqlMigration(db, librarianLibraryMigrationName, 4621104);
      await applyNamedSqlMigration(db, employeeLeaveAccessMigrationName, 4651116);
      await applyNamedSqlMigration(db, studentAttendanceCalendarMigrationName, 4631115);
      await applyNamedSqlMigration(db, examIntelligenceMigrationName, 4641115);
      await applyCompatibilityRelease(db);
    }
    if (mode==='--fee-collection-references') {
      await applyNamedSqlMigration(db, feeCollectionReferencesMigration, 2026120604, { once: true });
      console.log('Fee collection references are installed');
    } else if (mode==='--support-notification-leases') {
      await applyNamedSqlMigration(db, supportNotificationLeaseMigration, 2026120603, { once: true });
      console.log('Support notification leases are installed');
    } else if (mode==='--diary-private-attachments') {
      await applyNamedSqlMigration(db, diaryPrivateAttachmentsMigration, 2026120602, { once: true });
      console.log('Diary attachment ownership is installed');
    } else if (mode==='--receipt-number-width') {
      await applyNamedSqlMigration(db, receiptNumberWidthMigration, 2026120601, { once: true });
      console.log('Receipt number width and allocator grants are installed');
    } else if (mode==='--paperforge-templates') {
      await applyPaperForgeMigrations(db);
      console.log('PaperForge templates and topic index are installed');
    } else if (mode==='--dcgd-program-content') {
      await applyNamedSqlMigration(db, dcgdProgramContentMigrationName, 4671118);
      await verifyDcgdProgramContent(db);
      console.log('DCGD program content storage is installed');
    } else if (mode==='--leave-submission-outbox') {
      await applyNamedSqlMigration(db, leaveSubmissionOutboxMigrationName, 4681120);
      console.log('Scheduled leave submission outbox is installed');
    } else if (mode==='--leave-partial-days') {
      await applyNamedSqlMigration(db, leavePartialDaysMigrationName, 4661118);
      console.log('Half-day dates and morning/afternoon sessions are installed');
    } else if (mode==='--exam-intelligence') {
      await applyNamedSqlMigration(db, examIntelligenceMigrationName, 4641115);
      console.log('Exam Intelligence storage installed; school flags remain unchanged');
    } else if (mode==='--attendance-calendar') {
      for (const table of ['calendar_events', 'calendar_event_targets', 'exams', 'exam_subjects', 'events', 'event_audience_targets']) {
        const [row] = await db`SELECT to_regclass(${'public.' + table}) AS name`;
        if (!row?.name) throw new Error(`Install the existing academic calendar, exam timetable and events migrations first: ${table} is missing`);
      }
      await applyNamedSqlMigration(db, studentAttendanceCalendarMigrationName, 4631115);
      console.log('Student attendance calendar storage is installed; school rollout flags remain unchanged');
    } else if (mode==='--library') {
      await applyNamedSqlMigration(db, librarianLibraryMigrationName, 4621104);
      await applyNamedSqlMigration(db, employeeLeaveAccessMigrationName, 4651116);
      const [row] = await db`SELECT to_regclass('public.library_loans') AS name`;
      if (!row?.name) throw new Error('Library tables were not created');
      console.log('Librarian role and library storage are installed');
    } else if (mode==='--student-login-qr') {
      await applyStudentLoginQrMigration(db);
      const [row] = await db`SELECT to_regclass('public.student_login_qr_credentials') AS name`;
      if (!row?.name) throw new Error('student_login_qr_credentials was not created');
      console.log('student_login_qr_credentials is installed');
    } else {
      console.log(await verifyReleaseDatabase(db));
    }
  } finally { await db.end({ timeout: 5 }); }
}
