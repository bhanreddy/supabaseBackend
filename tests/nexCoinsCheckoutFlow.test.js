import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { mock } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import postgres from 'postgres';
import { requireSchoolId } from '../middleware/schoolId.js';
import * as realStore from '../services/nexCoins/store.js';
import { NEX_COINS_ADMIN_PATH, NEX_COINS_FINANCE_PATH, NEX_COINS_WEBHOOK_PATH, requireNexCoinsRollout } from '../services/nexCoins/config.js';
import { signScopedToken } from '../services/nexCoins/checkout.js';

const socket = process.env.NEX_COINS_TEST_SOCKET;
test('real wallet HTTP routes credit a verified synthetic checkout, once and only for the allowlisted school', { skip: !socket }, async (t) => {
  assert.match(socket, /^\/tmp\/nex-coins-test\.[\w]+$/);
  const options = { host: socket, port: 54491, database: 'nex_coins_e2e_test', prepare: false, onnotice: () => {} };
  const admin = postgres({ ...options, username: 'nex_coins_owner' });
  const db = postgres({ ...options, username: 'nex_coins_e2e' });
  t.after(async () => Promise.all([admin.end(), db.end()]));
  await admin.unsafe('CREATE TABLE public.schools (id integer PRIMARY KEY); INSERT INTO public.schools VALUES (17), (21)');
  await admin.unsafe(await readFile(new URL('../migrations/20261208_nex_coins_wallet.sql', import.meta.url), 'utf8'));
  await admin.unsafe('CREATE ROLE nex_coins_e2e LOGIN IN ROLE nex_coins_runtime');

  const origin = 'https://school.staging.test';
  const sandboxEnv = {
    NEX_COINS_ENABLED: 'true', NEX_COINS_ENVIRONMENT: 'SANDBOX', NEX_COINS_SCHOOL_IDS: '17', NEX_COINS_CLUSTER_ID: 'e2e-fixture',
    NEX_COINS_WEB_ORIGINS: origin, NEX_COINS_DATABASE_URL: 'postgres://synthetic@localhost/nex_coins_e2e_test',
    NEX_COINS_MIN_PAISE: '100', NEX_COINS_MAX_PAISE: '100000', NEX_COINS_SANDBOX_TAX_BPS: '1800',
    NEX_COINS_SESSION_SECRET: 'checkout-test-cryptographic-fixture-000', NEX_COINS_PRICING_VERSION: 'fixture',
    NEX_COINS_PHONEPE_CLIENT_ID: 'cid', NEX_COINS_PHONEPE_CLIENT_SECRET: 'test-only', NEX_COINS_PHONEPE_CLIENT_VERSION: '1',
    NEX_COINS_PHONEPE_WEBHOOK_USERNAME: 'fixture-user', NEX_COINS_PHONEPE_WEBHOOK_PASSWORD: 'fixture-password',
    NEX_COINS_SANDBOX_REFUNDS: 'false', NEX_COINS_FINANCE_SIGNING_SECRET: 'checkout-fixture-finance-key-32bytes',
  };
  const prior = Object.fromEntries(Object.keys(sandboxEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, sandboxEnv);
  t.after(() => { for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });

  const adminId = randomUUID();
  const internalId = randomUUID();
  const fixturePassword = 'synthetic-admin-password';
  const token = `fixture.${Buffer.from(JSON.stringify({ sub: adminId, session_id: randomUUID() })).toString('base64url')}.fixture`;
  mock.module('../db.js', {
    defaultExport: async (_strings, staff, school) => staff === internalId && school === '17' ? [{ name: 'Synthetic school' }] : [],
    namedExports: { createRequestAuthClient: () => ({ auth: {
      signInWithPassword: async ({ password }) => password === fixturePassword
        ? { data: { user: { id: adminId }, session: {} }, error: null } : { error: new Error('Fixture mismatch') },
      signOut: async () => {},
    } }) },
  });
  mock.module('../middleware/auth.js', { namedExports: { requireAuth: (req, res, next) => req.user ? next() : res.status(401).end() } });
  mock.module('../utils/asyncHandler.js', { namedExports: { asyncHandler: (method) => (req, res, next) => Promise.resolve(method(req, res, next)).catch(next) } });
  mock.module('../utils/logger.js', { defaultExport: { error() {}, warn() {} } });
  mock.module('../services/nexCoins/store.js', { namedExports: { ...realStore, nexCoinsDatabase: async () => db } });
  t.after(() => mock.restoreAll());

  const originalFetch = globalThis.fetch;
  let payRequest;
  let callsToCheckout = 0;
  let refundRequest;
  let callsToRefund = 0;
  const providerRef = 'PHONEPE_HTTP_FIXTURE_ORDER';
  globalThis.fetch = async (raw, init) => {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://api-preprod.phonepe.com');
    if (url.pathname.endsWith('/v1/oauth/token')) return Response.json({ access_token: 'test-phonepe-token', expires_at: Math.floor(Date.now() / 1000) + 3600 });
    assert.equal(init.headers.Authorization, 'O-Bearer test-phonepe-token');
    if (url.pathname.endsWith('/checkout/v2/pay')) {
      callsToCheckout += 1;
      payRequest = JSON.parse(init.body);
      return Response.json({ orderId: providerRef, redirectUrl: 'https://mercury-uat.phonepe.com/checkout?synthetic=true' });
    }
    if (url.pathname.endsWith('/payments/v2/refund')) {
      callsToRefund += 1;
      refundRequest = JSON.parse(init.body);
      return Response.json({ refundId: 'PHONEPE_HTTP_FIXTURE_REFUND', amount: refundRequest.amount, state: 'PENDING' });
    }
    if (refundRequest && url.pathname.endsWith(`/refund/${refundRequest.merchantRefundId}/status`)) {
      return Response.json({ ...refundRequest, refundId: 'PHONEPE_HTTP_FIXTURE_REFUND', state: 'COMPLETED' });
    }
    assert.ok(url.pathname.endsWith(`/order/${payRequest.merchantOrderId}/status`));
    return Response.json({ orderId: providerRef, amount: payRequest.amount, state: 'COMPLETED',
      paymentDetails: [{ state: 'COMPLETED', amount: payRequest.amount, transactionId: 'PHONEPE_HTTP_FIXTURE_TX' }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { default: walletRouter, nexCoinsFinanceRouter, nexCoinsWebhookRouter, reconcileNexCoinsSandboxCycle } = await import('../routes/nexCoinsRoutes.js');
  const app = express();
  app.use(NEX_COINS_WEBHOOK_PATH, requireNexCoinsRollout, nexCoinsWebhookRouter);
  app.use(NEX_COINS_FINANCE_PATH, requireNexCoinsRollout, nexCoinsFinanceRouter);
  app.use(NEX_COINS_ADMIN_PATH, requireNexCoinsRollout, express.json({ limit: '8kb' }));
  app.use(cookieParser());
  app.use((req, _res, next) => {
    const verifiedSchool = req.get('Authorization') === `Bearer ${token}` ? 17 : req.get('Authorization') === `Bearer ${token}-other` ? 21 : null;
    if (verifiedSchool) req.user = { id: adminId, internal_id: internalId, schoolId: verifiedSchool, email: 'admin@fixture.test' };
    next();
  });
  app.use(requireSchoolId);
  app.use(NEX_COINS_ADMIN_PATH, walletRouter);
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-site', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  async function api(path, { params, cookie, bearer } = {}) {
    return originalFetch(`${base}${NEX_COINS_ADMIN_PATH}${path}`, {
      method: params ? 'POST' : 'GET', body: params ? JSON.stringify(params) : undefined,
      headers: { ...headers, ...(cookie && { Cookie: cookie }), ...(bearer && { Authorization: `Bearer ${bearer}` }) },
    });
  }

  assert.equal((await api('/availability', { bearer: `${token}-other` })).status, 404);
  const quote = (await (await api('/quotes', { params: { principalPaise: '10000', school_id: 21 } })).json()).data;
  assert.equal(quote.totalPaise, '11800');
  assert.equal((await api('/orders', { params: { quote: quote.token } })).status, 403);
  const browserSession = await api('/web-session', { params: { password: fixturePassword } });
  assert.equal(browserSession.status, 200);
  const cookie = browserSession.headers.get('set-cookie');
  assert.match(cookie, /Secure; HttpOnly|HttpOnly; Secure/i);
  assert.match(cookie, /SameSite=Strict/i);
  const purchase = (await (await api('/orders', { params: { quote: quote.token }, cookie: cookie.split(';')[0] })).json()).data;
  assert.match(purchase.checkoutUrl, /^https:\/\/mercury-uat\.phonepe\.com\//);
  assert.equal(payRequest.paymentFlow.merchantUrls.redirectUrl, `${origin}/admin/nex-coins?order=${purchase.id}`);
  assert.equal(payRequest.amount, 11800);
  assert.equal(callsToCheckout, 1);
  assert.equal((await (await api(`/orders/${purchase.id}`)).json()).data.state, 'pending');

  const callbackBody = JSON.stringify({ event: 'checkout.order.completed', payload: { merchantOrderId: payRequest.merchantOrderId, amount: 1 } });
  const webhookAuth = createHash('sha256').update(`${sandboxEnv.NEX_COINS_PHONEPE_WEBHOOK_USERNAME}:${sandboxEnv.NEX_COINS_PHONEPE_WEBHOOK_PASSWORD}`).digest('hex');
  const sendCallback = (authorization) => originalFetch(`${base}${NEX_COINS_WEBHOOK_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization }, body: callbackBody,
  });
  assert.equal((await sendCallback('wrong')).status, 401);
  assert.equal((await sendCallback(webhookAuth)).status, 204);
  assert.equal((await (await api('/wallet')).json()).data.balanceUnits, '0');
  await reconcileNexCoinsSandboxCycle();
  assert.equal((await sendCallback(webhookAuth)).status, 204);
  await reconcileNexCoinsSandboxCycle();
  const wallet = (await (await api('/wallet?school_id=21')).json()).data;
  assert.equal(wallet.balanceUnits, '1000000');
  assert.equal(wallet.orders[0].state, 'completed');
  assert.deepEqual(wallet.activity.map(({ kind }) => kind), ['top_up']);
  assert.equal((await api('/wallet', { bearer: `${token}-other` })).status, 404);

  const maker = randomUUID();
  const checker = randomUUID();
  const finance = (actorId, action, fields) => {
    const now = Date.now();
    const command = { iss: 'nexsyrus-superadmin-sandbox', aud: 'schoolims-nex-coins-refunds-sandbox', iat: now, exp: now + 30_000,
      clusterId: sandboxEnv.NEX_COINS_CLUSTER_ID, actorId, action, schoolId: '17', ...fields };
    const signed = signScopedToken(command, sandboxEnv.NEX_COINS_FINANCE_SIGNING_SECRET, 'nex-coins-finance-v1');
    return originalFetch(`${base}${NEX_COINS_FINANCE_PATH}`, { method: 'POST', headers: { Authorization: `NexFinance ${signed}` } });
  };
  assert.equal((await finance(maker, 'wallet')).status, 404);
  await admin.unsafe(await readFile(new URL('../migrations/20261208_nex_coins_wallet_refunds.sql', import.meta.url), 'utf8'));
  process.env.NEX_COINS_SANDBOX_REFUNDS = 'true';
  assert.equal((await finance(maker, 'wallet', { schoolId: '21' })).status, 404);
  assert.equal((await (await finance(maker, 'wallet')).json()).data.balanceUnits, wallet.balanceUnits);
  const id = randomUUID();
  assert.equal((await (await finance(maker, 'request', { id, orderId: purchase.id, principalPaise: '5000', reason: 'Synthetic checkout refund' })).json()).data.state, 'requested');
  assert.equal((await finance(maker, 'approve', { id, reason: 'Synthetic approval attempt' })).status, 403);
  assert.equal((await (await finance(checker, 'approve', { id, reason: 'Verified synthetic checkout' })).json()).data.amountPaise, '5900');
  await reconcileNexCoinsSandboxCycle();
  assert.equal(callsToRefund, 1);
  assert.equal(refundRequest.amount, 5900);
  assert.equal((await originalFetch(`${base}${NEX_COINS_WEBHOOK_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: webhookAuth },
    body: JSON.stringify({ event: 'pg.refund.completed', payload: { merchantRefundId: refundRequest.merchantRefundId } }),
  })).status, 204);
  await reconcileNexCoinsSandboxCycle();
  const refunded = (await (await api('/wallet')).json()).data;
  assert.equal(refunded.balanceUnits, '500000');
  assert.equal(refunded.refunds[0].state, 'completed');
  assert.equal(callsToRefund, 1);
});
