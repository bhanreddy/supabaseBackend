import { studentFeeBalanceExpression } from './feeLedgerRules.js';
import { randomUUID } from 'crypto';
import sql from '../db.js';
import { sendNotificationToUsers } from './notificationService.js';
import { getStudentTransportDue, resolveAcademicYearCode } from './transportFeeService.js';
import { emitSchoolEvent, AUTOMATION_EVENTS } from './automationEventService.js';
import { assertTenantScope } from '../utils/tenantQuery.js';
import { allocateFinePaymentsToReceipt, notifyFinePayment } from './fineService.js';

const VALID_METHODS = ['cash', 'card', 'upi', 'bank_transfer', 'cheque', 'online'];

/**
 * Post a term-fee payment inside an existing transaction.
 * Caller must hold a row lock on student_fees when invoked from approval flow.
 */
export async function postTermFeePayment(tx, {
  student_fee_id,
  amount,
  payment_method,
  transaction_ref,
  remarks,
  user,
  schoolId,
  receipt_group = null,
}) {
  const tenantSchoolId = assertTenantScope(schoolId);
  const parsedAmount = Number(amount);
  if (isNaN(parsedAmount) || parsedAmount <= 0) {
    const err = new Error('Amount must be a positive number');
    err.status = 400;
    throw err;
  }
  if (!transaction_ref) {
    const err = new Error('transaction_ref is required. Generate a UUID for cash payments.');
    err.status = 400;
    throw err;
  }
  if (!payment_method || !VALID_METHODS.includes(payment_method)) {
    const err = new Error(`payment_method must be one of: ${VALID_METHODS.join(', ')}`);
    err.status = 400;
    throw err;
  }

  const [existing] = await tx`
    SELECT id
    FROM fee_transactions
    WHERE school_id = ${tenantSchoolId}
      AND transaction_ref = ${transaction_ref}
  `;
  if (existing) {
    const err = new Error(`Transaction reference '${transaction_ref}' already exists`);
    err.status = 409;
    throw err;
  }

  const [fee] = await tx`
    SELECT id, amount_due, amount_paid, discount, student_id
    FROM student_fees
    WHERE id = ${student_fee_id}
      AND school_id = ${tenantSchoolId}
    FOR UPDATE
  `;

  if (!fee) {
    const err = new Error('Student fee not found');
    err.status = 404;
    throw err;
  }

  const remaining = fee.amount_due - fee.discount - fee.amount_paid;
  if (parsedAmount > remaining) {
    const err = new Error(`Amount exceeds remaining balance of ${remaining}`);
    err.status = 400;
    throw err;
  }

  const [transaction] = await tx`
    INSERT INTO fee_transactions (student_fee_id, amount, payment_method, transaction_ref, received_by, remarks, school_id, receipt_group)
    VALUES (
      ${student_fee_id},
      ${parsedAmount},
      ${payment_method},
      ${transaction_ref},
      ${user?.internal_id || null},
      ${remarks || null},
      ${tenantSchoolId},
      ${receipt_group || null}
    )
    RETURNING *
  `;

  const [updatedFee] = await tx`
    UPDATE student_fees
    SET updated_at = NOW()
    WHERE id = ${student_fee_id}
      AND school_id = ${tenantSchoolId}
    RETURNING *
  `;

  if (!updatedFee) {
    const err = new Error('Student fee not found');
    err.status = 404;
    throw err;
  }

  return { transaction, fee: updatedFee };
}

async function getStudentFeeDuesForReceipt(studentId, schoolId, academicYearCode = null) {
  const tuitionDues = await sql`
    SELECT
      sf.id as student_fee_id,
      ft.name as fee_type,
      COALESCE(ay.code, '—') as academic_year,
      sf.amount_due,
      sf.amount_paid,
      sf.discount,
      ${sql.unsafe(studentFeeBalanceExpression)} as balance_due,
      sf.status
    FROM student_fees sf
    JOIN fee_structures fs ON sf.fee_structure_id = fs.id
    JOIN fee_types ft ON fs.fee_type_id = ft.id
    LEFT JOIN academic_years ay ON fs.academic_year_id = ay.id
    WHERE sf.student_id = ${studentId}
      AND sf.school_id = ${schoolId}
      AND sf.deleted_at IS NULL
      AND fs.deleted_at IS NULL
    ORDER BY ft.name, ay.code NULLS LAST
  `;

  const yearCode = academicYearCode || await resolveAcademicYearCode(schoolId);
  const transportDue = yearCode
    ? await getStudentTransportDue(studentId, yearCode, schoolId)
    : null;

  if (!transportDue || transportDue.fee_not_set) {
    return tuitionDues;
  }

  return [
    ...tuitionDues,
    {
      student_fee_id: null,
      fee_type: 'Transport Fee',
      stop_name: transportDue.stop_name,
      academic_year: transportDue.academic_year,
      amount_due: transportDue.fee_amount,
      amount_paid: transportDue.paid_amount,
      discount: 0,
      balance_due: transportDue.balance_due,
      status: transportDue.balance_due <= 0
        ? 'paid'
        : transportDue.paid_amount > 0
          ? 'partial'
          : 'pending',
    },
  ];
}

/**
 * Enrich a posted transaction and fire fee-collected notifications (async).
 */
export async function enrichFeeTransaction(transaction, schoolId) {
  const [enrichedTransaction] = await sql`
    SELECT
      t.*,
      r.receipt_no,
      sf.student_id,
      p.display_name as student_name,
      s.admission_no,
      enroll.class_name, enroll.section_name,
      father_info.father_name, father_info.father_mobile,
      ft.name as fee_type, ft.name_te as fee_type_te,
      ay.code as academic_year,
      sf.amount_due,
      sf.amount_paid as total_paid,
      sf.discount,
      ${sql.unsafe(studentFeeBalanceExpression)} as balance_due
    FROM fee_transactions t
    LEFT JOIN receipt_items ri ON ri.fee_transaction_id = t.id AND ri.school_id = ${schoolId}
    LEFT JOIN receipts r ON r.id = ri.receipt_id AND r.school_id = ${schoolId}
    JOIN student_fees sf ON t.student_fee_id = sf.id
    JOIN students s ON sf.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    JOIN fee_structures fs ON sf.fee_structure_id = fs.id
    JOIN fee_types ft ON fs.fee_type_id = ft.id
    JOIN academic_years ay ON fs.academic_year_id = ay.id
    LEFT JOIN LATERAL (
      SELECT c.name as class_name, sec.name as section_name
      FROM student_enrollments se
      JOIN class_sections cs ON se.class_section_id = cs.id
      JOIN classes c ON cs.class_id = c.id
      JOIN sections sec ON cs.section_id = sec.id
      WHERE se.student_id = s.id AND se.status = 'active'
      ORDER BY se.created_at DESC
      LIMIT 1
    ) enroll ON true
    LEFT JOIN LATERAL (
      SELECT
        pp.display_name as father_name,
        (
          SELECT pc.contact_value
          FROM person_contacts pc
          WHERE pc.person_id = pp.id
            AND pc.school_id = ${schoolId}
            AND pc.contact_type = 'phone'
            AND pc.deleted_at IS NULL
          ORDER BY pc.is_primary DESC, pc.created_at
          LIMIT 1
        ) as father_mobile
      FROM student_parents sp
      JOIN parents par ON sp.parent_id = par.id AND par.deleted_at IS NULL
      JOIN persons pp ON par.person_id = pp.id
      LEFT JOIN relationship_types rt ON sp.relationship_id = rt.id
      WHERE sp.student_id = s.id
        AND sp.school_id = ${schoolId}
        AND sp.deleted_at IS NULL
      ORDER BY
        CASE WHEN rt.name = 'Father' THEN 0 WHEN COALESCE(sp.is_primary_contact, true) THEN 1 ELSE 2 END,
        sp.created_at
      LIMIT 1
    ) father_info ON true
    WHERE t.id = ${transaction.id}
      AND s.school_id = ${schoolId}
  `;

  if (!enrichedTransaction) {
    return transaction;
  }

  const fee_dues = await getStudentFeeDuesForReceipt(
    enrichedTransaction.student_id,
    schoolId,
    enrichedTransaction.academic_year,
  );

  (async () => {
    try {
      const recipients = await sql`
        SELECT u.id as user_id FROM users u
        JOIN students s ON u.person_id = s.person_id
        WHERE s.id = ${enrichedTransaction.student_id}
          AND s.school_id = ${schoolId}
          AND u.school_id = ${schoolId}
          AND u.account_status = 'active'
        UNION
        SELECT u.id as user_id FROM users u
        JOIN parents p ON u.person_id = p.person_id AND p.school_id = ${schoolId}
        JOIN student_parents sp ON p.id = sp.parent_id AND sp.school_id = ${schoolId}
        WHERE sp.student_id = ${enrichedTransaction.student_id}
          AND u.school_id = ${schoolId}
          AND u.account_status = 'active'
      `;

      if (recipients.length > 0) {
        await sendNotificationToUsers(
          recipients.map((r) => r.user_id),
          'FEE_COLLECTED',
          { message: 'Your fee payment has been successfully recorded.' }
        );
      }
    } catch {
      // notification failure must not block payment
    }
  })();

  return { ...enrichedTransaction, fee_dues };
}

/**
 * Full collect flow: validates, posts in a transaction, enriches response.
 */
export async function executeTermFeePayment(params) {
  const { transaction, fee } = await sql.begin(async (tx) => {
    await claimFeeCollectionReference(tx, params.schoolId, params.transaction_ref);
    const result = await postTermFeePayment(tx, params);

    if (params.partialApprovalRequestId) {
      const [consumed] = await tx`
        UPDATE approval_requests
        SET payload = jsonb_set(
          jsonb_set(payload, '{consumed_at}', to_jsonb(NOW()::text), true),
          '{consumed_transaction_id}', to_jsonb(${String(result.transaction.id)}::text), true
        )
        WHERE id = ${params.partialApprovalRequestId}
          AND school_id = ${params.schoolId}
          AND type = 'fee_underpayment'
          AND status = 'APPROVED'
          AND payload->>'student_fee_id' = ${params.student_fee_id}
          AND payload->>'consumed_at' IS NULL
          AND (payload->>'amount')::numeric >= ${Number(params.amount)}
        RETURNING id
      `;

      if (!consumed) {
        const err = new Error('Approved partial payment permission is no longer available');
        err.status = 409;
        throw err;
      }
    }

    return result;
  });
  const enriched = await enrichFeeTransaction(transaction, params.schoolId);
  emitSchoolEvent(AUTOMATION_EVENTS.FEE_PAYMENT_COMPLETED, {
    schoolId: params.schoolId,
    studentId: fee.student_id,
    studentFeeId: fee.id,
  });
  return { transaction: enriched, fee };
}

/**
 * Combined multi-fee-type collection: post one payment per selected fee type
 * inside a single DB transaction, all tagged with a shared receipt_group so the
 * auto_generate_receipt trigger rolls them into ONE receipt (one receipt_no,
 * one report entry group, multiple line items).
 *
 * `items` is [{ student_fee_id, amount }]. Every item is validated and posted;
 * if any item fails the whole batch rolls back (no partial receipts).
 *
 * Returns a single receipt-shaped object plus the per-fee line items, suitable
 * for printing one combined receipt.
 */
async function claimFeeCollectionReference(tx, schoolId, reference) {
  if (!reference) {
    throw Object.assign(new Error('transaction_ref is required. Generate a UUID for cash payments.'), { status: 400 });
  }
  const [claim] = await tx`
    INSERT INTO public.fee_collection_references (school_id, transaction_ref)
    VALUES (${assertTenantScope(schoolId)}, ${reference})
    ON CONFLICT (school_id, transaction_ref) DO NOTHING
    RETURNING transaction_ref
  `;
  if (!claim) {
    throw Object.assign(new Error(`Transaction reference '${reference}' already exists`), { status: 409 });
  }
}

export async function executeCombinedTermFeePayment({
  items,
  fineItems = [],
  req = null,
  payment_method,
  transaction_ref,
  remarks,
  user,
  schoolId,
}) {
  if (!Array.isArray(items) || items.length + fineItems.length === 0) {
    const err = new Error('At least one fee item is required');
    err.status = 400;
    throw err;
  }
  if (!transaction_ref) {
    const err = new Error('transaction_ref is required. Generate a UUID for the combined payment.');
    err.status = 400;
    throw err;
  }
  if (!payment_method || !VALID_METHODS.includes(payment_method)) {
    const err = new Error(`payment_method must be one of: ${VALID_METHODS.join(', ')}`);
    err.status = 400;
    throw err;
  }

  const receiptGroup = randomUUID();

  const { postedTransactions, receipt, finePayments } = await sql.begin(async (tx) => {
    await claimFeeCollectionReference(tx, schoolId, transaction_ref);
    if (items.length > 0) {
      await tx`
        SELECT id FROM student_fees
        WHERE school_id = ${schoolId} AND id = ANY(${items.map(item => item.student_fee_id)}::uuid[])
        ORDER BY id FOR UPDATE
      `;
    }
    if (fineItems.length > 0) {
      // Lock all fine rows before a tuition insert can acquire the receipt counter.
      await tx`
        SELECT id FROM public.fines
        WHERE school_id = ${schoolId} AND id = ANY(${fineItems.map(item => item.fine_id)}::uuid[])
        ORDER BY id FOR UPDATE
      `;
    }
    const results = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const { transaction } = await postTermFeePayment(tx, {
        student_fee_id: item.student_fee_id,
        amount: item.amount,
        payment_method,
        // Unique per line so the idempotency index is satisfied while the whole
        // batch remains traceable to one combined payment reference.
        transaction_ref: `${transaction_ref}-${i + 1}`,
        remarks,
        user,
        schoolId,
        receipt_group: receiptGroup,
      });
      results.push(transaction);
    }
    const [tuitionReceipt] = results.length ? await tx`
      SELECT id, receipt_no, student_id, total_amount, issued_at FROM receipts
      WHERE school_id = ${schoolId} AND receipt_group = ${receiptGroup}
    ` : [];
    if (results.length && !tuitionReceipt) throw new Error('Combined fee receipt was not created');
    const finePayments = await allocateFinePaymentsToReceipt({
      schoolId, fineItems, payment_method, transaction_ref, remarks, user, req, receipt: tuitionReceipt, tx,
    });
    return {
      postedTransactions: results,
      receipt: finePayments.at(-1)?.receipt || tuitionReceipt,
      finePayments,
    };
  });
  for (const payment of finePayments) notifyFinePayment(schoolId, payment);
  if (postedTransactions.length === 0) return { receipt, transaction: null, transactions: [], finePayments };

  // Per-fee line items for the combined receipt (fee type + amount paid).
  const txnIds = postedTransactions.map((t) => t.id);
  const lineItems = await sql`
    SELECT t.id, t.amount, ft.name AS fee_type, ft.name_te AS fee_type_te, ay.code AS academic_year
    FROM fee_transactions t
    JOIN student_fees sf ON t.student_fee_id = sf.id AND sf.school_id = ${schoolId}
    JOIN fee_structures fs ON sf.fee_structure_id = fs.id
    JOIN fee_types ft ON fs.fee_type_id = ft.id
    LEFT JOIN academic_years ay ON fs.academic_year_id = ay.id
    WHERE t.id = ANY(${txnIds})
      AND t.school_id = ${schoolId}
  `;

  // Enrich the first posted transaction to reuse the student header + fresh
  // fee_dues (post-payment balances) for receipt printing.
  const header = await enrichFeeTransaction(postedTransactions[0], schoolId);

  const combined = {
    ...header,
    receipt_no: receipt?.receipt_no ?? header.receipt_no,
    amount: Number(receipt?.total_amount ?? lineItems.reduce((s, l) => s + Number(l.amount), 0)),
    payment_method,
    remarks: remarks || null,
    receipt_group: receiptGroup,
    line_items: [
      ...lineItems.map(line => ({
        fee_type: line.fee_type, fee_type_te: line.fee_type_te,
        academic_year: line.academic_year, amount: Number(line.amount),
      })),
      ...finePayments.map(({ fine, payment }) => ({
        fee_type: 'Fine ' + fine.fine_no, fee_type_te: null,
        academic_year: null, amount: Number(payment.amount),
      })),
    ],
    paid_fee_ids: postedTransactions.map((t) => t.student_fee_id),
  };

  emitSchoolEvent(AUTOMATION_EVENTS.FEE_PAYMENT_COMPLETED, {
    schoolId,
    studentId: receipt.student_id,
  });

  return { receipt, transaction: combined, transactions: postedTransactions, finePayments };
}

export function canBypassUnderpaymentApproval(user) {
  if (!user) return false;
  if (user.roles?.includes('admin')) return true;
  return user.permissions?.includes('fee.underpayment.approve');
}

/**
 * Read fee row and compute remaining balance (no lock).
 */
export async function getStudentFeeBalance(student_fee_id, schoolId) {
  const [fee] = await sql`
    SELECT
      sf.id,
      sf.amount_due,
      sf.amount_paid,
      sf.discount,
      sf.student_id,
      s.admission_no,
      p.display_name as student_name,
      ft.name as fee_type,
      enroll.class_name,
      enroll.section_name
    FROM student_fees sf
    JOIN students s ON sf.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    JOIN fee_structures fs ON sf.fee_structure_id = fs.id
    JOIN fee_types ft ON fs.fee_type_id = ft.id
    LEFT JOIN LATERAL (
      SELECT c.name as class_name, sec.name as section_name
      FROM student_enrollments se
      JOIN class_sections cs ON se.class_section_id = cs.id
      JOIN classes c ON cs.class_id = c.id
      JOIN sections sec ON cs.section_id = sec.id
      WHERE se.student_id = s.id AND se.status = 'active'
      ORDER BY se.created_at DESC
      LIMIT 1
    ) enroll ON true
    WHERE sf.id = ${student_fee_id}
      AND sf.school_id = ${schoolId}
      AND sf.deleted_at IS NULL
      AND s.deleted_at IS NULL
  `;
  if (!fee) return null;
  const remaining = fee.amount_due - fee.discount - fee.amount_paid;
  return { ...fee, remaining };
}

let partialFeePaymentColumnReady = false;

async function ensurePartialFeePaymentColumn() {
  if (partialFeePaymentColumnReady) return;
  await sql`
    ALTER TABLE schools
    ADD COLUMN IF NOT EXISTS partial_fee_payment_enabled BOOLEAN NOT NULL DEFAULT true
  `;
  partialFeePaymentColumnReady = true;
}

/** Whether this school allows collecting less than the full remaining fee balance. */
export async function isPartialFeePaymentEnabled(schoolId) {
  await ensurePartialFeePaymentColumn();
  const [row] = await sql`
    SELECT partial_fee_payment_enabled
    FROM schools
    WHERE id = ${schoolId}
  `;
  return row?.partial_fee_payment_enabled === true;
}

let partialFeeDirectCollectColumnReady = false;

async function ensurePartialFeeDirectCollectColumn() {
  if (partialFeeDirectCollectColumnReady) return;
  await sql`
    ALTER TABLE schools
    ADD COLUMN IF NOT EXISTS partial_fee_direct_collect_enabled BOOLEAN NOT NULL DEFAULT false
  `;
  partialFeeDirectCollectColumnReady = true;
}

/**
 * Whether this school lets the accounts department post partial fee payments
 * directly, without an admin approval step. Only meaningful when partial fee
 * payments are enabled.
 */
export async function isPartialFeeDirectCollectEnabled(schoolId) {
  await ensurePartialFeeDirectCollectColumn();
  const [row] = await sql`
    SELECT partial_fee_direct_collect_enabled
    FROM schools
    WHERE id = ${schoolId}
  `;
  return row?.partial_fee_direct_collect_enabled === true;
}
