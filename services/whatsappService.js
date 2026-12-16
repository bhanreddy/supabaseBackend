import sql from '../db.js';
import logger from '../utils/logger.js';
import {
  postSandboxWhatsAppDebit, reverseSandboxWhatsAppDebit, sandboxWhatsAppMessageWallet, sandboxWhatsAppWallet,
} from './nexCoins/whatsappSandbox.js';
import { getActiveWhatsAppConsent } from './privacyConsentService.js';
import { formatInTimeZone } from 'date-fns-tz';
import { shouldSendAttendanceNotification } from './attendanceNotificationService.js';
import { filterEnabledNotificationRecipients } from './schoolNotificationSettingsService.js';
import {
  PILOT_EVENTS, WhatsAppInputError, creditUnits, fromUnits, isPilotPhone, pilotMode, providerReady,
  schoolProvisioning, sendWhatsAppTemplate,
} from './whatsappProvider.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emptySettings = { enabled: false, monthly_budget: 0, low_balance_threshold: 0 };
const schoolDay = () => formatInTimeZone(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
let worker;
let workerBusy = false;

export async function schoolWhatsAppEnabled(schoolId, db = sql) {
  if (!providerReady(schoolProvisioning(schoolId))) return false;
  const [settings] = await db`
    SELECT settings.enabled FROM whatsapp_school_settings settings
    JOIN schools school ON school.id = settings.school_id AND school.is_active
    WHERE settings.school_id = ${schoolId}
  `;
  return settings?.enabled === true;
}

async function balances(schoolId, db) {
  const [result] = await db`
    SELECT
      (SELECT COALESCE(SUM(credits), 0) FROM whatsapp_credit_topups WHERE school_id = ${schoolId}) AS topups,
      COALESCE(SUM(charged_credits), 0) AS charges,
      COALESCE(SUM(reserved_credits), 0) AS reservations,
      COALESCE(SUM(charged_credits) FILTER (WHERE date_trunc('month', reserved_at AT TIME ZONE 'Asia/Kolkata')
        = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')), 0) AS month_charges,
      COALESCE(SUM(reserved_credits) FILTER (WHERE date_trunc('month', reserved_at AT TIME ZONE 'Asia/Kolkata')
        = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')), 0) AS month_reservations
    FROM whatsapp_messages WHERE school_id = ${schoolId}
  `;
  return {
    balance: Number(result.topups) - Number(result.charges), reserved: Number(result.reservations),
    monthCharges: Number(result.month_charges), monthReserved: Number(result.month_reservations),
  };
}

function publicTariff(rate) {
  return rate ? {
    version: rate.version, effectiveAt: rate.effectiveAt, terms: rate.terms,
    metaFeeCredits: fromUnits(rate.meta), providerFeeCredits: fromUnits(rate.provider),
    schoolimsFeeCredits: fromUnits(rate.schoolims), taxCredits: fromUnits(rate.tax), totalCredits: fromUnits(rate.total),
  } : null;
}

async function ledgerRows(schoolId, db, limit, before) {
  const rows = await db`
    SELECT ledger.*, created_at::text AS cursor_time FROM (
      SELECT id::text, 'top_up'::text AS kind, NULL::text AS event_type, 'confirmed'::text AS status,
        credits, payment_reference AS reference, created_at, NULL::text AS template_name,
        NULL::text AS tariff_version, NULL::bigint AS reserved_credits, NULL::jsonb AS provider_billing,
        NULL::jsonb AS rate_snapshot
      FROM whatsapp_credit_topups WHERE school_id = ${schoolId}
      UNION ALL
      SELECT id::text, 'message', event_type, status, charged_credits, provider_message_id, created_at,
        template_name, tariff_version, reserved_credits, provider_billing, rate_snapshot
      FROM whatsapp_messages WHERE school_id = ${schoolId}
    ) ledger
    WHERE (${before?.id ?? null}::text IS NULL OR (created_at, id) < (${before?.createdAt ?? null}::timestamptz, ${before?.id ?? null}::text))
    ORDER BY created_at DESC, id DESC LIMIT ${limit}
  `;
  return rows.map((row) => ({
    id: row.id, kind: row.kind, eventType: row.event_type, status: row.status,
    credits: fromUnits(row.credits), reference: row.reference, createdAt: row.cursor_time,
    templateName: row.template_name, tariffVersion: row.tariff_version,
    reservedCredits: fromUnits(row.reserved_credits), providerBilling: row.provider_billing,
    tariff: publicTariff(row.rate_snapshot),
  }));
}

export async function getWhatsAppLedgerPage(schoolId, before, db = sql) {
  return ledgerRows(schoolId, db, 250, before);
}

export async function getWhatsAppOverview(schoolId, db = sql) {
  const provisioning = schoolProvisioning(schoolId);
  const [[settings = emptySettings], money, ledger] = await Promise.all([
    db`SELECT * FROM whatsapp_school_settings WHERE school_id = ${schoolId}`,
    balances(schoolId, db), ledgerRows(schoolId, db, 30),
  ]);
  const available = money.balance - money.reserved;
  return {
    settings: {
      enabled: settings.enabled, monthlyBudgetCredits: fromUnits(settings.monthly_budget),
      lowBalanceCredits: fromUnits(settings.low_balance_threshold), phoneNumber: provisioning?.phoneNumber ?? null,
      attendanceTemplate: provisioning?.templates.ATTENDANCE_ABSENT.name ?? null,
      diaryTemplate: provisioning?.templates.DIARY_UPDATED.name ?? null,
      schoolOwnsNumber: Boolean(provisioning?.ownership.schoolNumber),
      recoveryVerified: Boolean(provisioning?.ownership.recovery),
      portabilityVerified: Boolean(provisioning?.ownership.portability),
    },
    billing: {
      balanceCredits: fromUnits(money.balance), reservedCredits: fromUnits(money.reserved),
      availableCredits: fromUnits(available), spentThisMonthCredits: fromUnits(money.monthCharges),
      lowBalance: available <= Number(settings.low_balance_threshold),
    },
    ledger, tariff: publicTariff(provisioning?.rate), ready: providerReady(provisioning),
  };
}

export async function saveWhatsAppSettings(schoolId, userId, input, db = sql) {
  if (typeof input?.enabled !== 'boolean') throw new WhatsAppInputError('Choose whether WhatsApp is enabled');
  const monthlyBudget = creditUnits(input.monthlyBudgetCredits);
  const lowBalance = creditUnits(input.lowBalanceCredits);
  if (input.enabled && (!providerReady(schoolProvisioning(schoolId)) || monthlyBudget === 0)) {
    throw new WhatsAppInputError('Partner onboarding, an effective tariff, and a positive monthly budget are required');
  }
  await db`
    INSERT INTO whatsapp_school_settings (school_id, enabled, monthly_budget, low_balance_threshold, updated_by)
    VALUES (${schoolId}, ${input.enabled}, ${monthlyBudget}, ${lowBalance}, ${userId})
    ON CONFLICT (school_id) DO UPDATE SET enabled = EXCLUDED.enabled, monthly_budget = EXCLUDED.monthly_budget,
      low_balance_threshold = EXCLUDED.low_balance_threshold, updated_by = EXCLUDED.updated_by, updated_at = now()
  `;
  return getWhatsAppOverview(schoolId, db);
}

export async function estimateWhatsAppDelivery(schoolId, { eventType, count } = {}, db = sql) {
  if (!PILOT_EVENTS.includes(eventType) || !Number.isInteger(count) || count < 1 || count > 10_000) {
    throw new WhatsAppInputError('Choose a pilot event and enter between 1 and 10,000 recipients');
  }
  const provisioning = schoolProvisioning(schoolId);
  if (!providerReady(provisioning)) throw new WhatsAppInputError('The WhatsApp pilot tariff is unavailable');
  const [[settings = emptySettings], money] = await Promise.all([
    db`SELECT * FROM whatsapp_school_settings WHERE school_id = ${schoolId}`,
    balances(schoolId, db),
  ]);
  const amount = count * provisioning.rate.total;
  const available = money.balance - money.reserved;
  return {
    eventType, count, amountCredits: fromUnits(amount), availableCredits: fromUnits(available),
    withinBudget: amount <= available
      && amount + money.monthCharges + money.monthReserved <= Number(settings.monthly_budget),
  };
}

export async function recordWhatsAppTopUp(schoolId, amount, paymentReference, operatorReference, db = sql) {
  const credits = creditUnits(amount, { positive: true });
  if (!Number.isInteger(schoolId) || schoolId < 1
      || typeof paymentReference !== 'string' || !/^[A-Za-z0-9._:/-]{5,150}$/.test(paymentReference)
      || typeof operatorReference !== 'string' || !/^[A-Za-z0-9._@:/-]{3,150}$/.test(operatorReference)) {
    throw new Error('School, verified payment reference, and operator reference are required');
  }
  return db.begin(async (tx) => {
    await tx`SELECT id FROM schools WHERE id = ${schoolId} FOR UPDATE`;
    const [added] = await tx`
      INSERT INTO whatsapp_credit_topups (school_id, payment_reference, credits, operator_reference)
      VALUES (${schoolId}, ${paymentReference}, ${credits}, ${operatorReference})
      ON CONFLICT (payment_reference) DO NOTHING RETURNING id
    `;
    if (added) return { id: added.id, alreadyRecorded: false };
    const [existing] = await tx`
      SELECT id, credits, school_id FROM whatsapp_credit_topups WHERE payment_reference = ${paymentReference}
    `;
    if (existing?.school_id !== schoolId || Number(existing.credits) !== credits) {
      throw new Error('Payment reference conflicts with an existing credit record');
    }
    return { id: existing.id, alreadyRecorded: true };
  });
}

export async function queueWhatsAppMessages({ schoolId, eventType, eventKey, candidates }, db = sql) {
  if (!PILOT_EVENTS.includes(eventType) || !candidates.length) return;
  try {
    if (!await schoolWhatsAppEnabled(schoolId, db)) return;
    const allowed = await filterEnabledNotificationRecipients(candidates.map(({ user_id }) => user_id), eventType, db);
    const allowedUsers = new Set(allowed.enabledUserIds.map(String));
    const studentsByGuardian = new Map();
    for (const { user_id: userId, student_id: studentId } of candidates) {
      if (!allowedUsers.has(String(userId))) continue;
      if (!studentsByGuardian.has(userId)) studentsByGuardian.set(userId, new Set());
      studentsByGuardian.get(userId).add(studentId);
    }
    const guardians = [...studentsByGuardian.entries()];
    for (let offset = 0; offset < guardians.length; offset += 10) {
      await Promise.all(guardians.slice(offset, offset + 10).map(async ([userId, studentIds]) => {
        for (const studentId of studentIds) {
          const consent = await getActiveWhatsAppConsent({ schoolId, userId, studentId }, db);
          if (!consent || !isPilotPhone(consent.phone)) continue;
          await db`
            INSERT INTO whatsapp_messages (school_id, event_type, event_key, user_id, student_id, consent_id, language, expires_at)
            VALUES (${schoolId}, ${eventType}, ${eventKey}, ${userId}, ${studentId}, ${String(consent.id)},
              ${consent.language === 'te' ? 'te' : 'en'}, now() + interval '90 minutes')
            ON CONFLICT (school_id, event_key, user_id) DO NOTHING
          `;
          break;
        }
      }));
    }
  } catch (error) {
    // Preserve existing in-app and push delivery if the optional queue fails.
    logger.warn({ schoolId, eventType, code: error?.code }, 'WhatsApp could not queue a school notification');
  }
}

export async function queueDiaryWhatsApp({ schoolId, candidates }, db = sql) {
  return queueWhatsAppMessages({
    schoolId, candidates, eventType: 'DIARY_UPDATED', eventKey: `diary:${schoolDay()}`,
  }, db);
}

export async function queueLateDiaryWhatsApp(schoolId, classSectionIds, db = sql) {
  if (!classSectionIds.length || !await schoolWhatsAppEnabled(schoolId, db)) return;
  const candidates = await db`
    SELECT DISTINCT u.id AS user_id, se.student_id
    FROM student_enrollments se
    JOIN student_parents sp ON sp.school_id = se.school_id AND sp.student_id = se.student_id
    JOIN parents p ON p.school_id = se.school_id AND p.id = sp.parent_id
    JOIN users u ON u.school_id = se.school_id AND u.person_id = p.person_id
    WHERE se.school_id = ${schoolId} AND se.class_section_id = ANY(${classSectionIds}::uuid[])
      AND se.status = 'active' AND se.deleted_at IS NULL AND sp.deleted_at IS NULL AND p.deleted_at IS NULL
      AND se.start_date <= CURRENT_DATE AND (se.end_date IS NULL OR se.end_date >= CURRENT_DATE)
      AND u.account_status = 'active' AND u.deleted_at IS NULL
    ORDER BY u.id, se.student_id
  `;
  return queueDiaryWhatsApp({ schoolId, candidates }, db);
}

async function finalizeWithoutDelivery(db, id, status, detail) {
  await db`
    UPDATE whatsapp_messages SET status = ${status}, detail = ${detail}, reserved_credits = 0, updated_at = now()
    WHERE id = ${id} AND status IN ('queued', 'dispatching')
  `;
}

async function finalizeDispatchWithoutDelivery(db, message, status, detail) {
  const cluster = sandboxWhatsAppMessageWallet(message, pilotMode());
  if (!cluster) return finalizeWithoutDelivery(db, message.id, status, detail);
  return db.begin(async (tx) => {
    const [changed] = await tx`
      UPDATE whatsapp_messages SET status = ${status}, detail = ${detail}, reserved_credits = 0, updated_at = now()
      WHERE id = ${message.id} AND status = 'dispatching' RETURNING id
    `;
    if (changed) await reverseSandboxWhatsAppDebit(tx, cluster, message);
  });
}

async function findDispatchConsent(message, db) {
  const consent = await getActiveWhatsAppConsent({
    schoolId: message.school_id, userId: message.user_id, studentId: message.student_id,
  }, db);
  return consent && String(consent.id) === message.consent_id && isPilotPhone(consent.phone) ? consent : null;
}

async function attendanceStillCurrent(message, db) {
  if (message.event_type !== 'ATTENDANCE_ABSENT') return true;
  const [, date, session] = message.event_key.split(':');
  const schoolId = message.school_id;
  if (!await shouldSendAttendanceNotification({ schoolId, attendanceDate: date, db })) return false;
  const [current] = await db`
    SELECT 1 FROM daily_attendance attendance
    JOIN student_enrollments enrollment ON enrollment.id = attendance.student_enrollment_id
      AND enrollment.school_id = attendance.school_id
    WHERE attendance.school_id = ${schoolId} AND enrollment.student_id = ${message.student_id}
      AND attendance.attendance_date = ${date}::date AND attendance.deleted_at IS NULL
      AND enrollment.deleted_at IS NULL AND enrollment.status = 'active'
      AND CASE WHEN ${session} = 'afternoon' THEN attendance.afternoon_status ELSE attendance.morning_status END = 'absent'
  `;
  return Boolean(current);
}

async function categoryPaused(eventType, db) {
  const [row] = await db`SELECT value FROM notification_config WHERE key = 'kill_switch' LIMIT 1`;
  return Boolean(row?.value?.global || row?.value?.types?.[eventType]);
}

async function reserveMessage(db) {
  return db.begin(async (tx) => {
    const [message] = await tx`
      SELECT * FROM whatsapp_messages WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
    `;
    if (!message) return null;
    if (new Date(message.expires_at).getTime() <= Date.now() || !await attendanceStillCurrent(message, tx)) {
      await finalizeWithoutDelivery(tx, message.id, 'expired', 'dispatch_window_closed');
      return { skipped: true };
    }
    const schoolId = message.school_id;
    const provisioning = schoolProvisioning(schoolId);
    const [settings] = await tx`
      SELECT * FROM whatsapp_school_settings WHERE school_id = ${schoolId} FOR UPDATE
    `;
    const allowed = await filterEnabledNotificationRecipients([message.user_id], message.event_type, tx);
    if (!settings?.enabled || !providerReady(provisioning) || !allowed.enabledUserIds.length
        || await categoryPaused(message.event_type, tx) || !await findDispatchConsent(message, tx)) {
      await finalizeWithoutDelivery(tx, message.id, 'cancelled', 'permission_or_channel_unavailable');
      return { skipped: true };
    }
    const amount = provisioning.rate.total;
    const money = await balances(schoolId, tx);
    const sandboxCluster = sandboxWhatsAppWallet(schoolId, pilotMode());
    if ((!sandboxCluster && amount > money.balance - money.reserved)
        || amount + money.monthCharges + money.monthReserved > Number(settings.monthly_budget)) {
      await finalizeWithoutDelivery(tx, message.id, 'skipped_budget', 'available_credits_or_budget_exceeded');
      return { skipped: true };
    }
    if (sandboxCluster && amount > 0) {
      try {
        await tx.savepoint((savepoint) => postSandboxWhatsAppDebit(savepoint, sandboxCluster, message, amount));
      } catch (error) {
        if (error.code !== 'INSUFFICIENT_CREDITS') throw error;
        await finalizeWithoutDelivery(tx, message.id, 'skipped_budget', 'available_credits_or_budget_exceeded');
        return { skipped: true };
      }
    }
    const rateSnapshot = sandboxCluster ? { ...provisioning.rate, nexCoinsSandboxCluster: sandboxCluster } : provisioning.rate;
    const [dispatching] = await tx`
      UPDATE whatsapp_messages SET status = 'dispatching', phone_number_id = ${provisioning.phoneNumberId},
        account_id = ${provisioning.accountId}, template_name = ${provisioning.templates[message.event_type].name},
        tariff_version = ${provisioning.rate.version}, rate_snapshot = ${tx.json(rateSnapshot)},
        reserved_credits = ${amount}, reserved_at = now(), updated_at = now()
      WHERE id = ${message.id} RETURNING *
    `;
    return { message: dispatching, provisioning };
  });
}

export function deliveryTransition(message, incoming) {
  const state = message.status;
  if (!['dispatching', 'submitted', 'needs_review', 'delivered', 'read', 'failed'].includes(state)) return null;
  if (incoming.status === 'sent') return state === 'dispatching' ? { status: 'submitted' } : null;
  if (incoming.status === 'failed') {
    return ['dispatching', 'submitted', 'needs_review'].includes(state) && !message.provider_billing?.observedDelivery
      ? { status: 'failed', release: true, detail: 'provider_delivery_failed' } : null;
  }
  if (state === 'read' || (state === 'delivered' && incoming.status === 'delivered')) return null;
  if (state === 'delivered') return { status: 'read' };
  const observedDelivery = incoming.status === 'read' || message.provider_billing?.observedDelivery === 'read'
    ? 'read' : 'delivered';
  const pricing = { ...incoming.pricing, observedDelivery };
  if (state === 'failed' || message.detail === 'delivery_after_failure') {
    return { status: 'needs_review', detail: 'delivery_after_failure', pricing };
  }
  const billable = pricing.category === 'utility' && pricing.type === 'regular' && pricing.billable !== false;
  const free = (pricing.category === 'utility' || pricing.category === 'referral_conversion')
    && pricing.type === 'free_entry_point' && pricing.billable !== true;
  if (!billable && !free) return { status: 'needs_review', detail: 'delivery_pricing_unconfirmed', pricing };
  return { status: observedDelivery, release: true, charge: billable ? Number(message.reserved_credits) : 0, pricing };
}

export async function applyWhatsAppStatus(incoming, db = sql) {
  const callbackId = UUID.test(incoming.callbackData || '') ? incoming.callbackData : null;
  return db.begin(async (tx) => {
    const [message] = await tx`
      SELECT * FROM whatsapp_messages WHERE phone_number_id = ${incoming.phoneNumberId}
        AND account_id = ${incoming.accountId}
        AND (provider_message_id = ${incoming.providerMessageId}
          OR (provider_message_id IS NULL AND id = ${callbackId}::uuid))
      FOR UPDATE
    `;
    if (!message) return false;
    const next = deliveryTransition(message, incoming);
    if (!next) return true;
    const sandboxCluster = sandboxWhatsAppMessageWallet(message, pilotMode());
    if (sandboxCluster && next.release && !next.charge) await reverseSandboxWhatsAppDebit(tx, sandboxCluster, message);
    await tx`
      UPDATE whatsapp_messages SET status = ${next.status}, detail = ${next.detail ?? null},
        provider_message_id = ${incoming.providerMessageId}, updated_at = now(),
        provider_billing = COALESCE(${next.pricing ? tx.json(next.pricing) : null}, provider_billing),
        reserved_credits = CASE WHEN ${next.release === true} THEN 0 ELSE reserved_credits END,
        charged_credits = COALESCE(${next.charge ?? null}::bigint, charged_credits)
      WHERE id = ${message.id}
    `;
    return true;
  });
}

export async function processWhatsAppOutboxOnce(db = sql, send = sendWhatsAppTemplate) {
  if (!pilotMode()) return false;
  const job = await reserveMessage(db);
  if (!job || job.skipped) return Boolean(job);
  const { message, provisioning } = job;
  const consent = await findDispatchConsent(message, db);
  if (!consent || !await schoolWhatsAppEnabled(message.school_id, db) || await categoryPaused(message.event_type, db)) {
    await finalizeDispatchWithoutDelivery(db, message, 'cancelled', 'withdrawn_or_disabled');
    return true;
  }
  const result = await send(message, provisioning, consent.phone);
  if (result.outcome === 'rejected') {
    await finalizeDispatchWithoutDelivery(db, message, 'failed', 'provider_rejected');
  } else {
    await db`
      UPDATE whatsapp_messages SET status = ${result.messageId ? 'submitted' : 'needs_review'},
        provider_message_id = ${result.messageId ?? null}, detail = ${result.messageId ? null : 'submission_uncertain'},
        updated_at = now() WHERE id = ${message.id} AND status = 'dispatching'
    `;
    if (pilotMode() === 'simulate' && result.messageId) {
      await applyWhatsAppStatus({
        phoneNumberId: provisioning.phoneNumberId, accountId: provisioning.accountId,
        providerMessageId: result.messageId, status: 'delivered', pricing: { billable: true, category: 'utility', type: 'regular' },
      }, db);
    }
  }
  return true;
}

async function drain() {
  if (workerBusy) return;
  workerBusy = true;
  try {
    await sql`
      UPDATE whatsapp_messages SET status = 'needs_review', detail = 'provider_status_pending', updated_at = now()
      WHERE (status = 'dispatching' AND updated_at < now() - interval '5 minutes')
        OR (status = 'submitted' AND updated_at < now() - interval '24 hours')
    `;
    for (let i = 0; i < 30; i++) {
      if (!await processWhatsAppOutboxOnce()) break;
    }
  } catch (error) {
    logger.error({ code: error?.code }, 'WhatsApp outbox processing failed');
  } finally {
    workerBusy = false;
  }
}

export function startWhatsAppWorker() {
  if (!pilotMode() || worker) return;
  worker = setInterval(drain, 4_000);
  worker.unref();
}

export function stopWhatsAppWorker() {
  clearInterval(worker);
  worker = undefined;
}

/** Resolve ambiguous delivery against the Solution Partner's written evidence. */
export async function reconcileWhatsAppMessage(schoolId, messageId, outcome, evidenceReference, db = sql) {
  if (!Number.isInteger(schoolId) || schoolId < 1 || !UUID.test(messageId)
      || !['billable', 'free', 'undelivered'].includes(outcome)
      || typeof evidenceReference !== 'string' || !/^[A-Za-z0-9._:/-]{5,150}$/.test(evidenceReference)) {
    throw new WhatsAppInputError('School, message ID, outcome, and verified billing evidence are required');
  }
  return db.begin(async (tx) => {
    const [message] = await tx`
      SELECT * FROM whatsapp_messages WHERE school_id = ${schoolId} AND id = ${messageId} FOR UPDATE
    `;
    if (!message || message.status !== 'needs_review') throw new WhatsAppInputError('This message does not need reconciliation');
    const [settings] = await tx`SELECT monthly_budget FROM whatsapp_school_settings WHERE school_id = ${schoolId} FOR UPDATE`;
    const money = await balances(schoolId, tx);
    const amount = outcome === 'billable' ? Number(message.rate_snapshot?.total) : 0;
    if (!Number.isSafeInteger(amount) || amount < 0 || (amount > Number(message.reserved_credits)
        && (amount > money.balance - money.reserved + Number(message.reserved_credits)
          || amount + money.monthCharges + money.monthReserved > Number(settings?.monthly_budget || 0)))) {
      throw new WhatsAppInputError('The reconciled charge exceeds the available credits or budget');
    }
    if (outcome === 'undelivered' && message.provider_billing?.observedDelivery) {
      throw new WhatsAppInputError('A delivery event is already on record. Reconcile the charge as billable or free.');
    }
    const pricing = { ...message.provider_billing, outcome, evidenceReference };
    const sandboxCluster = sandboxWhatsAppMessageWallet(message, pilotMode());
    if (sandboxCluster && outcome !== 'billable') await reverseSandboxWhatsAppDebit(tx, sandboxCluster, message);
    await tx`
      UPDATE whatsapp_messages SET status = ${outcome === 'undelivered' ? 'failed' : (pricing.observedDelivery || 'delivered')},
        charged_credits = ${amount}, reserved_credits = 0, detail = 'operator_reconciled',
        provider_billing = ${tx.json(pricing)}, updated_at = now()
      WHERE id = ${messageId} AND school_id = ${schoolId}
    `;
    return { id: messageId, chargedCredits: fromUnits(amount) };
  });
}

export function getWhatsAppPortability(schoolId) {
  const provisioning = schoolProvisioning(schoolId);
  if (!provisioning) return null;
  return {
    phoneNumber: provisioning.phoneNumber, phoneNumberId: provisioning.phoneNumberId,
    accountId: provisioning.accountId, templates: provisioning.templates,
    ownershipEvidence: provisioning.ownership,
  };
}
