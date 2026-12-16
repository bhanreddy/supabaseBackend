import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import express from 'express';
import postgres from 'postgres';
import {
  callbackEvent, createQuote, createSandboxProvider, readQuote, safeCheckoutUrl, signScopedToken, verifiedState,
} from '../services/nexCoins/checkout.js';
import {
  NEX_COINS_ADMIN_PATH, NEX_COINS_FINANCE_PATH, NEX_COINS_WEBHOOK_PATH, nexCoinsOrigin, nexCoinsRollout, nexCoinsSandboxRefunds, requireNexCoinsRollout,
} from '../services/nexCoins/config.js';
import { createNexCoinsStore } from '../services/nexCoins/store.js';
import { readFinanceCommand } from '../services/nexCoins/financeAccess.js';
import { createRefundStore, refundTaxPaise } from '../services/nexCoins/refunds.js';
import { postSandboxWhatsAppDebit, reverseSandboxWhatsAppDebit, sandboxWhatsAppWallet } from '../services/nexCoins/whatsappSandbox.js';

const configured = {
  NEX_COINS_ENABLED: 'true', NEX_COINS_SCHOOL_IDS: '17, 21', NEX_COINS_CLUSTER_ID: 'fixture', NEX_COINS_ENVIRONMENT: 'SANDBOX',
};
const policy = { minimum: 100n, maximum: 100_000n, taxBps: 1800n, packages: [10_000n], pricingVersion: 'test', secret: 'test-only-signing-key-long-enough' };

function identity(schoolId) {
  return { schoolId, clusterId: 'fixture', buyerId: randomUUID(), origin: 'https://pilot.example.test' };
}

test('rollout requires a mounted sandbox and an explicit valid school allowlist', () => {
  assert.equal(nexCoinsRollout({}).enabled, false);
  assert.equal(nexCoinsRollout({ ...configured, NEX_COINS_ENABLED: 'false' }).enabled, false);
  assert.equal(nexCoinsRollout({ ...configured, NEX_COINS_ENVIRONMENT: 'PRODUCTION' }).enabled, false);
  assert.equal(nexCoinsRollout({ ...configured, NEX_COINS_SCHOOL_IDS: '*' }).enabled, false);
  assert.equal(nexCoinsRollout({ ...configured, NEX_COINS_SCHOOL_IDS: '17, bad' }).enabled, false);
  assert.deepEqual([...nexCoinsRollout(configured).schoolIds], ['17', '21']);
  const sandbox = { ...configured, NEX_COINS_WHATSAPP_SANDBOX_ENABLED: 'true' };
  assert.equal(sandboxWhatsAppWallet(17, 'simulate', sandbox), 'fixture');
  assert.equal(sandboxWhatsAppWallet(18, 'simulate', sandbox), null);
  assert.equal(sandboxWhatsAppWallet(17, 'meta', sandbox), null);
  assert.equal(sandboxWhatsAppWallet(17, 'simulate', { ...sandbox, NODE_ENV: 'production' }), null);
});

test('only configured HTTPS origins are allowed and a referrer is read-only', () => {
  const env = { NEX_COINS_WEB_ORIGINS: 'https://pilot.example.test' };
  const makeRequest = (method, headers) => ({ method, get: (name) => headers[name] });
  assert.equal(nexCoinsOrigin(makeRequest('POST', { Origin: 'https://pilot.example.test' }), env), 'https://pilot.example.test');
  assert.equal(nexCoinsOrigin(makeRequest('POST', { Origin: 'https://pilot.example.test.attacker.test' }), env), null);
  const referrer = { Referer: 'https://pilot.example.test/admin/nex-coins', 'Sec-Fetch-Site': 'same-origin' };
  assert.equal(nexCoinsOrigin(makeRequest('GET', referrer), env), 'https://pilot.example.test');
  assert.equal(nexCoinsOrigin(makeRequest('POST', referrer), env), null);
});

test('refund assertions are short lived, sandbox scoped and school-bound', () => {
  const secret = 'fixture-finance-key-with-32-bytes-000';
  const refundEnv = { ...configured, NEX_COINS_SANDBOX_REFUNDS: 'true', NEX_COINS_FINANCE_SIGNING_SECRET: secret };
  assert.equal(nexCoinsSandboxRefunds({ ...refundEnv, NEX_COINS_ENVIRONMENT: 'PRODUCTION' }), null);
  assert.equal(nexCoinsSandboxRefunds({ ...refundEnv, NEX_COINS_SANDBOX_REFUNDS: 'false' }), null);
  const finance = nexCoinsSandboxRefunds(refundEnv);
  const rollout = nexCoinsRollout(refundEnv);
  const claims = { iss: 'nexsyrus-superadmin-sandbox', aud: 'schoolims-nex-coins-refunds-sandbox', clusterId: 'fixture',
    actorId: randomUUID(), action: 'approve', schoolId: '17', reason: 'Sandbox fixture', iat: 1000, exp: 31_000 };
  const header = (overrides = {}) => `NexFinance ${signScopedToken({ ...claims, ...overrides }, secret, 'nex-coins-finance-v1')}`;
  assert.equal(readFinanceCommand(header(), finance, rollout, 2000).actorId, claims.actorId);
  assert.throws(() => readFinanceCommand(header(), finance, rollout, 31_001), /Invalid sandbox finance/);
  assert.throws(() => readFinanceCommand(header({ schoolId: '18' }), finance, rollout, 2000), /unavailable for this school/);
  assert.throws(() => readFinanceCommand(header({ clusterId: 'production' }), finance, rollout, 2000), /Invalid sandbox finance/);
  assert.throws(() => readFinanceCommand(header({ aud: 'anything-else' }), finance, rollout, 2000), /Invalid sandbox finance/);
});

test('partial refunds allocate the original tax without accumulating rounding error', () => {
  const first = refundTaxPaise(333n, 60n, 0n, 0n, 111n);
  const second = refundTaxPaise(333n, 60n, 111n, first, 111n);
  const last = refundTaxPaise(333n, 60n, 222n, first + second, 111n);
  assert.equal(first + second + last, 60n);
});

test('disabled mounts terminate before request parsing or persistence', async (t) => {
  const previous = process.env.NEX_COINS_ENABLED;
  process.env.NEX_COINS_ENABLED = 'false';
  t.after(() => { if (previous === undefined) delete process.env.NEX_COINS_ENABLED; else process.env.NEX_COINS_ENABLED = previous; });
  const app = express();
  for (const path of [NEX_COINS_ADMIN_PATH, NEX_COINS_WEBHOOK_PATH, NEX_COINS_FINANCE_PATH]) app.use(path, requireNexCoinsRollout, () => assert.fail('disabled route ran'));
  app.get('/unrelated', (_req, res) => res.send('existing route'));
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of [NEX_COINS_ADMIN_PATH, NEX_COINS_WEBHOOK_PATH, NEX_COINS_FINANCE_PATH]) {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken' });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 'NEX_COINS_DISABLED');
  }
  assert.equal(await (await fetch(`${base}/unrelated`)).text(), 'existing route');
});

test('quotes are exact and signed for one buyer, cluster, school and origin', () => {
  const buyer = identity('17');
  const result = createQuote(buyer, policy, { principalPaise: '10003' });
  assert.equal(result.taxPaise, '1801');
  assert.equal(result.totalPaise, '11804');
  assert.equal(readQuote(result.token, buyer, policy).principalPaise, '10003');
  assert.throws(() => readQuote(result.token, { ...buyer, schoolId: '18' }, policy), /Select and review/);
  assert.throws(() => readQuote(`A${result.token}`, buyer, policy), /Select and review/);
  assert.throws(() => createQuote(buyer, policy, { packageId: '10001' }), /available/);
  assert.equal(createQuote(buyer, policy, { packageId: '10000' }).totalPaise, '11800');
});

test('PhonePe notifications are verification hints and hosted URLs are restricted', () => {
  const env = { NEX_COINS_PHONEPE_WEBHOOK_USERNAME: 'fixture', NEX_COINS_PHONEPE_WEBHOOK_PASSWORD: 'fixture-password' };
  const raw = Buffer.from(JSON.stringify({ event: 'checkout.order.completed', payload: { merchantOrderId: `NXC_${'a'.repeat(32)}`, amount: 1 } }));
  const header = createHash('sha256').update('fixture:fixture-password').digest('hex');
  assert.throws(() => callbackEvent(raw, 'wrong', env), /verification failed/);
  assert.equal(callbackEvent(raw, header, env).kind, 'checkout.order.completed');
  assert.equal(safeCheckoutUrl('https://mercury-uat.phonepe.com@other.test/'), null);
  assert.equal(safeCheckoutUrl('https://other.test/'), null);
  assert.equal(safeCheckoutUrl('https://mercury-uat.phonepe.com/checkout'), 'https://mercury-uat.phonepe.com/checkout');
  assert.equal(verifiedState({ total_paise: '100', provider_order_id: 'P1' }, { orderId: 'P1', amount: 1, state: 'COMPLETED' }).state, 'review');
});

test('sandbox gateway sends integer paise and reuses authorization for status', async () => {
  const calls = [];
  const merchantId = `NXC_${'a'.repeat(32)}`;
  const provider = createSandboxProvider({
    NEX_COINS_PHONEPE_CLIENT_ID: 'fixture', NEX_COINS_PHONEPE_CLIENT_SECRET: 'sandbox-fixture', NEX_COINS_PHONEPE_CLIENT_VERSION: '1',
  }, async (url, options) => {
    calls.push([url, options]);
    if (url.endsWith('oauth/token')) return Response.json({ access_token: 't', expires_at: Math.floor(Date.now() / 1000) + 120 });
    if (url.endsWith('/pay')) return Response.json({ orderId: 'P1', redirectUrl: 'https://mercury-uat.phonepe.com/checkout' });
    return Response.json({ orderId: 'P1', amount: 11800, state: 'PENDING' });
  });
  await provider.create({ merchant_order_id: merchantId, total_paise: '11800' }, 'https://school.example.test/admin/nex-coins');
  await provider.status(merchantId);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([url]) => new URL(url).host === 'api-preprod.phonepe.com'));
  assert.equal(JSON.parse(calls[1][1].body).amount, 11800);
  assert.equal(calls[2][1].headers.Authorization, 'O-Bearer t');
  assert.ok(calls[2][0].includes(`/order/${merchantId}/status`));
  const merchantRefundId = `NXRF_${'b'.repeat(32)}`;
  await provider.refund({ merchant_order_id: merchantId, merchant_refund_id: merchantRefundId, amount_paise: '393' });
  await provider.refundStatus(merchantRefundId);
  assert.deepEqual(JSON.parse(calls[3][1].body), { originalMerchantOrderId: merchantId, merchantRefundId, amount: 393 });
  assert.ok(calls[4][0].endsWith(`/refund/${merchantRefundId}/status`));
});

const socket = process.env.NEX_COINS_TEST_SOCKET;
test('isolated PostgreSQL verifies crediting, concurrency, tenant isolation and expiry', { skip: !socket }, async (t) => {
  assert.match(socket, /^\/tmp\/nex-coins-test\.[\w]+$/);
  const dbOptions = { host: socket, port: 54491, database: 'nex_coins_test', prepare: false, onnotice: () => {} };
  const admin = postgres({ ...dbOptions, username: 'nex_coins_owner' });
  const db = postgres({ ...dbOptions, username: 'nex_coins_test' });
  t.after(async () => Promise.all([admin.end(), db.end()]));
  await admin.unsafe('CREATE TABLE public.schools (id integer PRIMARY KEY); INSERT INTO public.schools VALUES (17), (21)');
  const migration = await readFile(new URL('../migrations/20261208_nex_coins_wallet.sql', import.meta.url), 'utf8');
  await admin.unsafe(migration);
  await admin.unsafe(migration);
  await admin.unsafe('CREATE ROLE nex_coins_test LOGIN IN ROLE nex_coins_runtime');

  const store = createNexCoinsStore(db, 'fixture');
  const buyer = identity('17');
  const issue = async (buyerIdentity = buyer) => {
    const quote = readQuote(createQuote(buyerIdentity, policy, { packageId: '10000' }).token, buyerIdentity, policy);
    let created = 0;
    const provider = { create: async (order, redirect) => {
      created += 1;
      assert.equal(new URL(redirect).origin, buyerIdentity.origin);
      return { orderId: `P_${order.id}`, redirectUrl: 'https://mercury-uat.phonepe.com/checkout' };
    } };
    const [left, right] = await Promise.all([store.beginOrder(buyerIdentity, quote, policy, provider), store.beginOrder(buyerIdentity, quote, policy, provider)]);
    assert.equal(left.id, right.id);
    assert.equal(created, 1);
    assert.equal(left.checkoutUrl || right.checkoutUrl, 'https://mercury-uat.phonepe.com/checkout');
    const [record] = await admin`SELECT * FROM nex_credits.orders WHERE id = ${left.id}`;
    return record;
  };
  const status = (row, amount = 11800) => ({
    state: 'COMPLETED', amount, orderId: row.provider_order_id,
    paymentDetails: [{ amount, transactionId: `TX_${row.id}`, state: 'COMPLETED' }],
  });

  const first = await issue();
  await store.recordEvent({ merchantOrderId: first.merchant_order_id, kind: 'checkout.order.completed', digest: 'a'.repeat(64) });
  await store.recordEvent({ merchantOrderId: first.merchant_order_id, kind: 'checkout.order.completed', digest: 'a'.repeat(64) });
  assert.equal((await store.overview('17')).balanceUnits, '0');
  assert.equal((await admin`SELECT * FROM nex_credits.payment_events`).length, 1);
  assert.equal((await store.order('17', first.id)).checkoutUrl, null);
  assert.equal((await store.order('17', first.id)).canResume, true);
  assert.equal(await store.order('21', first.id), null);
  assert.equal((await db`SELECT * FROM nex_credits.wallets`).length, 0);
  await assert.rejects(db`UPDATE nex_credits.ledger SET reason = 'tamper'`, /permission denied/);
  await Promise.all([store.reconcile(first, status(first)), store.reconcile(first, status(first))]);
  assert.equal((await store.overview('17')).balanceUnits, '1000000');
  assert.equal((await store.overview('17')).activity.length, 1);
  const second = await issue();
  await store.reconcile(second, status(second));
  assert.equal((await store.overview('17')).balanceUnits, '2000000');

  assert.equal((await store.debitUsage('17', 'whatsapp', 'message-a', 1_100_000n)).posted, true);
  assert.equal((await store.debitUsage('17', 'whatsapp', 'message-a', 1_100_000n)).posted, false);
  const lots = await admin`SELECT order_id, remaining_units FROM nex_credits.credit_lots ORDER BY expires_at`;
  assert.deepEqual(lots.map((lot) => [lot.order_id, lot.remaining_units]), [[first.id, '0'], [second.id, '900000']]);
  const competing = await Promise.allSettled([
    store.debitUsage('17', 'whatsapp', 'message-b', 600_000n), store.debitUsage('17', 'sms', 'message-c', 600_000n),
  ]);
  assert.equal(competing.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await store.overview('17')).balanceUnits, '300000');
  assert.equal((await store.reverseUsage('17', 'whatsapp', 'message-a')).posted, true);
  assert.equal((await store.reverseUsage('17', 'whatsapp', 'message-a')).posted, false);
  await admin`UPDATE nex_credits.credit_lots SET issued_at = now() - interval '12 months', expires_at = now() - interval '1 second' WHERE order_id = ${first.id}`;
  assert.equal((await store.overview('17')).balanceUnits, '400000');
  await store.expireLots();
  await store.expireLots();
  assert.equal((await store.overview('17')).activity.filter((row) => row.kind === 'expiry').length, 1);
  const message = { id: randomUUID(), school_id: 17 };
  await assert.rejects(admin.begin(async (tx) => {
    await postSandboxWhatsAppDebit(tx, 'fixture', message, 3000);
    throw new Error('simulated outbox update failure');
  }), /simulated outbox update failure/);
  assert.equal((await store.overview('17')).balanceUnits, '400000');
  await admin.begin((tx) => postSandboxWhatsAppDebit(tx, 'fixture', message, 3000));
  assert.equal((await store.overview('17')).balanceUnits, '397000');
  await admin.begin((tx) => reverseSandboxWhatsAppDebit(tx, 'fixture', message));
  const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const statement = await store.statement('17', `${month.find((part) => part.type === 'year').value}-${month.find((part) => part.type === 'month').value}`);
  assert.ok(statement.some((row) => row.kind === 'reversal' && row.units === '3000'));
  assert.equal((await store.overview('17')).balanceUnits, '400000');

  const mismatched = await issue(identity('21'));
  await store.reconcile(mismatched, status(mismatched, 10));
  assert.equal((await store.order('21', mismatched.id)).state, 'review');
  assert.equal((await store.overview('21')).balanceUnits, '0');

  const refundMigration = await readFile(new URL('../migrations/20261208_nex_coins_wallet_refunds.sql', import.meta.url), 'utf8');
  await admin.unsafe(refundMigration);
  await admin.unsafe(refundMigration);
  const refunds = createRefundStore(db, 'fixture');
  const requester = randomUUID();
  const approver = randomUUID();
  const request = { id: randomUUID(), orderId: second.id, principalPaise: '333', reason: 'Synthetic partial refund' };
  await assert.rejects(refunds.request('21', requester, request), /order was not found/);
  await assert.rejects(refunds.request('17', requester, { ...request, id: randomUUID(), orderId: first.id }), /unexpired credits/);
  assert.equal((await refunds.request('17', requester, request)).state, 'requested');
  assert.equal((await refunds.request('17', requester, request)).id, request.id);
  const approval = { id: request.id, action: 'approve', reason: 'Verified unused fixture credits' };
  await assert.rejects(refunds.review('17', requester, approval), /different authorized operator/);
  assert.equal((await refunds.review('17', approver, approval)).amountPaise, '393');
  assert.equal((await refunds.review('17', approver, approval)).state, 'queued');
  assert.equal((await store.overview('17')).balanceUnits, '366700');
  const claims = await Promise.all([refunds.claim(), refunds.claim()]);
  const [processing] = claims.flat();
  assert.equal(claims.flat().length, 1);
  assert.equal(processing.submit, true);
  const response = {
    merchantRefundId: processing.merchant_refund_id, originalMerchantOrderId: second.merchant_order_id,
    refundId: `provider_${request.id}`, amount: 393, state: 'COMPLETED',
  };
  await refunds.submitted(processing, { ...response, state: 'PENDING' });
  await refunds.reconcile(processing, { ...response, amount: 1 });
  assert.equal((await refunds.list('17'))[0].state, 'review');
  assert.equal((await store.overview('17')).balanceUnits, '366700');
  const webhook = { merchantRefundId: processing.merchant_refund_id, digest: 'd'.repeat(64), kind: 'pg.refund.completed' };
  await refunds.recordProviderEvent(webhook);
  await refunds.recordProviderEvent(webhook);
  const [reverify] = await refunds.claim();
  assert.equal(reverify.submit, false);
  await Promise.all([refunds.reconcile(processing, response), refunds.reconcile(processing, response)]);
  assert.equal((await refunds.list('17'))[0].state, 'completed');
  assert.equal((await refunds.list('21')).length, 0);
  assert.equal((await store.overview('17')).balanceUnits, '366700');
  assert.equal((await admin`SELECT * FROM nex_credits.refund_audit WHERE refund_id = ${request.id} AND event_kind = 'provider_event'`).length, 1);

  const failing = { ...request, id: randomUUID(), principalPaise: '700' };
  await refunds.request('17', requester, failing);
  await refunds.review('17', approver, { ...approval, id: failing.id });
  const [failed] = await refunds.claim();
  assert.equal((await store.overview('17')).balanceUnits, '296700');
  await refunds.reconcile(failed, {
    originalMerchantOrderId: second.merchant_order_id, refundId: `provider_${failing.id}`,
    amount: Number(failed.amount_paise), state: 'FAILED',
  });
  assert.equal((await store.overview('17')).balanceUnits, '366700');
  assert.equal((await refunds.list('17')).find((item) => item.id === failing.id).state, 'failed');
  await assert.rejects(db`DELETE FROM nex_credits.refund_audit WHERE refund_id = ${request.id}`, /permission denied/);
});
