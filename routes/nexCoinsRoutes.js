import express from 'express';
import rateLimit from 'express-rate-limit';
import sql, { createRequestAuthClient } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/apiResponse.js';
import logger from '../utils/logger.js';
import { nexCoinsOrigin, nexCoinsRollout, nexCoinsSandboxRefunds } from '../services/nexCoins/config.js';
import {
  callbackEvent, checkoutPolicy, createQuote, createSandboxProvider, NexCoinsError, readQuote, readScopedToken, signScopedToken,
} from '../services/nexCoins/checkout.js';
import { createNexCoinsStore, nexCoinsDatabase } from '../services/nexCoins/store.js';
import { createRefundStore } from '../services/nexCoins/refunds.js';
import { readFinanceCommand } from '../services/nexCoins/financeAccess.js';

const adminRouter = express.Router();
export const nexCoinsWebhookRouter = express.Router();
export const nexCoinsFinanceRouter = express.Router();
const provider = createSandboxProvider();
const cookieName = '__Host-nex-coins';
const sessionDurationMs = 300_000;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

adminRouter.use(requireAuth, asyncHandler(async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const rollout = nexCoinsRollout();
  const origin = nexCoinsOrigin(req);
  const schoolId = String(req.schoolId);
  if (!rollout.enabled || !rollout.schoolIds.has(schoolId) || !origin
      || !['same-site', 'same-origin'].includes(req.get('Sec-Fetch-Site')) || req.staffPortalAccess
      || (req.activeContext && req.activeContext.portal_type !== 'admin')) {
    throw new NexCoinsError(404, 'NEX_COINS_UNAVAILABLE', 'Nex Coins is unavailable for this school.');
  }
  const buyerId = req.user.internal_id;
  if (!uuid.test(buyerId ?? '')) throw new NexCoinsError(403, 'SCHOOL_ADMIN_REQUIRED', 'School administrator access is required.');
  const [account] = await sql`
    SELECT s.name FROM public.users u JOIN public.schools s ON s.id = u.school_id AND s.is_active
    JOIN public.user_roles ur ON ur.school_id = u.school_id AND ur.user_id = u.id
    JOIN public.roles r ON r.school_id = ur.school_id AND r.id = ur.role_id
    WHERE u.id = ${buyerId} AND u.school_id = ${schoolId} AND u.deleted_at IS NULL AND u.account_status = 'active'
      AND ur.deleted_at IS NULL AND r.deleted_at IS NULL AND r.code = 'admin' LIMIT 1
  `;
  if (!account) throw new NexCoinsError(403, 'SCHOOL_ADMIN_REQUIRED', 'School administrator access is required.');
  req.nexCoins = { schoolId, buyerId, clusterId: rollout.clusterId, origin };
  req.nexCoinsSchoolName = account.name;
  next();
}));

function verifiedSessionId(req) {
  try {
    const token = req.get('Authorization')?.split(' ')[1];
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (claims.sub === req.user.id && uuid.test(claims.session_id ?? '')) return claims.session_id;
  } catch {
    // verifyAuth has already authenticated the bearer token. The browser session needs its ID as well.
  }
  return null;
}

function browserSession(req, policy) {
  const session = readScopedToken(req.cookies?.[cookieName], policy.secret, 'web-session');
  const sessionId = verifiedSessionId(req);
  return session && sessionId && session.expiresAt > Date.now() && session.sessionId === sessionId
    && session.schoolId === req.nexCoins.schoolId && session.buyerId === req.nexCoins.buyerId
    && session.clusterId === req.nexCoins.clusterId && session.origin === req.nexCoins.origin;
}

function requireCheckoutPolicy() {
  const policy = checkoutPolicy();
  if (!policy || !process.env.NEX_COINS_DATABASE_URL) {
    throw new NexCoinsError(503, 'NEX_COINS_UNCONFIGURED', 'Top-up is temporarily unavailable.');
  }
  return policy;
}

function requireBrowserSession(req) {
  const policy = requireCheckoutPolicy();
  if (!browserSession(req, policy)) throw new NexCoinsError(403, 'WEB_SESSION_REQUIRED', 'Confirm your school admin password to continue.');
  return policy;
}

const reauthLimit = rateLimit({
  windowMs: 300_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `nex-coins:${req.user.id}`,
  message: { code: 'NEX_COINS_REAUTH_LIMIT', error: 'Too many confirmation attempts. Try again in a few minutes.' },
});

async function requestStore(req) {
  return createNexCoinsStore(await nexCoinsDatabase(), req.nexCoins.clusterId);
}

adminRouter.get('/availability', (req, res) => sendSuccess(res, req.schoolId, {
  enabled: Boolean(checkoutPolicy() && process.env.NEX_COINS_DATABASE_URL),
}));

adminRouter.get('/wallet', asyncHandler(async (req, res) => {
  const policy = requireCheckoutPolicy();
  const store = await requestStore(req);
  const overview = await store.overview(req.nexCoins.schoolId);
  const refunds = nexCoinsSandboxRefunds()
    ? await createRefundStore(await nexCoinsDatabase(), req.nexCoins.clusterId).list(req.nexCoins.schoolId) : null;
  return sendSuccess(res, req.schoolId, {
    ...overview, refunds, schoolName: req.nexCoinsSchoolName, minimumPaise: String(policy.minimum), maximumPaise: String(policy.maximum),
    packages: policy.packages.map((amount) => ({ id: String(amount), principalPaise: String(amount) })),
  });
}));

adminRouter.get('/statement', asyncHandler(async (req, res) => {
  requireCheckoutPolicy();
  const month = req.query.month;
  if (typeof month !== 'string' || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new NexCoinsError(422, 'INVALID_STATEMENT_MONTH', 'Choose a statement month.');
  }
  const store = await requestStore(req);
  return sendSuccess(res, req.schoolId, { month, rows: await store.statement(req.nexCoins.schoolId, month) });
}));

adminRouter.post('/web-session', reauthLimit, asyncHandler(async (req, res) => {
  const policy = requireCheckoutPolicy();
  const sessionId = verifiedSessionId(req);
  const password = req.body?.password;
  if (!sessionId || !req.user.email || typeof password !== 'string' || !password || password.length > 512) {
    throw new NexCoinsError(422, 'INVALID_CREDENTIALS', 'Enter your school admin password.');
  }
  const client = createRequestAuthClient();
  const { data, error } = await client.auth.signInWithPassword({ email: req.user.email, password });
  if (error || data.user?.id !== req.user.id || !data.session) {
    throw new NexCoinsError(403, 'INVALID_CREDENTIALS', 'The password could not be verified.');
  }
  await client.auth.signOut({ scope: 'local' });
  const token = signScopedToken({ ...req.nexCoins, sessionId, expiresAt: Date.now() + sessionDurationMs }, policy.secret, 'web-session');
  res.cookie(cookieName, token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: sessionDurationMs });
  return sendSuccess(res, req.schoolId, { confirmed: true });
}));

adminRouter.post('/quotes', (req, res, next) => {
  try { return sendSuccess(res, req.schoolId, createQuote(req.nexCoins, requireCheckoutPolicy(), req.body)); } catch (error) { return next(error); }
});

adminRouter.post('/orders', asyncHandler(async (req, res) => {
  const policy = requireBrowserSession(req);
  const quote = readQuote(req.body?.quote, req.nexCoins, policy);
  const store = await requestStore(req);
  return sendSuccess(res, req.schoolId, await store.beginOrder(req.nexCoins, quote, policy, provider));
}));

adminRouter.get('/orders/:id', asyncHandler(async (req, res) => {
  requireCheckoutPolicy();
  const store = await requestStore(req);
  const order = uuid.test(req.params.id) ? await store.order(req.nexCoins.schoolId, req.params.id) : null;
  if (!order) throw new NexCoinsError(404, 'NEX_ORDER_MISSING', 'Top-up order was not found.');
  return sendSuccess(res, req.schoolId, order);
}));

adminRouter.post('/orders/:id/resume', asyncHandler(async (req, res) => {
  requireBrowserSession(req);
  const store = await requestStore(req);
  const order = uuid.test(req.params.id) ? await store.order(req.nexCoins.schoolId, req.params.id, true) : null;
  if (!order) throw new NexCoinsError(404, 'NEX_ORDER_MISSING', 'Top-up order was not found.');
  return sendSuccess(res, req.schoolId, order);
}));

nexCoinsWebhookRouter.post('/', express.raw({ type: 'application/json', limit: '32kb' }), asyncHandler(async (req, res) => {
  const event = callbackEvent(req.body, req.get('Authorization'));
  if (event?.merchantRefundId && nexCoinsSandboxRefunds()) {
    const store = createRefundStore(await nexCoinsDatabase(), nexCoinsRollout().clusterId);
    await store.recordProviderEvent(event);
  } else if (event?.merchantOrderId) {
    const store = createNexCoinsStore(await nexCoinsDatabase(), nexCoinsRollout().clusterId);
    await store.recordEvent(event);
  }
  return res.status(204).end();
}));

nexCoinsFinanceRouter.post('/', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const config = nexCoinsSandboxRefunds();
  if (!config) throw new NexCoinsError(404, 'NEX_FINANCE_DISABLED', 'Sandbox finance is unavailable.');
  requireCheckoutPolicy();
  const command = readFinanceCommand(req.get('Authorization'), config, nexCoinsRollout());
  const db = await nexCoinsDatabase();
  if (command.action === 'wallet') {
    const { balanceUnits, nextExpiry, nextExpiryUnits, orders } = await createNexCoinsStore(db, command.clusterId).overview(command.schoolId);
    return sendSuccess(res, command.schoolId, { balanceUnits, nextExpiry, nextExpiryUnits, orders });
  }
  const store = createRefundStore(db, command.clusterId);
  if (command.action === 'list') return sendSuccess(res, command.schoolId, await store.list(command.schoolId));
  const data = command.action === 'request'
    ? await store.request(command.schoolId, command.actorId, command)
    : await store.review(command.schoolId, command.actorId, command);
  return sendSuccess(res, command.schoolId, data);
}));

function nexCoinsRouteError(error, _req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof NexCoinsError) return res.status(error.status).json({ error: error.message, code: error.code });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON document.' });
  logger.error({ code: error.code ?? 'NEX_COINS_FAILURE' }, 'Nex Coins route failed');
  return res.status(503).json({ error: 'Nex Coins is temporarily unavailable.', code: 'NEX_COINS_RETRY' });
}

adminRouter.use(nexCoinsRouteError);
nexCoinsWebhookRouter.use(nexCoinsRouteError);
nexCoinsFinanceRouter.use(nexCoinsRouteError);

export function startNexCoinsWorker() {
  if (!nexCoinsRollout().enabled || !checkoutPolicy() || !process.env.NEX_COINS_DATABASE_URL) return () => {};
  let busy = false;
  let stopped = false;
  let lastExpiry = 0;
  async function drain() {
    if (busy || stopped) return;
    busy = true;
    try {
      const expireLots = Date.now() - lastExpiry >= 60_000;
      await reconcileNexCoinsSandboxCycle({ expireLots });
      if (expireLots) lastExpiry = Date.now();
    } catch (error) {
      logger.error({ code: error.code ?? 'NEX_COINS_WORKER_RETRY' }, 'Nex Coins reconciliation unavailable');
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(() => void drain(), 15_000).unref();
  return () => { stopped = true; clearInterval(timer); };
}

export async function reconcileNexCoinsSandboxCycle({ expireLots = false } = {}) {
  const rollout = nexCoinsRollout();
  if (!rollout.enabled || !checkoutPolicy() || !process.env.NEX_COINS_DATABASE_URL) return;
  const db = await nexCoinsDatabase();
  const store = createNexCoinsStore(db, rollout.clusterId);
  const orders = await store.claimOrders();
  await Promise.allSettled(orders.map(async (order) => {
    try {
      await store.reconcile(order, await provider.status(order.merchant_order_id));
    } catch (error) {
      logger.warn({ orderId: order.id, code: error.code ?? 'NEX_COINS_STATUS_RETRY' }, 'Nex Coins order verification will retry');
    }
  }));
  if (expireLots) await store.expireLots();
  if (!nexCoinsSandboxRefunds()) return;
  const refunds = createRefundStore(db, rollout.clusterId);
  const work = await refunds.claim();
  await Promise.allSettled(work.map(async (refund) => {
    try {
      if (refund.submit) {
        await refunds.submitted(refund, await provider.refund(refund));
      } else {
        await refunds.reconcile(refund, await provider.refundStatus(refund.merchant_refund_id));
      }
    } catch (error) {
      logger.warn({ refundId: refund.id, code: error.code ?? 'NEX_REFUND_STATUS_RETRY' }, 'Nex Coins refund verification will retry');
      if (!refund.submit) await refunds.reconcile(refund, null);
    }
  }));
}

export default adminRouter;
