import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const sandbox = 'https://api-preprod.phonepe.com/apis/pg-sandbox';
const maxPaise = 100_000_000n;
const orderPattern = /^NXC_[a-f0-9]{32}$/;
const refundPattern = /^NXRF_[a-f0-9]{32}$/;
const providerId = /^[A-Za-z0-9_-]{1,128}$/;
const payableStates = new Set(['checkout.order.completed', 'checkout.order.failed']);
const refundableStates = new Set(['pg.refund.completed', 'pg.refund.failed']);
const quoteLifespanMs = 300_000;
export const checkoutSeconds = 1200;

export class NexCoinsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function secureEquals(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function integerAmount(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,18}$/.test(value)) return BigInt(value);
  return null;
}

export function checkoutPolicy(env = process.env) {
  const minimum = integerAmount(env.NEX_COINS_MIN_PAISE);
  const maximum = integerAmount(env.NEX_COINS_MAX_PAISE);
  const taxBps = integerAmount(env.NEX_COINS_SANDBOX_TAX_BPS);
  const secret = env.NEX_COINS_SESSION_SECRET;
  const pricingVersion = env.NEX_COINS_PRICING_VERSION;
  const fixed = (env.NEX_COINS_PACKAGE_PAISE || '').split(',').map((amount) => amount.trim()).filter(Boolean);
  if (!minimum || !maximum || maximum < minimum || maximum > maxPaise || taxBps === null || taxBps > 10_000n
      || !pricingVersion || pricingVersion.length > 100 || !secret || Buffer.byteLength(secret) < 32
      || !['CLIENT_ID', 'CLIENT_SECRET', 'CLIENT_VERSION', 'WEBHOOK_USERNAME', 'WEBHOOK_PASSWORD'].every((key) => env[`NEX_COINS_PHONEPE_${key}`])) return null;
  const packages = [...new Set(fixed)].map(integerAmount);
  if (packages.some((amount) => amount === null || amount < minimum || amount > maximum)) return null;
  return { minimum, maximum, taxBps, pricingVersion, secret, packages };
}

export function signScopedToken(payload, secret, scope) {
  const value = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${value}.${createHmac('sha256', secret).update(`${scope}:${value}`).digest('base64url')}`;
}

export function readScopedToken(token, secret, scope) {
  if (typeof token !== 'string' || !/^[\w-]{1,4096}\.[\w-]{43}$/.test(token)) return null;
  const [value, signature] = token.split('.');
  const expected = createHmac('sha256', secret).update(`${scope}:${value}`).digest('base64url');
  if (!secureEquals(signature, expected)) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createQuote(identity, policy, input, now = Date.now()) {
  const isFixed = typeof input?.packageId === 'string' && input.principalPaise === undefined;
  const amount = integerAmount(isFixed ? input.packageId : input?.principalPaise);
  if (amount === null || amount < policy.minimum || amount > policy.maximum
      || (isFixed && !policy.packages.includes(amount)) || (!isFixed && input?.packageId !== undefined)) {
    throw new NexCoinsError(422, 'INVALID_CREDIT_AMOUNT', 'Choose an available top-up amount.');
  }
  const tax = (amount * policy.taxBps + 5000n) / 10_000n;
  const quote = {
    id: randomUUID(), ...identity, pricingVersion: policy.pricingVersion,
    packageId: isFixed ? input.packageId : null,
    principalPaise: amount.toString(), taxPaise: tax.toString(), totalPaise: (amount + tax).toString(),
    expiresAt: now + quoteLifespanMs,
  };
  const token = signScopedToken(quote, policy.secret, 'quote');
  return { token, principalPaise: quote.principalPaise, taxPaise: quote.taxPaise, totalPaise: quote.totalPaise, expiresAt: quote.expiresAt };
}

export function readQuote(token, identity, policy) {
  const quote = readScopedToken(token, policy.secret, 'quote');
  if (!quote || quote.schoolId !== identity.schoolId || quote.clusterId !== identity.clusterId
      || quote.buyerId !== identity.buyerId || quote.origin !== identity.origin) {
    throw new NexCoinsError(422, 'INVALID_QUOTE', 'Select and review the top-up amount again.');
  }
  return quote;
}

export function callbackEvent(raw, header, env = process.env) {
  const user = env.NEX_COINS_PHONEPE_WEBHOOK_USERNAME;
  const password = env.NEX_COINS_PHONEPE_WEBHOOK_PASSWORD;
  if (!user || !password || !Buffer.isBuffer(raw)
      || !secureEquals(header, createHash('sha256').update(`${user}:${password}`).digest('hex'))) {
    throw new NexCoinsError(401, 'UNVERIFIED_WEBHOOK', 'Webhook verification failed.');
  }
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch {
    throw new NexCoinsError(400, 'INVALID_WEBHOOK', 'Invalid webhook body.');
  }
  const merchantOrderId = event?.payload?.merchantOrderId;
  const merchantRefundId = event?.payload?.merchantRefundId;
  const digest = createHash('sha256').update(raw).digest('hex');
  if (payableStates.has(event?.event) && orderPattern.test(merchantOrderId ?? '')) return { merchantOrderId, kind: event.event, digest };
  if (refundableStates.has(event?.event) && refundPattern.test(merchantRefundId ?? '')) return { merchantRefundId, kind: event.event, digest };
  return null;
}

export function verifiedState(order, result) {
  if (!result || !providerId.test(result.orderId ?? '') || (order.provider_order_id && result.orderId !== order.provider_order_id)
      || (result.merchantOrderId !== undefined && result.merchantOrderId !== order.merchant_order_id)
      || integerAmount(result.amount) !== BigInt(order.total_paise)) return { state: 'review', reason: 'order_binding' };
  if (result.state === 'FAILED') return { state: 'failed' };
  if (result.state === 'EXPIRED') return { state: 'expired' };
  if (result.state === 'PENDING') return { state: 'pending' };
  const payments = Array.isArray(result.paymentDetails) ? result.paymentDetails.filter((payment) => payment?.state === 'COMPLETED') : [];
  if (result.state !== 'COMPLETED' || payments.length !== 1 || !providerId.test(payments[0].transactionId ?? '')
      || integerAmount(payments[0].amount) !== BigInt(order.total_paise)) return { state: 'review', reason: 'payment_binding' };
  return { state: 'completed', providerOrderId: result.orderId, transactionId: payments[0].transactionId };
}

export function safeCheckoutUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://mercury-uat.phonepe.com' && !url.username && !url.password && !url.hash) return url.href;
  } catch {
    // Provider response did not contain a valid checkout URL.
  }
  return null;
}

export function createSandboxProvider(env = process.env, fetcher = fetch) {
  let token;
  let inflight;

  async function accessToken() {
    if (token?.expiresAt > Date.now() + 60_000) return token.value;
    if (inflight) return inflight;
    inflight = (async () => {
      const response = await fetcher(`${sandbox}/v1/oauth/token`, {
        method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
        body: new URLSearchParams({
          client_id: env.NEX_COINS_PHONEPE_CLIENT_ID,
          client_secret: env.NEX_COINS_PHONEPE_CLIENT_SECRET,
          client_version: env.NEX_COINS_PHONEPE_CLIENT_VERSION,
          grant_type: 'client_credentials',
        }),
      });
      if (!response.ok) throw new Error('PhonePe authorization unavailable');
      const body = await response.json();
      if (typeof body.access_token !== 'string' || !body.access_token || !Number.isSafeInteger(body.expires_at)) throw new Error('Invalid PhonePe authorization');
      token = { value: body.access_token, expiresAt: body.expires_at * 1000 };
      return token.value;
    })();
    try { return await inflight; } finally { inflight = null; }
  }

  async function providerRequest(path, body) {
    const access = await accessToken();
    const response = await fetcher(`${sandbox}${path}`, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(6000), redirect: 'error',
      headers: { Authorization: `O-Bearer ${access}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 && token?.value === access) token = null;
    if (!body && response.status === 404) return null;
    if (!response.ok) throw new Error('PhonePe request unavailable');
    return response.json();
  }

  return {
    async verifyCredentials() { await accessToken(); },
    create(order, redirectUrl) {
      // Amounts are bounded by checkoutPolicy before the SDK wire-format conversion.
      return providerRequest('/checkout/v2/pay', {
        merchantOrderId: order.merchant_order_id, amount: Number(order.total_paise), expireAfter: checkoutSeconds,
        paymentFlow: { type: 'PG_CHECKOUT', message: 'Nex Coins sandbox top-up', merchantUrls: { redirectUrl } },
      });
    },
    status(merchantOrderId) {
      if (!orderPattern.test(merchantOrderId)) throw new Error('Invalid Nex Coins merchant order');
      return providerRequest(`/checkout/v2/order/${merchantOrderId}/status?details=true`);
    },
    refund(refund) {
      if (!refundPattern.test(refund.merchant_refund_id) || !orderPattern.test(refund.merchant_order_id)) throw new Error('Invalid Nex Coins refund');
      return providerRequest('/payments/v2/refund', {
        merchantRefundId: refund.merchant_refund_id, originalMerchantOrderId: refund.merchant_order_id,
        amount: Number(refund.amount_paise),
      });
    },
    refundStatus(merchantRefundId) {
      if (!refundPattern.test(merchantRefundId)) throw new Error('Invalid Nex Coins refund');
      return providerRequest(`/payments/v2/refund/${merchantRefundId}/status`);
    },
  };
}
