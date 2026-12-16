import { integerAmount, NexCoinsError } from './checkout.js';
import { lockNexCoinsWallet, scopedNexCoinsTransaction } from './store.js';

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const providerId = /^[\w-]{1,128}$/;
const inFlight = ['queued', 'submitting', 'pending', 'review'];
const verifyWindowMs = 30 * 60 * 1000;

function serialize(row) {
  return {
    id: row.id, orderId: row.order_id, state: row.state,
    principalPaise: String(row.requested_principal_paise),
    taxPaise: row.approved_tax_paise === null ? null : String(row.approved_tax_paise),
    amountPaise: row.amount_paise === null ? null : String(row.amount_paise),
    createdAt: row.created_at, finalizedAt: row.finalized_at,
  };
}

export function refundTaxPaise(orderPrincipal, orderTax, priorPrincipal, priorTax, currentPrincipal) {
  return ((priorPrincipal + currentPrincipal) * orderTax + orderPrincipal / 2n) / orderPrincipal - priorTax;
}

function refundOutcome(refund, provider) {
  if (!provider || !providerId.test(provider.refundId ?? '')
      || (refund.provider_refund_id && provider.refundId !== refund.provider_refund_id)
      || (provider.merchantRefundId !== undefined && provider.merchantRefundId !== refund.merchant_refund_id)
      || provider.originalMerchantOrderId !== refund.merchant_order_id
      || integerAmount(provider.amount) !== BigInt(refund.amount_paise)) return 'review';
  if (provider.state === 'COMPLETED') return 'completed';
  if (provider.state === 'FAILED') return 'failed';
  if (provider.state === 'PENDING') return 'pending';
  return 'review';
}

export function createRefundStore(db, clusterId) {
  const run = (action) => scopedNexCoinsTransaction(db, clusterId, action);

  async function audit(tx, row, kind, actor = null, reason = null, eventKey = kind) {
    return tx`
      INSERT INTO nex_credits.refund_audit (cluster_id, wallet_id, refund_id, event_key, event_kind, actor_id, reason)
      VALUES (${clusterId}, ${row.wallet_id}, ${row.id}, ${eventKey}, ${kind}, ${actor}, ${reason})
      ON CONFLICT DO NOTHING RETURNING refund_id
    `;
  }

  function ledger(tx, row, lotId, kind, units, reason) {
    return tx`
      INSERT INTO nex_credits.ledger (cluster_id, wallet_id, lot_id, operation_key, kind, units, reason)
      VALUES (${clusterId}, ${row.wallet_id}, ${lotId}, ${`refund:${row.id}`}, ${kind}, ${units}, ${reason})
    `;
  }

  async function findRefund(tx, schoolId, id) {
    const [row] = await tx`
      SELECT r.* FROM nex_credits.refunds r JOIN nex_credits.wallets w ON w.id = r.wallet_id
      WHERE w.cluster_id = ${clusterId} AND w.school_id = ${schoolId} AND r.id = ${id}
    `;
    if (!row) throw new NexCoinsError(404, 'NEX_REFUND_MISSING', 'Refund request was not found.');
    return row;
  }

  return {
    list(schoolId) {
      return run(async (tx) => {
        const rows = await tx`
          SELECT r.* FROM nex_credits.refunds r JOIN nex_credits.wallets w ON w.id = r.wallet_id
          WHERE w.cluster_id = ${clusterId} AND w.school_id = ${schoolId}
          ORDER BY r.created_at DESC, r.id DESC LIMIT 50
        `;
        return rows.map(serialize);
      });
    },

    request(schoolId, actorId, { id, orderId, principalPaise, reason }) {
      const principal = integerAmount(principalPaise);
      if (!uuid.test(id ?? '') || !uuid.test(orderId ?? '') || principal === null || principal < 1n) {
        throw new NexCoinsError(422, 'INVALID_REFUND_REQUEST', 'Choose an order and a refund principal in whole paise.');
      }
      return run(async (tx) => {
        const [order] = await tx`
          SELECT o.* FROM nex_credits.orders o JOIN nex_credits.wallets w ON w.id = o.wallet_id
          WHERE w.cluster_id = ${clusterId} AND w.school_id = ${schoolId} AND o.id = ${orderId} AND o.state = 'completed'
        `;
        if (!order) throw new NexCoinsError(404, 'NEX_ORDER_MISSING', 'Completed top-up order was not found.');
        await lockNexCoinsWallet(tx, order.wallet_id);
        const [prior] = await tx`SELECT * FROM nex_credits.refunds WHERE id = ${id}`;
        if (prior) {
          if (prior.order_id !== orderId || prior.requested_by !== actorId || BigInt(prior.requested_principal_paise) !== principal) {
            throw new NexCoinsError(409, 'REFUND_REQUEST_CONFLICT', 'This refund reference already belongs to another request.');
          }
          return serialize(prior);
        }
        const [lot] = await tx`SELECT remaining_units, expires_at > clock_timestamp() AS available FROM nex_credits.credit_lots WHERE order_id = ${orderId}`;
        if (!lot?.available || principal * 100n > BigInt(lot.remaining_units)) {
          throw new NexCoinsError(409, 'REFUND_CREDITS_UNAVAILABLE', 'The order has insufficient unused, unexpired credits.');
        }
        const [row] = await tx`
          INSERT INTO nex_credits.refunds (id, cluster_id, wallet_id, order_id, requested_principal_paise, requested_by, merchant_refund_id)
          VALUES (${id}, ${clusterId}, ${order.wallet_id}, ${order.id}, ${principal}, ${actorId}, ${`NXRF_${id.replaceAll('-', '').toLowerCase()}`})
          RETURNING *
        `;
        await audit(tx, row, 'requested', actorId, reason);
        return serialize(row);
      });
    },

    review(schoolId, actorId, { id, action, reason }) {
      if (!uuid.test(id ?? '') || !['approve', 'decline', 'recheck'].includes(action)) throw new NexCoinsError(422, 'INVALID_REFUND_REVIEW', 'Choose a refund and a valid review action.');
      return run(async (tx) => {
        const found = await findRefund(tx, schoolId, id);
        await lockNexCoinsWallet(tx, found.wallet_id);
        const [row] = await tx`SELECT * FROM nex_credits.refunds WHERE id = ${id} FOR UPDATE`;
        if (action === 'recheck') {
          if (row.state !== 'review') throw new NexCoinsError(409, 'REFUND_RECHECK_UNAVAILABLE', 'Only refunds under review can be rechecked.');
          await tx`UPDATE nex_credits.refunds SET next_check_at = now() WHERE id = ${id}`;
          await audit(tx, row, 'review', actorId, reason, `operator-recheck:${actorId}`);
          return serialize(row);
        }
        if (row.requested_by === actorId) throw new NexCoinsError(403, 'SEPARATE_REFUND_APPROVER', 'A different authorized operator must review the refund.');
        if (row.reviewed_by === actorId && ((action === 'decline' && row.state === 'declined') || (action === 'approve' && row.approved_tax_paise !== null))) return serialize(row);
        if (row.state !== 'requested') throw new NexCoinsError(409, 'REFUND_ALREADY_REVIEWED', 'The refund request was already reviewed.');
        if (action === 'decline') {
          const [updated] = await tx`UPDATE nex_credits.refunds SET state = 'declined', reviewed_at = now(), reviewed_by = ${actorId} WHERE id = ${id} RETURNING *`;
          await audit(tx, row, 'declined', actorId, reason);
          return serialize(updated);
        }
        const [other] = await tx`SELECT id FROM nex_credits.refunds WHERE order_id = ${row.order_id} AND state IN ${tx(inFlight)}`;
        if (other) throw new NexCoinsError(409, 'REFUND_IN_PROGRESS', 'Another refund is being processed for this order.');
        const [lot] = await tx`SELECT id, remaining_units, expires_at > clock_timestamp() AS available FROM nex_credits.credit_lots WHERE order_id = ${row.order_id} FOR UPDATE`;
        const principal = BigInt(row.requested_principal_paise);
        if (!lot?.available || principal * 100n > BigInt(lot.remaining_units)) {
          throw new NexCoinsError(409, 'REFUND_CREDITS_UNAVAILABLE', 'The order has insufficient unused, unexpired credits.');
        }
        const [order] = await tx`SELECT principal_paise, tax_paise FROM nex_credits.orders WHERE id = ${row.order_id}`;
        const [prior] = await tx`
          SELECT COALESCE(sum(requested_principal_paise), 0)::text AS principal, COALESCE(sum(approved_tax_paise), 0)::text AS tax
          FROM nex_credits.refunds WHERE order_id = ${row.order_id} AND state = 'completed'
        `;
        if (BigInt(prior.principal) + principal > BigInt(order.principal_paise)) {
          throw new NexCoinsError(409, 'REFUND_ORDER_LIMIT', 'Refund exceeds the remaining payment principal.');
        }
        const tax = refundTaxPaise(BigInt(order.principal_paise), BigInt(order.tax_paise), BigInt(prior.principal), BigInt(prior.tax), principal);
        if (tax < 0n || BigInt(prior.tax) + tax > BigInt(order.tax_paise) || principal + tax < 100n) {
          throw new NexCoinsError(422, 'REFUND_AMOUNT_UNSUPPORTED', 'The refund amount cannot be submitted to PhonePe.');
        }
        await tx`UPDATE nex_credits.credit_lots SET remaining_units = remaining_units - ${principal * 100n} WHERE id = ${lot.id}`;
        await ledger(tx, row, lot.id, 'refund_hold', -principal * 100n, 'sandbox_refund_approved');
        const [updated] = await tx`
          UPDATE nex_credits.refunds SET state = 'queued', reviewed_by = ${actorId}, reviewed_at = now(),
            approved_tax_paise = ${tax}, next_check_at = now() WHERE id = ${id} RETURNING *
        `;
        await audit(tx, row, 'approved', actorId, reason);
        return serialize(updated);
      });
    },

    recordProviderEvent(event) {
      return run(async (tx) => {
        const [row] = await tx`SELECT * FROM nex_credits.refunds WHERE merchant_refund_id = ${event.merchantRefundId} AND cluster_id = ${clusterId} FOR UPDATE`;
        if (!row || row.approved_tax_paise === null) return;
        const recorded = await audit(tx, row, 'provider_event', null, event.kind, event.digest);
        if (recorded.length && ['submitting', 'pending', 'review'].includes(row.state)) {
          await tx`UPDATE nex_credits.refunds SET next_check_at = now() WHERE id = ${row.id}`;
        }
      });
    },

    claim(limit = 4) {
      return run((tx) => tx`
        WITH due AS (
          SELECT id, state AS previous_state FROM nex_credits.refunds WHERE cluster_id = ${clusterId}
            AND state IN ${tx(inFlight)} AND next_check_at <= now()
          ORDER BY next_check_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED
        )
        UPDATE nex_credits.refunds r SET state = CASE WHEN due.previous_state = 'queued' THEN 'submitting' ELSE r.state END,
          next_check_at = now() + interval '60 seconds'
        FROM due, nex_credits.orders o WHERE r.id = due.id AND o.id = r.order_id
        RETURNING r.*, o.merchant_order_id, due.previous_state = 'queued' AS submit
      `);
    },

    submitted(refund, response) {
      if (!providerId.test(response?.refundId ?? '') || response.state !== 'PENDING' || integerAmount(response.amount) !== BigInt(refund.amount_paise)) return;
      return run((tx) => tx`
        UPDATE nex_credits.refunds SET state = 'pending', provider_refund_id = ${response.refundId},
          next_check_at = LEAST(next_check_at, now() + interval '15 seconds')
        WHERE id = ${refund.id} AND state = 'submitting'
      `);
    },

    reconcile(refund, response) {
      return run(async (tx) => {
        await lockNexCoinsWallet(tx, refund.wallet_id);
        const [row] = await tx`
          SELECT r.*, o.merchant_order_id FROM nex_credits.refunds r JOIN nex_credits.orders o ON o.id = r.order_id
          WHERE r.id = ${refund.id} FOR UPDATE OF r
        `;
        if (!row || !['submitting', 'pending', 'review'].includes(row.state)) return;
        const overdue = Date.now() - new Date(row.reviewed_at).getTime() > verifyWindowMs;
        const outcome = response ? refundOutcome(row, response) : overdue ? 'review' : 'pending';
        const state = outcome === 'pending' && overdue ? 'review' : outcome;
        if (state === 'pending') return;
        if (state === 'review') {
          await tx`UPDATE nex_credits.refunds SET state = 'review', next_check_at = 'infinity' WHERE id = ${row.id}`;
          await audit(tx, row, 'review', null, 'refund_status_not_confirmed');
          return;
        }
        const [lot] = await tx`SELECT id, expires_at <= clock_timestamp() AS expired FROM nex_credits.credit_lots WHERE order_id = ${row.order_id} FOR UPDATE`;
        const units = BigInt(row.requested_principal_paise) * 100n;
        await ledger(tx, row, lot.id, 'refund_release', units, `sandbox_refund_${state}`);
        if (state === 'completed') {
          await ledger(tx, row, lot.id, 'refund', -units, 'sandbox_refund_verified');
        } else if (lot.expired) {
          await ledger(tx, row, lot.id, 'expiry', -units, 'refund_release_after_expiry');
        } else {
          await tx`UPDATE nex_credits.credit_lots SET remaining_units = remaining_units + ${units} WHERE id = ${lot.id}`;
        }
        await tx`
          UPDATE nex_credits.refunds SET state = ${state}, provider_refund_id = ${response.refundId},
            finalized_at = now(), next_check_at = 'infinity' WHERE id = ${row.id}
        `;
        await audit(tx, row, state);
      });
    },
  };
}
