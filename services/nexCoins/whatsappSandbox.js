import { nexCoinsRollout } from './config.js';
import { createNexCoinsStore } from './store.js';

export function sandboxWhatsAppWallet(schoolId, mode, env = process.env) {
  if (env.NODE_ENV === 'production' || mode !== 'simulate' || env.NEX_COINS_WHATSAPP_SANDBOX_ENABLED !== 'true') return null;
  const rollout = nexCoinsRollout(env);
  return rollout.enabled && rollout.schoolIds.has(String(schoolId)) ? rollout.clusterId : null;
}

export function sandboxWhatsAppMessageWallet(message, mode, env = process.env) {
  if (env.NODE_ENV === 'production' || mode !== 'simulate') return null;
  return message?.rate_snapshot?.nexCoinsSandboxCluster ?? null;
}

export function postSandboxWhatsAppDebit(tx, clusterId, message, amount) {
  return createNexCoinsStore(null, clusterId, tx).debitUsage(message.school_id, 'whatsapp', `message:${message.id}`, BigInt(amount));
}

export function reverseSandboxWhatsAppDebit(tx, clusterId, message) {
  return createNexCoinsStore(null, clusterId, tx).reverseUsage(message.school_id, 'whatsapp', `message:${message.id}`);
}
