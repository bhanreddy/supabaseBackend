/**
 * hardDeleteStudent.js
 * ─────────────────────────────────────────────────────────────────────────────
 * PERMANENT, irreversible wipe of a single student and every row that belongs to
 * them, scoped to one school (multi-tenant safe). Generalised from the one-off
 * scripts/hardDeleteSingleStudent.js so the accounts portal can trigger it per
 * student behind a 3-step confirmation flow.
 *
 * Safety model:
 *   • schoolId is a validated integer (from the caller's JWT) and studentId a
 *     validated UUID (URL param). studentId is only ever bound through
 *     parameterised tagged templates; the only value interpolated into raw SQL
 *     strings is the integer schoolId — so there is no injection surface.
 *   • Everything runs in ONE transaction; any error rolls the whole thing back.
 *   • Linked parents are removed ONLY when they have no other children in the
 *     school. Auth users are deleted from Supabase AFTER the DB commit.
 */
import sql, { supabaseAdmin } from '../db.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fine tables shipped across v422/v423. Some environments have `fines` without
// the later child tables, so hard-delete must skip missing relations.
const FINE_RELATED_TABLES = [
  'fines',
  'fine_attachments',
  'fine_adjustments',
  'fine_waivers',
  'fine_disputes',
  'fine_payments',
  'fine_warning_events',
];

async function existingPublicTables(db, names) {
  if (!names.length) return new Set();
  const rows = await db`
    SELECT c.relname AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname = ANY(${names})
  `;
  return new Set(rows.map((row) => row.name));
}

async function countMatching(db, run) {
  const [row] = await run();
  return Number(row?.count ?? 0);
}

async function queryFineRelatedCounts(db, schoolId, studentId, tables) {
  let fineCount = 0;
  let related = 0;

  if (tables.has('fines')) {
    fineCount = await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fines
      WHERE student_id = ${studentId} AND school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_waivers')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_waivers
      WHERE student_id = ${studentId} AND school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_disputes')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_disputes
      WHERE student_id = ${studentId} AND school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_payments') && tables.has('fines')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_payments fp
      JOIN public.fines f ON f.id = fp.fine_id
      WHERE f.student_id = ${studentId}
        AND f.school_id = ${schoolId}
        AND fp.school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_adjustments') && tables.has('fines')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_adjustments fadj
      JOIN public.fines f ON f.id = fadj.fine_id
      WHERE f.student_id = ${studentId}
        AND f.school_id = ${schoolId}
        AND fadj.school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_attachments') && tables.has('fines')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_attachments fatt
      JOIN public.fines f ON f.id = fatt.fine_id
      WHERE f.student_id = ${studentId}
        AND f.school_id = ${schoolId}
        AND fatt.school_id = ${schoolId}
    `);
  }
  if (tables.has('fine_warning_events')) {
    related += await countMatching(db, () => db`
      SELECT COUNT(*)::int AS count
      FROM public.fine_warning_events
      WHERE student_id = ${studentId} AND school_id = ${schoolId}
    `);
  }

  return { fineCount, related };
}

function validateDeleteTarget(schoolId, studentId) {
  const sid = typeof schoolId === 'number' ? schoolId : Number(schoolId);
  if (!Number.isInteger(sid) || sid <= 0) throw new Error('Invalid schoolId');
  if (typeof studentId !== 'string' || !UUID_RE.test(studentId)) throw new Error('Invalid studentId');
  return sid;
}

function normalizeFeePreview(row = {}) {
  const feeRecordCount = Number(row.fee_record_count ?? 0);
  const paymentTransactionCount = Number(row.payment_transaction_count ?? 0);
  const receiptCount = Number(row.receipt_count ?? 0);
  const relatedFinancialRecordCount = Number(row.related_financial_record_count ?? 0);
  const fineCount = Number(row.fine_count ?? 0);

  return {
    has_fee_records: feeRecordCount > 0
      || paymentTransactionCount > 0
      || receiptCount > 0
      || relatedFinancialRecordCount > 0
      || fineCount > 0,
    fee_record_count: feeRecordCount,
    active_fee_record_count: Number(row.active_fee_record_count ?? 0),
    payment_transaction_count: paymentTransactionCount,
    receipt_count: receiptCount,
    related_financial_record_count: relatedFinancialRecordCount,
    fine_count: fineCount,
    total_due: Number(row.total_due ?? 0),
    total_discount: Number(row.total_discount ?? 0),
    total_paid: Number(row.total_paid ?? 0),
    balance: Number(row.balance ?? 0),
  };
}

async function queryFeePreview(db, schoolId, studentId) {
  const fineTables = await existingPublicTables(db, FINE_RELATED_TABLES);
  const [row] = await db`
    SELECT
      (SELECT COUNT(*)::int
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}) AS fee_record_count,
      (SELECT COUNT(*)::int
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}
         AND sf.deleted_at IS NULL) AS active_fee_record_count,
      (SELECT COUNT(*)::int
       FROM public.fee_transactions ft
       JOIN public.student_fees sf ON sf.id = ft.student_fee_id
       WHERE sf.student_id = ${studentId}
         AND sf.school_id = ${schoolId}
         AND ft.school_id = ${schoolId}) AS payment_transaction_count,
      (SELECT COUNT(*)::int
       FROM public.receipts r
       WHERE r.student_id = ${studentId} AND r.school_id = ${schoolId}) AS receipt_count,
      (
        (SELECT COUNT(*) FROM public.fee_adjustments fa
         WHERE fa.student_id = ${studentId} AND fa.school_id = ${schoolId})
        + (SELECT COUNT(*) FROM public.defaulter_dues dd
           WHERE dd.student_id = ${studentId} AND dd.school_id = ${schoolId})
        + (SELECT COUNT(*) FROM public.defaulter_payments dp
           JOIN public.defaulter_dues dd ON dd.id = dp.defaulter_due_id
           WHERE dd.student_id = ${studentId}
             AND dd.school_id = ${schoolId}
             AND dp.school_id = ${schoolId})
        + (SELECT COUNT(*) FROM public.transport_fee_payments tfp
           WHERE tfp.student_id = ${studentId} AND tfp.school_id = ${schoolId})
      )::int AS related_financial_record_count,
      (SELECT COALESCE(SUM(sf.amount_due), 0)
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}) AS total_due,
      (SELECT COALESCE(SUM(sf.discount), 0)
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}) AS total_discount,
      (SELECT COALESCE(SUM(sf.amount_paid), 0)
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}) AS total_paid,
      (SELECT COALESCE(SUM(sf.amount_due - sf.discount - sf.amount_paid), 0)
       FROM public.student_fees sf
       WHERE sf.student_id = ${studentId} AND sf.school_id = ${schoolId}) AS balance
  `;
  const { fineCount, related } = await queryFineRelatedCounts(db, schoolId, studentId, fineTables);

  return normalizeFeePreview({
    ...row,
    related_financial_record_count: Number(row.related_financial_record_count ?? 0) + related,
    fine_count: fineCount,
  });
}

export class FeeRecordsConfirmationRequiredError extends Error {
  constructor(preview) {
    super('Fee records exist for this student. Confirm fee deletion before continuing.');
    this.name = 'FeeRecordsConfirmationRequiredError';
    this.code = 'FEE_RECORDS_CONFIRMATION_REQUIRED';
    this.preview = preview;
  }
}

/**
 * Read-only preview used at the start of the hard-delete flow.
 * Returns null when the student does not belong to the requested school.
 */
export async function getStudentHardDeletePreview(schoolId, studentId) {
  const sid = validateDeleteTarget(schoolId, studentId);
  const [student] = await sql`
    SELECT id FROM public.students
    WHERE id = ${studentId} AND school_id = ${sid}
  `;
  if (!student) return null;
  return queryFeePreview(sql, sid, studentId);
}

async function runDeleteTransaction(tx, schoolId, studentId, { confirmFeeDeletion, preserveGuardianRecords }) {
  // Prevent a fee assignment from being inserted after the safety check. The
  // student row stays locked until this transaction commits or rolls back.
  await tx`
    SELECT id FROM public.students
    WHERE id = ${studentId} AND school_id = ${schoolId}
    FOR UPDATE
  `;

  // ── Resolve the blast radius into temp tables (parameterised, safe) ──────────
  await tx`
    CREATE TEMP TABLE target_students ON COMMIT DROP AS
    SELECT id, person_id FROM public.students
    WHERE id = ${studentId} AND school_id = ${schoolId}
  `;
  await tx`
    CREATE TEMP TABLE target_users ON COMMIT DROP AS
    SELECT u.id, u.person_id FROM public.users u
    JOIN target_students ts ON ts.person_id = u.person_id
    WHERE u.school_id = ${schoolId}
  `;
  // Explicit PK so parent-person inserts can safely de-dupe.
  await tx`
    CREATE TEMP TABLE target_persons (
      id UUID PRIMARY KEY
    ) ON COMMIT DROP
  `;
  await tx`
    INSERT INTO target_persons (id)
    SELECT person_id FROM target_students
    WHERE person_id IS NOT NULL
  `;
  // Parents are shared entities — only orphaned ones (no other child) get wiped.
  await tx`
    CREATE TEMP TABLE target_parents ON COMMIT DROP AS
    SELECT sp.parent_id AS id
    FROM public.student_parents sp
    JOIN target_students ts ON ts.id = sp.student_id
    WHERE sp.school_id = ${schoolId}
      AND NOT ${preserveGuardianRecords}
      AND NOT EXISTS (
        SELECT 1 FROM public.student_parents sp2
        WHERE sp2.parent_id = sp.parent_id
          AND sp2.student_id <> ${studentId}
          AND sp2.school_id = ${schoolId}
      )
  `;
  await tx`
    INSERT INTO target_persons (id)
    SELECT p.person_id FROM public.parents p
    JOIN target_parents tp ON tp.id = p.id
    WHERE p.school_id = ${schoolId} AND p.person_id IS NOT NULL
    ON CONFLICT DO NOTHING
  `;

  // Re-check inside the locked delete transaction. The UI preview is useful to
  // the operator, but this is the enforcement point and cannot be bypassed by
  // an outdated client calling the endpoint directly.
  const feePreview = await queryFeePreview(tx, schoolId, studentId);
  if (feePreview.has_fee_records && confirmFeeDeletion !== true) {
    throw new FeeRecordsConfirmationRequiredError(feePreview);
  }

  const stats = {};
  const del = async (label, query) => {
    const rows = await tx.unsafe(query);
    stats[label] = Number(rows[0]?.count ?? 0);
  };

  // ── Fees & receipts ──────────────────────────────────────────────────────────
  await del('receipt_items_fee_tx', `
    WITH deleted AS (
      DELETE FROM public.receipt_items ri
      USING public.fee_transactions ft, public.student_fees sf, target_students ts
      WHERE ri.fee_transaction_id = ft.id AND ft.student_fee_id = sf.id
        AND sf.student_id = ts.id AND ri.school_id = ${schoolId}
      RETURNING ri.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('receipt_items_receipts', `
    WITH deleted AS (
      DELETE FROM public.receipt_items ri
      USING public.receipts r, target_students ts
      WHERE ri.receipt_id = r.id AND r.student_id = ts.id AND ri.school_id = ${schoolId}
      RETURNING ri.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // The fee-transaction guard trigger blocks manual deletes; it re-enables below.
  await tx`ALTER TABLE public.fee_transactions DISABLE TRIGGER trg_guard_fee_txn`;
  try {
    await del('fee_transactions_refunds', `
      WITH deleted AS (
        DELETE FROM public.fee_transactions ft
        USING public.student_fees sf, target_students ts
        WHERE ft.student_fee_id = sf.id AND sf.student_id = ts.id
          AND ft.school_id = ${schoolId} AND ft.refund_of IS NOT NULL
        RETURNING ft.id
      ) SELECT count(*)::int AS count FROM deleted`);

    await del('fee_transactions', `
      WITH deleted AS (
        DELETE FROM public.fee_transactions ft
        USING public.student_fees sf, target_students ts
        WHERE ft.student_fee_id = sf.id AND sf.student_id = ts.id AND ft.school_id = ${schoolId}
        RETURNING ft.id
      ) SELECT count(*)::int AS count FROM deleted`);
  } finally {
    await tx`ALTER TABLE public.fee_transactions ENABLE TRIGGER trg_guard_fee_txn`;
  }

  await del('receipts', `
    WITH deleted AS (
      DELETE FROM public.receipts r USING target_students ts
      WHERE r.student_id = ts.id AND r.school_id = ${schoolId}
      RETURNING r.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('defaulter_payments', `
    WITH deleted AS (
      DELETE FROM public.defaulter_payments dp
      USING public.defaulter_dues dd, target_students ts
      WHERE dp.defaulter_due_id = dd.id AND dd.student_id = ts.id AND dp.school_id = ${schoolId}
      RETURNING dp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('defaulter_dues', `
    WITH deleted AS (
      DELETE FROM public.defaulter_dues dd USING target_students ts
      WHERE dd.student_id = ts.id AND dd.school_id = ${schoolId}
      RETURNING dd.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('fee_adjustments', `
    WITH deleted AS (
      DELETE FROM public.fee_adjustments fa USING target_students ts
      WHERE fa.student_id = ts.id AND fa.school_id = ${schoolId}
      RETURNING fa.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('student_fees', `
    WITH deleted AS (
      DELETE FROM public.student_fees sf USING target_students ts
      WHERE sf.student_id = ts.id AND sf.school_id = ${schoolId}
      RETURNING sf.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('transport_fee_payments', `
    WITH deleted AS (
      DELETE FROM public.transport_fee_payments tfp USING target_students ts
      WHERE tfp.student_id = ts.id AND tfp.school_id = ${schoolId}
      RETURNING tfp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // Fines reference students with ON DELETE RESTRICT. Child tables (payments /
  // waivers / disputes / adjustments) also restrict deletes of the fine itself.
  // Skip any relation that this database has not migrated yet.
  const fineTables = await existingPublicTables(tx, FINE_RELATED_TABLES);

  if (fineTables.has('fine_attachments') && fineTables.has('fines')) {
    await del('fine_attachments', `
      WITH deleted AS (
        DELETE FROM public.fine_attachments fa
        USING public.fines f, target_students ts
        WHERE fa.fine_id = f.id AND f.student_id = ts.id AND fa.school_id = ${schoolId}
        RETURNING fa.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fine_adjustments') && fineTables.has('fines')) {
    await del('fine_adjustments', `
      WITH deleted AS (
        DELETE FROM public.fine_adjustments fadj
        USING public.fines f, target_students ts
        WHERE fadj.fine_id = f.id AND f.student_id = ts.id AND fadj.school_id = ${schoolId}
        RETURNING fadj.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fine_waivers') && fineTables.has('fines')) {
    await del('fine_waivers', `
      WITH deleted AS (
        DELETE FROM public.fine_waivers fw
        USING public.fines f, target_students ts
        WHERE fw.fine_id = f.id AND f.student_id = ts.id AND fw.school_id = ${schoolId}
        RETURNING fw.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fine_disputes') && fineTables.has('fines')) {
    await del('fine_disputes', `
      WITH deleted AS (
        DELETE FROM public.fine_disputes fd
        USING public.fines f, target_students ts
        WHERE fd.fine_id = f.id AND fd.student_id = ts.id AND fd.school_id = ${schoolId}
        RETURNING fd.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fine_payments') && fineTables.has('fines')) {
    await del('fine_payments', `
      WITH deleted AS (
        DELETE FROM public.fine_payments fp
        USING public.fines f, target_students ts
        WHERE fp.fine_id = f.id AND f.student_id = ts.id AND fp.school_id = ${schoolId}
        RETURNING fp.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fines')) {
    await del('fines', `
      WITH deleted AS (
        DELETE FROM public.fines f USING target_students ts
        WHERE f.student_id = ts.id AND f.school_id = ${schoolId}
        RETURNING f.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  if (fineTables.has('fine_warning_events')) {
    await del('fine_warning_events', `
      WITH deleted AS (
        DELETE FROM public.fine_warning_events fwe USING target_students ts
        WHERE fwe.student_id = ts.id AND fwe.school_id = ${schoolId}
        RETURNING fwe.id
      ) SELECT count(*)::int AS count FROM deleted`);
  }

  // ── Academics ────────────────────────────────────────────────────────────────
  await del('daily_attendance', `
    WITH deleted AS (
      DELETE FROM public.daily_attendance da
      USING public.student_enrollments se, target_students ts
      WHERE da.student_enrollment_id = se.id AND se.student_id = ts.id AND da.school_id = ${schoolId}
      RETURNING da.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // Published exams lock mark deletes. This wipe is an authorized student purge,
  // so the lock is lifted only for this statement and restored immediately.
  await tx`ALTER TABLE public.marks DISABLE TRIGGER trg_lock_published_result_marks`;
  try {
    await del('marks', `
      WITH deleted AS (
        DELETE FROM public.marks m
        USING public.student_enrollments se, target_students ts
        WHERE m.student_enrollment_id = se.id AND se.student_id = ts.id AND m.school_id = ${schoolId}
        RETURNING m.id
      ) SELECT count(*)::int AS count FROM deleted`);
  } finally {
    await tx`ALTER TABLE public.marks ENABLE TRIGGER trg_lock_published_result_marks`;
  }

  await del('student_enrollments', `
    WITH deleted AS (
      DELETE FROM public.student_enrollments se USING target_students ts
      WHERE se.student_id = ts.id AND se.school_id = ${schoolId}
      RETURNING se.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('discipline_records', `
    WITH deleted AS (
      DELETE FROM public.discipline_records dr USING target_students ts
      WHERE dr.student_id = ts.id AND dr.school_id = ${schoolId}
      RETURNING dr.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('hostel_allocations', `
    WITH deleted AS (
      DELETE FROM public.hostel_allocations ha USING target_students ts
      WHERE ha.student_id = ts.id AND ha.school_id = ${schoolId}
      RETURNING ha.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('issued_certificates', `
    WITH deleted AS (
      DELETE FROM public.issued_certificates ic USING target_students ts
      WHERE ic.student_id = ts.id AND ic.school_id = ${schoolId}
      RETURNING ic.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('parent_visits', `
    WITH deleted AS (
      DELETE FROM public.parent_visits pv USING target_students ts
      WHERE pv.student_id = ts.id AND pv.school_id = ${schoolId}
      RETURNING pv.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // Complaints are kept (school record) but unlinked from the deleted student.
  const complaintUpdates = await tx`
    UPDATE public.complaints c SET raised_for_student_id = NULL
    FROM target_students ts
    WHERE c.raised_for_student_id = ts.id AND c.school_id = ${schoolId}
    RETURNING c.id
  `;
  stats.complaints_unlinked = complaintUpdates.length;

  // ── Learning-program progress + transport ───────────────────────────────────
  await del('student_life_values_progress', `
    WITH deleted AS (
      DELETE FROM public.student_life_values_progress slvp USING target_students ts
      WHERE slvp.student_id = ts.id AND slvp.school_id = ${schoolId}
      RETURNING slvp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('student_money_science_progress', `
    WITH deleted AS (
      DELETE FROM public.student_money_science_progress smsp USING target_students ts
      WHERE smsp.student_id = ts.id AND smsp.school_id = ${schoolId}
      RETURNING smsp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('student_science_projects', `
    WITH deleted AS (
      DELETE FROM public.student_science_projects ssp USING target_students ts
      WHERE ssp.student_id = ts.id AND ssp.school_id = ${schoolId}
      RETURNING ssp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('student_transport', `
    WITH deleted AS (
      DELETE FROM public.student_transport st USING target_students ts
      WHERE st.student_id = ts.id AND st.school_id = ${schoolId}
      RETURNING st.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('transport_import_rows', `
    WITH deleted AS (
      DELETE FROM public.transport_import_rows tir USING target_students ts
      WHERE tir.student_id = ts.id AND tir.school_id = ${schoolId}
      RETURNING tir.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('student_parents', `
    WITH deleted AS (
      DELETE FROM public.student_parents sp USING target_students ts
      WHERE sp.student_id = ts.id AND sp.school_id = ${schoolId}
      RETURNING sp.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // ── Messenger + portal-switcher rows (FK NO ACTION on students/users) ───────
  // Conversations cascade to messages / participants / typing / outbox.
  await del('message_conversations', `
    WITH deleted AS (
      DELETE FROM public.message_conversations mc
      WHERE mc.school_id = ${schoolId}
        AND (
          mc.student_id IN (SELECT id FROM target_students)
          OR mc.participant_low_user_id IN (SELECT id FROM target_users)
          OR mc.participant_high_user_id IN (SELECT id FROM target_users)
          OR mc.created_by IN (SELECT id FROM target_users)
        )
      RETURNING mc.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('leave_applications', `
    WITH deleted AS (
      DELETE FROM public.leave_applications la USING target_users tu
      WHERE la.applicant_id = tu.id OR la.reviewed_by = tu.id
      RETURNING la.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // context_switch_logs must go before user_access_contexts (NO ACTION FKs).
  await del('context_switch_logs', `
    WITH deleted AS (
      DELETE FROM public.context_switch_logs csl
      USING public.user_access_contexts uac
      WHERE (csl.from_context_id = uac.id OR csl.to_context_id = uac.id)
        AND (
          uac.student_id IN (SELECT id FROM target_students)
          OR uac.user_id IN (SELECT id FROM target_users)
          OR uac.parent_id IN (SELECT id FROM target_parents)
        )
      RETURNING csl.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('user_access_contexts', `
    WITH deleted AS (
      DELETE FROM public.user_access_contexts uac
      WHERE uac.school_id = ${schoolId}
        AND (
          uac.student_id IN (SELECT id FROM target_students)
          OR uac.user_id IN (SELECT id FROM target_users)
          OR uac.parent_id IN (SELECT id FROM target_parents)
        )
      RETURNING uac.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // ── Notifications & per-user rows (parents/students) ────────────────────────
  await del('notification_dispatch_recipients', `
    WITH deleted AS (
      DELETE FROM public.notification_dispatch_recipients ndr USING target_users tu
      WHERE ndr.user_id = tu.id RETURNING 1
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('notification_deliveries', `
    WITH deleted AS (
      DELETE FROM public.notification_deliveries nd
      USING public.notifications n, target_users tu
      WHERE nd.notification_id = n.id AND n.user_id = tu.id AND nd.school_id = ${schoolId}
      RETURNING 1
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('notifications', `
    WITH deleted AS (
      DELETE FROM public.notifications n USING target_users tu
      WHERE n.user_id = tu.id RETURNING 1
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('notification_events', `
    WITH deleted AS (
      DELETE FROM public.notification_events ne USING target_users tu
      WHERE ne.target_user_id = tu.id RETURNING 1
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('notification_preferences', `
    WITH deleted AS (
      DELETE FROM public.notification_preferences np USING target_users tu
      WHERE np.user_id = tu.id RETURNING 1
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('notification_logs', `
    WITH deleted AS (
      DELETE FROM public.notification_logs nl USING target_users tu
      WHERE nl.user_id = tu.id RETURNING nl.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('user_settings', `
    WITH deleted AS (
      DELETE FROM public.user_settings us USING target_users tu
      WHERE us.user_id = tu.id RETURNING us.user_id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('user_devices', `
    WITH deleted AS (
      DELETE FROM public.user_devices ud USING target_users tu
      WHERE ud.user_id = tu.id RETURNING ud.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('user_roles', `
    WITH deleted AS (
      DELETE FROM public.user_roles ur USING target_users tu
      WHERE ur.user_id = tu.id RETURNING ur.user_id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('audit_logs', `
    WITH deleted AS (
      DELETE FROM public.audit_logs al USING target_users tu
      WHERE al.user_id = tu.id RETURNING al.id
    ) SELECT count(*)::int AS count FROM deleted`);

  // Tables added after this wipe was written still point at students with
  // RESTRICT / NO ACTION. The ones that actually block deletes today are
  // transport_trip_roster, exam_hall_ticket_batch_students, and
  // automation_execution_logs. Clear every remaining FK from the catalog so
  // the next table does not fail the same way.
  const blockingRefs = await tx`
    SELECT src.relname AS table_name,
           att.attname AS column_name,
           att.attnotnull AS not_null
    FROM pg_constraint con
    JOIN pg_class src ON src.oid = con.conrelid
    JOIN pg_class dst ON dst.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = src.relnamespace
    JOIN pg_namespace dn ON dn.oid = dst.relnamespace
    JOIN LATERAL unnest(con.conkey) AS ck(attnum) ON true
    JOIN pg_attribute att ON att.attrelid = src.oid AND att.attnum = ck.attnum
    WHERE con.contype = 'f'
      AND dn.nspname = 'public'
      AND dst.relname = 'students'
      AND n.nspname = 'public'
      AND con.confdeltype IN ('a', 'r')
  `;

  const ident = (name) => {
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
      throw new Error(`Unexpected identifier on a student foreign key: ${name}`);
    }
    return `"${name}"`;
  };

  for (const ref of blockingRefs) {
    const table = ident(ref.table_name);
    const column = ident(ref.column_name);
    const label = `student_ref_${ref.table_name}`;
    if (ref.not_null) {
      await del(label, `
        WITH deleted AS (
          DELETE FROM public.${table} t
          USING target_students ts
          WHERE t.${column} = ts.id
          RETURNING 1
        ) SELECT count(*)::int AS count FROM deleted`);
    } else {
      const updated = await tx.unsafe(`
        UPDATE public.${table} t
        SET ${column} = NULL
        FROM target_students ts
        WHERE t.${column} = ts.id
        RETURNING 1
      `);
      stats[label] = updated.length;
    }
  }

  // ── Core identities (order matters for FKs) ─────────────────────────────────
  await del('students', `
    WITH deleted AS (
      DELETE FROM public.students s USING target_students ts
      WHERE s.id = ts.id AND s.school_id = ${schoolId}
      RETURNING s.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('parents', `
    WITH deleted AS (
      DELETE FROM public.parents p USING target_parents tp
      WHERE p.id = tp.id AND p.school_id = ${schoolId}
      RETURNING p.id
    ) SELECT count(*)::int AS count FROM deleted`);

  const deletedUsers = await tx`
    DELETE FROM public.users u USING target_users tu
    WHERE u.id = tu.id AND u.school_id = ${schoolId}
    RETURNING u.id
  `;
  stats.users = deletedUsers.length;

  await del('person_contacts', `
    WITH deleted AS (
      DELETE FROM public.person_contacts pc USING target_persons tp
      WHERE pc.person_id = tp.id AND pc.school_id = ${schoolId}
      RETURNING pc.id
    ) SELECT count(*)::int AS count FROM deleted`);

  await del('persons', `
    WITH deleted AS (
      DELETE FROM public.persons p USING target_persons tp
      WHERE p.id = tp.id AND p.school_id = ${schoolId}
      RETURNING p.id
    ) SELECT count(*)::int AS count FROM deleted`);

  return { stats, authUserIds: deletedUsers.map((row) => row.id) };
}

async function deleteAuthUsers(authUserIds) {
  const failures = [];
  for (const userId of authUserIds) {
    try {
      const { error } = await supabaseAdmin.auth.admin.deleteUser(userId);
      if (error) failures.push({ userId, error: error.message });
    } catch (error) {
      failures.push({ userId, error: error.message });
    }
  }
  return failures;
}

/**
 * Permanently delete a student and all associated data within one school.
 * @param {number} schoolId  Tenant id (from the caller's JWT).
 * @param {string} studentId Student UUID.
 * @param {{ confirmFeeDeletion?: boolean, preserveGuardianRecords?: boolean, authorize?: Function, onDatabasePurge?: Function }} [options]
 * @returns {Promise<{ deleted: boolean, stats: object, authFailures: object[] }>}
 */
export async function hardDeleteStudent(schoolId, studentId, options = {}) {
  // Middleware always sets req.schoolId as a string; coerce so the API path works.
  const sid = validateDeleteTarget(schoolId, studentId);

  const result = await sql.begin(async (tx) => {
    await options.authorize?.(tx);
    const deletion = await runDeleteTransaction(tx, sid, studentId, {
      confirmFeeDeletion: options.confirmFeeDeletion === true,
      preserveGuardianRecords: options.preserveGuardianRecords === true,
    });
    if ((deletion.stats.students ?? 0) > 0) await options.onDatabasePurge?.(tx, deletion.authUserIds);
    return deletion;
  });

  let authFailures = [];
  if (result.authUserIds.length > 0 && supabaseAdmin) {
    authFailures = await deleteAuthUsers(result.authUserIds);
  }

  return {
    deleted: (result.stats.students ?? 0) > 0,
    stats: result.stats,
    authFailures,
  };
}
