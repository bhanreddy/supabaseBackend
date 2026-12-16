import { NexCoinsError, readScopedToken } from './checkout.js';

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const actions = new Set(['wallet', 'list', 'request', 'approve', 'decline', 'recheck']);
export const maximumFinanceTokenMs = 30_000;

export function readFinanceCommand(header, finance, rollout, now = Date.now()) {
  const match = typeof header === 'string' && header.match(/^NexFinance ([\w.-]+)$/);
  const claims = match ? readScopedToken(match[1], finance.secret, 'nex-coins-finance-v1') : null;
  if (!claims || claims.iss !== 'nexsyrus-superadmin-sandbox' || claims.aud !== 'schoolims-nex-coins-refunds-sandbox'
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || claims.iat > now + 5000 || claims.exp <= now || claims.exp <= claims.iat
      || claims.exp - claims.iat > maximumFinanceTokenMs || claims.clusterId !== rollout.clusterId || !uuid.test(claims.actorId ?? '')) {
    throw new NexCoinsError(401, 'INVALID_FINANCE_ASSERTION', 'Invalid sandbox finance authorization.');
  }
  if (!rollout.schoolIds.has(claims.schoolId)) throw new NexCoinsError(404, 'NEX_COINS_UNAVAILABLE', 'Nex Coins is unavailable for this school.');
  if (!actions.has(claims.action) || (!['wallet', 'list'].includes(claims.action) && (typeof claims.reason !== 'string'
      || claims.reason.trim().length < 4 || claims.reason.length > 240))) {
    throw new NexCoinsError(422, 'INVALID_FINANCE_COMMAND', 'Invalid refund command.');
  }
  return { ...claims, reason: typeof claims.reason === 'string' ? claims.reason.trim() : undefined };
}
