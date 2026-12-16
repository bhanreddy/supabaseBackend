import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { checkoutSeconds, NexCoinsError, safeCheckoutUrl, verifiedState } from './checkout.js';
import { assertIsolatedTestDatabase } from '../../utils/testDatabaseGuard.js';

const availableOrderStates = ['preparing', 'pending', 'review'];
const usageKey = /^[a-z][\w:-]{3,138}$/;
const usageSources = new Set(['whatsapp', 'sms']);
let databasePromise;

export async function nexCoinsDatabase() {
  if (!process.env.NEX_COINS_DATABASE_URL) throw new Error('Nex Coins database is unavailable');
  if (!databasePromise) {
    assertIsolatedTestDatabase(process.env.NEX_COINS_DATABASE_URL);
    const databaseUrl = new URL(process.env.NEX_COINS_DATABASE_URL);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(databaseUrl.hostname);
    const db = postgres(databaseUrl.href, {
      max: 3, prepare: false, connect_timeout: 5, idle_timeout: 15, max_lifetime: 600,
      ...(local ? {} : { ssl: 'verify-full' }),
    });
    databasePromise = db`
      SELECT r.rolsuper OR r.rolbypassrls OR r.rolcreaterole AS privileged,
             pg_has_role(current_user, 'nex_coins_runtime', 'MEMBER') AS runtime
      FROM pg_roles r WHERE r.rolname = current_user
    `.then(([account]) => {
      if (!account?.runtime || account.privileged) throw new Error('Nex Coins database needs a restricted runtime login');
      return db;
    }).catch(async (error) => {
      await db.end({ timeout: 1 });
      databasePromise = undefined;
      throw error;
    });
  }
  return databasePromise;
}

export function scopedNexCoinsTransaction(db, clusterId, operation) {
  return db.begin(async (tx) => {
    await tx`SELECT set_config('nex_credits.cluster_id', ${clusterId}, true)`;
    await tx`SET LOCAL lock_timeout = '2s'`;
    await tx`SET LOCAL statement_timeout = '5s'`;
    return operation(tx);
  });
}

function publicOrder(row, includeCheckout = false) {
  const resumableUrl = row.state === 'pending' && new Date(row.expires_at).getTime() > Date.now()
    ? safeCheckoutUrl(row.checkout_url) : null;
  return {
    id: row.id, state: row.state, principalPaise: String(row.principal_paise),
    taxPaise: String(row.tax_paise), totalPaise: String(row.total_paise),
    createdAt: row.created_at, completedAt: row.completed_at, expiresAt: row.expires_at,
    canResume: Boolean(resumableUrl), checkoutUrl: includeCheckout ? resumableUrl : null,
  };
}

export async function lockNexCoinsWallet(tx, walletId) {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${walletId}, 459199::bigint))`;
}

export function createNexCoinsStore(db, clusterId, existingTransaction = null) {
  const run = (operation) => existingTransaction ? operation(existingTransaction) : scopedNexCoinsTransaction(db, clusterId, operation);

  return {
    overview(schoolId) {
      return run(async (tx) => {
        const [wallet] = await tx`SELECT id FROM nex_credits.wallets WHERE cluster_id = ${clusterId} AND school_id = ${schoolId}`;
        if (!wallet) return { balanceUnits: '0', nextExpiry: null, nextExpiryUnits: '0', monthSpendUnits: '0', orders: [], activity: [] };
        const [balance] = await tx`
          SELECT COALESCE(sum(remaining_units), 0)::text AS units, min(expires_at) AS "nextExpiry"
          FROM nex_credits.credit_lots WHERE wallet_id = ${wallet.id} AND remaining_units > 0 AND expires_at > now()
        `;
        const [expiring] = await tx`
          SELECT COALESCE(sum(remaining_units), 0)::text AS units FROM nex_credits.credit_lots
          WHERE wallet_id = ${wallet.id} AND expires_at = ${balance.nextExpiry}
        `;
        const orders = await tx`
          SELECT * FROM nex_credits.orders WHERE wallet_id = ${wallet.id} ORDER BY created_at DESC, id DESC LIMIT 20
        `;
        const activity = await tx`
          SELECT id, kind, units::text AS units, created_at AS "createdAt" FROM nex_credits.ledger
          WHERE wallet_id = ${wallet.id} ORDER BY created_at DESC, id DESC LIMIT 30
        `;
        const [month] = await tx`
          SELECT COALESCE(-sum(units), 0)::text AS units FROM nex_credits.ledger
          WHERE wallet_id = ${wallet.id} AND kind IN ('spend', 'reversal') AND created_at >=
            date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'
        `;
        return { balanceUnits: balance.units, nextExpiry: balance.nextExpiry, nextExpiryUnits: expiring.units,
          monthSpendUnits: month.units, orders: orders.map((row) => publicOrder(row)), activity };
      });
    },

    statement(schoolId, month) {
      return run(async (tx) => {
        const [wallet] = await tx`SELECT id FROM nex_credits.wallets WHERE cluster_id = ${clusterId} AND school_id = ${schoolId}`;
        if (!wallet) return [];
        const rows = await tx`
          SELECT id, created_at AS "createdAt", kind, units::text AS units FROM nex_credits.ledger
          WHERE wallet_id = ${wallet.id} AND created_at >= (${`${month}-01`}::date::timestamp AT TIME ZONE 'Asia/Kolkata')
            AND created_at < ((${`${month}-01`}::date + interval '1 month') AT TIME ZONE 'Asia/Kolkata')
          ORDER BY created_at, id LIMIT 10001
        `;
        if (rows.length > 10000) throw new NexCoinsError(422, 'STATEMENT_TOO_LARGE', 'This statement is too large for a direct download.');
        return rows;
      });
    },

    order(schoolId, id, includeCheckout = false) {
      return run(async (tx) => {
        const [order] = await tx`
          SELECT o.* FROM nex_credits.orders o JOIN nex_credits.wallets w ON w.id = o.wallet_id
          WHERE w.cluster_id = ${clusterId} AND w.school_id = ${schoolId} AND o.id = ${id}
        `;
        return order ? publicOrder(order, includeCheckout) : null;
      });
    },

    async beginOrder(identity, quote, policy, provider) {
      const { schoolId, buyerId, origin } = identity;
      const selection = await run(async (tx) => {
        await tx`INSERT INTO nex_credits.wallets (cluster_id, school_id) VALUES (${clusterId}, ${schoolId}) ON CONFLICT DO NOTHING`;
        const [wallet] = await tx`SELECT id FROM nex_credits.wallets WHERE cluster_id = ${clusterId} AND school_id = ${schoolId}`;
        await lockNexCoinsWallet(tx, wallet.id);
        const [sameQuote] = await tx`SELECT * FROM nex_credits.orders WHERE wallet_id = ${wallet.id} AND quote_id = ${quote.id}`;
        if (sameQuote) return { row: sameQuote, sameQuote: true };
        const amount = BigInt(quote.principalPaise);
        if (quote.expiresAt <= Date.now() || quote.pricingVersion !== policy.pricingVersion
            || amount < policy.minimum || amount > policy.maximum || (amount * policy.taxBps + 5000n) / 10_000n !== BigInt(quote.taxPaise)
            || (quote.packageId && !policy.packages.includes(amount))) {
          throw new NexCoinsError(409, 'QUOTE_EXPIRED', 'Review the top-up amount again.');
        }
        const [open] = await tx`
          SELECT * FROM nex_credits.orders WHERE wallet_id = ${wallet.id} AND state IN ${tx(availableOrderStates)}
        `;
        if (open) return { row: open };
        const merchantOrderId = `NXC_${randomUUID().replaceAll('-', '')}`;
        const [row] = await tx`
          INSERT INTO nex_credits.orders (cluster_id, wallet_id, buyer_id, quote_id, merchant_order_id,
            principal_paise, tax_paise, pricing_version, expires_at, next_check_at)
          VALUES (${clusterId}, ${wallet.id}, ${buyerId}, ${quote.id}, ${merchantOrderId}, ${quote.principalPaise},
            ${quote.taxPaise}, ${quote.pricingVersion}, now() + ${checkoutSeconds} * interval '1 second', now() + interval '30 seconds')
          RETURNING *
        `;
        return { row, create: true };
      });
      if (!selection.create) return publicOrder(selection.row, selection.sameQuote);
      const order = selection.row;
      const returnUrl = new URL('/admin/nex-coins', origin);
      returnUrl.searchParams.set('order', order.id);
      let result;
      try { result = await provider.create(order, returnUrl.href); } catch { return publicOrder(order); }
      const url = safeCheckoutUrl(result?.redirectUrl);
      if (!url || typeof result?.orderId !== 'string' || !/^[\w-]{1,128}$/.test(result.orderId)) return publicOrder(order);
      return run(async (tx) => {
        const [updated] = await tx`
          UPDATE nex_credits.orders SET provider_order_id = ${result.orderId}, checkout_url = ${url},
            state = 'pending', next_check_at = LEAST(next_check_at, now() + interval '15 seconds')
          WHERE id = ${order.id} AND state = 'preparing' AND provider_order_id IS NULL RETURNING *
        `;
        const [latest] = updated ? [updated] : await tx`SELECT * FROM nex_credits.orders WHERE id = ${order.id}`;
        return publicOrder(latest, true);
      });
    },

    recordEvent(event) {
      return run(async (tx) => {
        const [order] = await tx`SELECT * FROM nex_credits.orders WHERE merchant_order_id = ${event.merchantOrderId} FOR UPDATE`;
        if (!order) return;
        const [inserted] = await tx`
          INSERT INTO nex_credits.payment_events (cluster_id, wallet_id, order_id, event_kind, payload_digest)
          VALUES (${clusterId}, ${order.wallet_id}, ${order.id}, ${event.kind}, ${event.digest})
          ON CONFLICT DO NOTHING RETURNING order_id
        `;
        if (inserted && order.state !== 'completed') {
          await tx`UPDATE nex_credits.orders SET next_check_at = now() WHERE id = ${order.id}`;
        }
      });
    },

    claimOrders(limit = 8) {
      return run((tx) => tx`
        WITH due AS (
          SELECT id FROM nex_credits.orders
          WHERE next_check_at <= now() AND (state IN ('preparing', 'pending')
            OR (state IN ('expired', 'failed', 'review') AND next_check_at < 'infinity' AND EXISTS (
              SELECT 1 FROM nex_credits.payment_events e WHERE e.order_id = orders.id
            )))
          ORDER BY next_check_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED
        )
        UPDATE nex_credits.orders o SET next_check_at = now() + interval '60 seconds'
        FROM due WHERE o.id = due.id RETURNING o.*
      `);
    },

    async reconcile(order, result) {
      if (result === null && Date.now() < new Date(order.expires_at).getTime() + 600_000) return;
      return run(async (tx) => {
        await lockNexCoinsWallet(tx, order.wallet_id);
        const [current] = await tx`SELECT * FROM nex_credits.orders WHERE id = ${order.id} FOR UPDATE`;
        if (!current || current.state === 'completed') return;
        const outcome = result === null
          ? (current.provider_order_id ? { state: 'review', reason: 'provider_order_missing' } : { state: 'expired' })
          : verifiedState(current, result);
        if (outcome.state === 'pending') {
          if (Date.now() < new Date(current.expires_at).getTime() + 600_000) return;
          outcome.state = 'review';
          outcome.reason = 'provider_status_overdue';
        }
        if (outcome.state === 'completed') {
          const [duplicate] = await tx`
            SELECT id FROM nex_credits.orders WHERE id <> ${current.id} AND
              (provider_transaction_id = ${outcome.transactionId} OR provider_order_id = ${outcome.providerOrderId})
          `;
          if (duplicate) {
            outcome.state = 'review';
            outcome.reason = 'duplicate_provider_reference';
          } else {
            const [lot] = await tx`
              INSERT INTO nex_credits.credit_lots (cluster_id, wallet_id, order_id, issued_units, remaining_units, issued_at, expires_at)
              VALUES (${clusterId}, ${current.wallet_id}, ${current.id}, ${current.credit_units}, ${current.credit_units}, now(),
                ((now() AT TIME ZONE 'Asia/Kolkata') + interval '12 months') AT TIME ZONE 'Asia/Kolkata') RETURNING id
            `;
            await tx`
              INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
              VALUES (${clusterId}, ${current.wallet_id}, ${lot.id}, ${`order:${current.id}`}, 'top_up', ${current.credit_units}, 'phonepe_verified')
            `;
            await tx`
              UPDATE nex_credits.orders SET state = 'completed', provider_order_id = ${outcome.providerOrderId},
                provider_transaction_id = ${outcome.transactionId}, checkout_url = NULL, completed_at = now(), failure_code = NULL,
                next_check_at = 'infinity' WHERE id = ${current.id}
            `;
            return;
          }
        }
        // A late event for a closed order must not block a newer checkout.
        const state = outcome.state === 'review' && ['failed', 'expired'].includes(current.state) ? current.state : outcome.state;
        await tx`
          UPDATE nex_credits.orders SET state = ${state}, failure_code = ${outcome.reason ?? null},
            checkout_url = NULL, next_check_at = 'infinity' WHERE id = ${current.id}
        `;
      });
    },

    debitUsage(schoolId, source, reference, units) {
      if (!usageSources.has(source) || !usageKey.test(reference) || typeof units !== 'bigint' || units <= 0n) {
        throw new NexCoinsError(422, 'INVALID_USAGE', 'Invalid messaging usage.');
      }
      const key = `${source}:${reference}`;
      return run(async (tx) => {
        const [wallet] = await tx`SELECT id FROM nex_credits.wallets WHERE cluster_id = ${clusterId} AND school_id = ${schoolId}`;
        if (!wallet) throw new NexCoinsError(409, 'INSUFFICIENT_CREDITS', 'The wallet has insufficient credits.');
        await lockNexCoinsWallet(tx, wallet.id);
        const [prior] = await tx`
          SELECT -sum(units) AS units FROM nex_credits.ledger WHERE wallet_id = ${wallet.id} AND operation_key = ${key} AND kind = 'spend'
        `;
        if (prior.units !== null) {
          if (BigInt(prior.units) !== units) throw new NexCoinsError(409, 'USAGE_KEY_CONFLICT', 'The usage reference already has a different amount.');
          return { posted: false };
        }
        const lots = await tx`
          SELECT id, remaining_units FROM nex_credits.credit_lots
          WHERE wallet_id = ${wallet.id} AND remaining_units > 0 AND expires_at > clock_timestamp()
          ORDER BY expires_at, issued_at, id FOR UPDATE
        `;
        let unmet = units;
        for (const lot of lots) {
          if (unmet === 0n) break;
          const available = BigInt(lot.remaining_units);
          const take = available < unmet ? available : unmet;
          await tx`UPDATE nex_credits.credit_lots SET remaining_units = remaining_units - ${take} WHERE id = ${lot.id}`;
          await tx`
            INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
            VALUES (${clusterId}, ${wallet.id}, ${lot.id}, ${key}, 'spend', ${-take}, ${source})
          `;
          unmet -= take;
        }
        if (unmet > 0n) throw new NexCoinsError(409, 'INSUFFICIENT_CREDITS', 'The wallet has insufficient credits.');
        return { posted: true };
      });
    },

    reverseUsage(schoolId, source, reference) {
      if (!usageSources.has(source) || !usageKey.test(reference)) throw new NexCoinsError(422, 'INVALID_USAGE', 'Invalid messaging usage.');
      const key = `${source}:${reference}`;
      return run(async (tx) => {
        const [wallet] = await tx`SELECT id FROM nex_credits.wallets WHERE cluster_id = ${clusterId} AND school_id = ${schoolId}`;
        if (!wallet) return { posted: false };
        await lockNexCoinsWallet(tx, wallet.id);
        const debits = await tx`
          SELECT d.lot_id, -d.units AS units, l.expires_at <= clock_timestamp() AS expired
          FROM nex_credits.ledger d JOIN nex_credits.credit_lots l ON l.id = d.lot_id
          WHERE d.wallet_id = ${wallet.id} AND d.operation_key = ${key} AND d.kind = 'spend'
        `;
        let posted = false;
        for (const debit of debits) {
          const [reversal] = await tx`
            INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
            VALUES (${clusterId}, ${wallet.id}, ${debit.lot_id}, ${key}, 'reversal', ${debit.units}, 'non_billable_usage')
            ON CONFLICT DO NOTHING RETURNING id
          `;
          if (!reversal) continue;
          if (debit.expired) {
            await tx`
              INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
              VALUES (${clusterId}, ${wallet.id}, ${debit.lot_id}, ${key}, 'expiry', ${-BigInt(debit.units)}, 'reversal_after_expiry')
            `;
          } else {
            await tx`UPDATE nex_credits.credit_lots SET remaining_units = remaining_units + ${debit.units} WHERE id = ${debit.lot_id}`;
          }
          posted = true;
        }
        return { posted };
      });
    },

    async expireLots() {
      const wallets = await run((tx) => tx`
        SELECT DISTINCT wallet_id FROM nex_credits.credit_lots WHERE remaining_units > 0 AND expires_at <= now()
        ORDER BY wallet_id LIMIT 30
      `);
      for (const { wallet_id: walletId } of wallets) {
        await run(async (tx) => {
          await lockNexCoinsWallet(tx, walletId);
          const due = await tx`
            SELECT id, remaining_units FROM nex_credits.credit_lots
            WHERE wallet_id = ${walletId} AND remaining_units > 0 AND expires_at <= now() LIMIT 100 FOR UPDATE
          `;
          for (const lot of due) {
            await tx`UPDATE nex_credits.credit_lots SET remaining_units = 0 WHERE id = ${lot.id}`;
            await tx`
              INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
              VALUES (${clusterId}, ${walletId}, ${lot.id}, ${`expiry:${lot.id}`}, 'expiry', ${-BigInt(lot.remaining_units)}, 'purchase_lot_expired')
            `;
          }
        });
      }
    },
  };
}
