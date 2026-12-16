import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { mock } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { formatInTimeZone } from 'date-fns-tz';
import {
  creditUnits, metaWebhookStatuses, validateProvisioning, verifyMetaWebhook,
} from './whatsappProvider.js';

const consent = new Map();
mock.module('../db.js', { defaultExport: () => { throw new Error('Only the isolated database is allowed'); } });
mock.module('./privacyConsentService.js', {
  namedExports: {
    getActiveWhatsAppConsent: async ({ schoolId, userId, studentId }) => consent.get(`${schoolId}:${userId}:${studentId}`) ?? null,
  },
});
const {
  applyWhatsAppStatus, getWhatsAppOverview, processWhatsAppOutboxOnce, queueWhatsAppMessages,
  reconcileWhatsAppMessage, recordWhatsAppTopUp, saveWhatsAppSettings,
} = await import('./whatsappService.js');

function tagged(db) {
  const sql = async (strings, ...values) => {
    const query = strings.reduce((result, segment, index) => result + (index ? `$${index}` : '') + segment, '');
    const { rows } = await db.query(query, values);
    return rows;
  };
  sql.json = (value) => JSON.stringify(value);
  sql.begin = (callback) => db.transaction((tx) => callback(tagged(tx)));
  return sql;
}

const provisioning = {
  phoneNumber: '+919000000000', phoneNumberId: '10001', accountId: '20001', tokenEnv: 'WHATSAPP_TOKEN_TEST',
  ownership: { schoolNumber: 'test-owner', recovery: 'test-recovery', portability: 'test-transfer', partnerBilling: 'test-billing' },
  templates: {
    ATTENDANCE_ABSENT: { name: 'attendance_update', en: 'Check SchoolIMS for an attendance update.', te: 'హాజరు నవీకరణ చూడండి.' },
    DIARY_UPDATED: { name: 'diary_update', en: 'The SchoolIMS diary is ready.', te: 'డైరీ సిద్ధంగా ఉంది.' },
  },
  tariff: {
    version: 'synthetic-v1', effectiveAt: '2025-01-01T00:00:00+05:30', metaFeeCredits: '0.115',
    providerFeeCredits: '0.1', schoolimsFeeCredits: '0.2', taxCredits: '0.0747', terms: 'Synthetic credits only.',
  },
};

function usePilot(t) {
  const env = Object.fromEntries(['NODE_ENV', 'WHATSAPP_PILOT_MODE', 'WHATSAPP_PILOT_SCHOOLS'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    NODE_ENV: 'test', WHATSAPP_PILOT_MODE: 'simulate', WHATSAPP_PILOT_SCHOOLS: JSON.stringify({ 17: provisioning }),
  });
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    consent.clear();
  });
}

async function fixture(t) {
  usePilot(t);
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE schools (id int PRIMARY KEY, is_active boolean NOT NULL DEFAULT true);
    CREATE TABLE users (id uuid PRIMARY KEY, school_id int, deleted_at timestamptz);
    CREATE TABLE school_settings (school_id int, key text, value text);
    CREATE TABLE notification_config (key text, value jsonb);
    CREATE TABLE student_enrollments (id uuid, school_id int, student_id uuid, status text, deleted_at timestamptz);
    CREATE TABLE daily_attendance (student_enrollment_id uuid, school_id int, attendance_date date,
      morning_status text, afternoon_status text, deleted_at timestamptz);
    INSERT INTO schools (id) VALUES (17), (18);
  `);
  const migration = await readFile(new URL('../migrations/20261207_whatsapp_pilot.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration);
  const db = tagged(pg);
  const userId = randomUUID();
  const studentId = randomUUID();
  const otherUserId = randomUUID();
  await db`INSERT INTO users VALUES (${userId}, 17, null), (${otherUserId}, 18, null)`;
  const consentKey = `17:${userId}:${studentId}`;
  const grant = () => consent.set(consentKey, { id: randomUUID(), phone: '+919000000001', language: 'te' });
  grant();
  await saveWhatsAppSettings(17, userId, { enabled: true, monthlyBudgetCredits: '1', lowBalanceCredits: '0.25' }, db);
  const topUp = () => recordWhatsAppTopUp(17, '1', 'synthetic-payment-001', 'test-operator', db);
  const queue = (eventKey) => queueWhatsAppMessages({
    schoolId: 17, eventType: 'DIARY_UPDATED', eventKey,
    candidates: [{ user_id: userId, student_id: studentId }, { user_id: otherUserId, student_id: studentId }],
  }, db);
  return { db, topUp, queue, grant, userId, studentId, withdraw: () => consent.delete(consentKey) };
}

const providerEvent = (id, status, billable, props = {}) => ({
  accountId: provisioning.accountId, phoneNumberId: provisioning.phoneNumberId,
  providerMessageId: id, status, pricing: billable === null ? null : {
    category: billable ? 'utility' : 'referral_conversion', type: billable ? 'regular' : 'free_entry_point', billable,
  }, ...props,
});

test('credits are exact and tariffs require dates, fee components and ownership evidence', () => {
  assert.equal(creditUnits('0.115'), 1150);
  assert.throws(() => creditUnits('0.00001'));
  assert.throws(() => creditUnits('1e-2'));
  assert.throws(() => creditUnits(-1));
  assert.equal(validateProvisioning(provisioning).rate.total, 4897);
  assert.throws(() => validateProvisioning({ ...provisioning, ownership: {} }), /evidence/);
});

test('Meta webhook authenticates raw bytes and extracts the account-scoped status', () => {
  const secret = 'synthetic-test-secret';
  const body = {
    object: 'whatsapp_business_account', entry: [{ id: provisioning.accountId, changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: provisioning.phoneNumberId }, statuses: [
        { id: 'wamid.message-a', status: 'delivered', pricing: { category: 'utility', type: 'regular', billable: true },
          biz_opaque_callback_data: 'known-callback' },
      ],
    } }] }],
  };
  const raw = Buffer.from(JSON.stringify(body));
  const signature = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  assert.equal(verifyMetaWebhook(raw, signature, secret), true);
  assert.equal(verifyMetaWebhook(Buffer.concat([raw, Buffer.from(' ')]), signature, secret), false);
  assert.equal(verifyMetaWebhook(raw, 'sha256=a', secret), false);
  assert.deepEqual(metaWebhookStatuses(body), [providerEvent('wamid.message-a', 'delivered', true, { callbackData: 'known-callback' })]);
});

test('queues once, suppresses withdrawn or replaced opt-in, and settles a simulated delivery once', { timeout: 20_000 }, async (t) => {
  const { db, topUp, queue, grant, withdraw } = await fixture(t);
  assert.equal((await topUp()).alreadyRecorded, false);
  assert.equal((await topUp()).alreadyRecorded, true);
  await assert.rejects(recordWhatsAppTopUp(18, '1', 'synthetic-payment-001', 'test-operator', db), /conflicts/);
  await queue('diary:old-grant');
  grant();
  await processWhatsAppOutboxOnce(db, () => { throw new Error('Changed consent must not send'); });
  await queue('diary:withdrawn');
  withdraw();
  await processWhatsAppOutboxOnce(db, () => { throw new Error('Withdrawn consent must not send'); });
  grant();
  await queue('diary:delivery');
  await queue('diary:delivery');
  await processWhatsAppOutboxOnce(db);
  const [delivery] = await db`SELECT * FROM whatsapp_messages WHERE event_key = 'diary:delivery'`;
  assert.equal(delivery.language, 'te');
  assert.equal(delivery.status, 'delivered');
  await applyWhatsAppStatus(providerEvent(delivery.provider_message_id, 'delivered', true), db);
  await applyWhatsAppStatus(providerEvent(delivery.provider_message_id, 'read', null), db);
  const overview = await getWhatsAppOverview(17, db);
  assert.deepEqual(overview.billing, {
    balanceCredits: 0.5103, availableCredits: 0.5103, reservedCredits: 0, spentThisMonthCredits: 0.4897, lowBalance: false,
  });
  assert.deepEqual(overview.ledger.map(({ status }) => status).sort(), ['cancelled', 'cancelled', 'confirmed', 'read']);
  assert.equal((await getWhatsAppOverview(18, db)).ledger.length, 0);
});

test('reserves spend and pauses the next send until provider evidence settles or releases it', { timeout: 20_000 }, async (t) => {
  const { db, topUp, queue } = await fixture(t);
  await topUp();
  await queue('diary:uncertain');
  await processWhatsAppOutboxOnce(db, () => ({ outcome: 'unknown' }));
  const [pending] = await db`SELECT * FROM whatsapp_messages WHERE event_key = 'diary:uncertain'`;
  assert.equal(pending.status, 'needs_review');
  assert.equal((await getWhatsAppOverview(17, db)).billing.reservedCredits, 0.4897);
  assert.equal(await applyWhatsAppStatus(providerEvent('wamid.pending', 'delivered', true, {
    accountId: '20002', callbackData: pending.id,
  }), db), false);
  assert.equal(await applyWhatsAppStatus(providerEvent('wamid.pending', 'read', null, { callbackData: pending.id }), db), true);
  assert.equal(await applyWhatsAppStatus(providerEvent('wamid.pending', 'delivered', false), db), true);
  const [read] = await db`SELECT status, charged_credits, reserved_credits FROM whatsapp_messages WHERE id = ${pending.id}`;
  assert.deepEqual([read.status, Number(read.charged_credits), Number(read.reserved_credits)], ['read', 0, 0]);
  await queue('diary:ready-1');
  await queue('diary:ready-2');
  await queue('diary:ready-3');
  await processWhatsAppOutboxOnce(db);
  await processWhatsAppOutboxOnce(db, () => ({ outcome: 'unknown' }));
  await processWhatsAppOutboxOnce(db, () => { throw new Error('Budget must prevent dispatch'); });
  const [ambiguous] = await db`SELECT * FROM whatsapp_messages WHERE event_key = 'diary:ready-2'`;
  assert.equal(ambiguous.status, 'needs_review');
  assert.equal((await getWhatsAppOverview(17, db)).billing.lowBalance, true);
  assert.equal((await getWhatsAppOverview(17, db)).ledger.some((row) => row.status === 'skipped_budget'), true);
  await reconcileWhatsAppMessage(17, ambiguous.id, 'undelivered', 'invoice-ref/001', db);
  assert.equal((await getWhatsAppOverview(17, db)).billing.availableCredits, 0.5103);
});


test('current absence sends for the marked school session and a later correction cancels a queued alert', { timeout: 20_000 }, async (t) => {
  const { db, topUp, userId, studentId } = await fixture(t);
  await topUp();
  const enrollmentId = randomUUID();
  const today = formatInTimeZone(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  await db`INSERT INTO student_enrollments VALUES (${enrollmentId}, 17, ${studentId}, 'active', null)`;
  await db`INSERT INTO daily_attendance VALUES (${enrollmentId}, 17, ${today}, 'absent', 'absent', null)`;
  const event = (session) => ({
    schoolId: 17, eventType: 'ATTENDANCE_ABSENT', eventKey: `attendance:${today}:${session}`,
    candidates: [{ user_id: userId, student_id: studentId }],
  });
  await queueWhatsAppMessages(event('morning'), db);
  await processWhatsAppOutboxOnce(db);
  await queueWhatsAppMessages(event('afternoon'), db);
  await db`UPDATE daily_attendance SET afternoon_status = 'present' WHERE student_enrollment_id = ${enrollmentId}`;
  await processWhatsAppOutboxOnce(db, () => { throw new Error('A corrected attendance record must not send'); });
  const results = await db`SELECT status, event_key FROM whatsapp_messages ORDER BY event_key`;
  assert.deepEqual(results.map(({ status }) => status), ['expired', 'delivered']);
});
