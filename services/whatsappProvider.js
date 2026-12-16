import { createHmac, timingSafeEqual } from 'node:crypto';

export const PILOT_EVENTS = Object.freeze(['ATTENDANCE_ABSENT', 'DIARY_UPDATED']);
export const CREDIT_SCALE = 10_000;
export class WhatsAppInputError extends Error {}
const MAX_CREDITS = 1_000_000;
const E164 = /^\+[1-9]\d{7,14}$/;
const INDIA_MOBILE = /^\+91[6-9]\d{9}$/;
const TEMPLATE_NAME = /^[a-z][a-z0-9_]{0,511}$/;

export function creditUnits(value, { positive = false } = {}) {
  const input = typeof value === 'number' ? String(value) : value;
  if (typeof input !== 'string' || !/^\d{1,7}(\.\d{1,4})?$/.test(input)) {
    throw new WhatsAppInputError('Enter a credit amount with up to four decimal places');
  }
  const [whole, fraction = ''] = input.split('.');
  const units = Number(whole) * CREDIT_SCALE + Number(fraction.padEnd(4, '0'));
  if (units > MAX_CREDITS * CREDIT_SCALE || (positive && units === 0)) {
    throw new WhatsAppInputError('Credit amount is outside the allowed range');
  }
  return units;
}

export function fromUnits(units = 0) {
  return Number(units) / CREDIT_SCALE;
}

export function pilotMode() {
  const mode = process.env.WHATSAPP_PILOT_MODE;
  if (mode === 'meta') return mode;
  if (mode === 'simulate' && process.env.NODE_ENV !== 'production') return mode;
  return null;
}

export const isPilotPhone = (phone) => INDIA_MOBILE.test(phone);

function text(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength ? trimmed : null;
}

export function validateProvisioning(input) {
  if (!input || typeof input !== 'object') throw new Error('WhatsApp partner configuration is missing');
  const { phoneNumber, phoneNumberId, accountId, tokenEnv, ownership, templates, tariff } = input;
  if (![phoneNumber, phoneNumberId, accountId, tokenEnv].every((value) => typeof value === 'string')
      || !E164.test(phoneNumber) || !/^\d{5,30}$/.test(phoneNumberId) || !/^\d{5,30}$/.test(accountId)
      || !/^WHATSAPP_TOKEN_[A-Z0-9_]+$/.test(tokenEnv)) {
    throw new Error('A school number, Meta phone and account IDs, and token env reference are required');
  }
  if (![ownership?.schoolNumber, ownership?.recovery, ownership?.portability, ownership?.partnerBilling]
    .every((reference) => text(reference, 250))) {
    throw new Error('Ownership, recovery, portability and partner billing evidence are required');
  }
  for (const eventType of PILOT_EVENTS) {
    const template = templates?.[eventType];
    if (!TEMPLATE_NAME.test(template?.name || '') || !text(template.en, 1200) || !text(template.te, 1200)) {
      throw new Error('Approved English and Telugu templates are required for each pilot event');
    }
  }
  const version = text(tariff?.version, 100);
  const effectiveAt = text(tariff?.effectiveAt, 32);
  const terms = text(tariff?.terms, 3000);
  if (!version || !effectiveAt || !/^\d{4}-\d\d-\d\dT/.test(effectiveAt)
      || !Number.isFinite(Date.parse(effectiveAt)) || !terms) {
    throw new Error('A dated tariff and credit terms are required');
  }
  const rate = {
    version, effectiveAt, terms,
    meta: creditUnits(tariff.metaFeeCredits),
    provider: creditUnits(tariff.providerFeeCredits),
    schoolims: creditUnits(tariff.schoolimsFeeCredits),
    tax: creditUnits(tariff.taxCredits),
  };
  rate.total = rate.meta + rate.provider + rate.schoolims + rate.tax;
  return { phoneNumber, phoneNumberId, accountId, tokenEnv, templates, ownership, rate };
}

export function schoolProvisioning(schoolId) {
  if (!pilotMode()) return null;
  try {
    const config = JSON.parse(process.env.WHATSAPP_PILOT_SCHOOLS || '{}');
    const school = validateProvisioning(config[String(schoolId)]);
    const duplicateAssets = Object.entries(config).some(([key, other]) => key !== String(schoolId)
      && [other?.phoneNumber === school.phoneNumber, other?.phoneNumberId === school.phoneNumberId,
        other?.accountId === school.accountId].some(Boolean));
    return duplicateAssets ? null : school;
  } catch {
    return null;
  }
}

export function providerReady(provisioning, now = Date.now()) {
  if (!provisioning || Date.parse(provisioning.rate.effectiveAt) > now) return false;
  if (pilotMode() === 'simulate') return true;
  return pilotMode() === 'meta'
    && Boolean(process.env.WHATSAPP_META_APP_SECRET && process.env.WHATSAPP_META_VERIFY_TOKEN
      && process.env[provisioning.tokenEnv])
    && /^v\d+\.\d+$/.test(process.env.WHATSAPP_META_API_VERSION || '');
}

export function verifyMetaWebhook(rawBody, signature, secret) {
  if (!Buffer.isBuffer(rawBody) || !secret || typeof signature !== 'string'
      || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function verifyMetaChallenge(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function metaWebhookStatuses(body) {
  const statuses = [];
  if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return statuses;
  for (const entry of body.entry) {
    if (!/^\d{5,30}$/.test(entry?.id || '') || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      const { metadata, statuses: events } = change?.field === 'messages' ? (change.value || {}) : {};
      if (!/^\d{5,30}$/.test(metadata?.phone_number_id || '') || !Array.isArray(events)) continue;
      for (const event of events) {
        if (!text(event?.id, 512) || !['sent', 'failed', 'delivered', 'read'].includes(event.status)) continue;
        const pricing = event.pricing;
        statuses.push({
          accountId: entry.id,
          phoneNumberId: metadata.phone_number_id,
          providerMessageId: event.id,
          callbackData: text(event.biz_opaque_callback_data, 64),
          status: event.status,
          pricing: pricing ? {
            billable: typeof pricing.billable === 'boolean' ? pricing.billable : null,
            category: text(pricing.category, 50),
            type: text(pricing.type, 50),
          } : null,
        });
      }
    }
  }
  return statuses;
}

export async function sendWhatsAppTemplate(message, provisioning, phone, request = fetch) {
  if (!providerReady(provisioning) || !isPilotPhone(phone)) return { outcome: 'rejected' };
  if (pilotMode() === 'simulate') return { outcome: 'accepted', messageId: `simulated:${message.id}` };

  try {
    const token = process.env[provisioning.tokenEnv];
    const version = process.env.WHATSAPP_META_API_VERSION;
    const response = await request(`https://graph.facebook.com/${version}/${provisioning.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: phone.slice(1),
        type: 'template', biz_opaque_callback_data: message.id,
        template: { name: message.template_name, language: { code: message.language } },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    // Unknown provider outcomes must be reconciled before retrying to avoid
    // a duplicate parent message and a second billable delivery.
    if (response.status >= 400 && response.status < 500) return { outcome: 'rejected' };
    if (!response.ok) return { outcome: 'unknown' };
    const result = await response.json();
    const messageId = text(result.messages?.[0]?.id, 512);
    return messageId ? { outcome: 'accepted', messageId } : { outcome: 'unknown' };
  } catch {
    return { outcome: 'unknown' };
  }
}
