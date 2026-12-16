export const NEX_COINS_ADMIN_PATH = '/api/v1/admin/nex-coins';
export const NEX_COINS_WEBHOOK_PATH = '/api/v1/webhooks/phonepe/nex-coins';
export const NEX_COINS_FINANCE_PATH = '/api/v1/internal/nex-coins/finance';

export function nexCoinsSandboxRefunds(env = process.env) {
  const secret = env.NEX_COINS_FINANCE_SIGNING_SECRET;
  return nexCoinsRollout(env).enabled && env.NEX_COINS_SANDBOX_REFUNDS === 'true'
    && secret && Buffer.byteLength(secret) >= 32 ? { secret } : null;
}

export function nexCoinsRollout(env = process.env) {
  const entries = (env.NEX_COINS_SCHOOL_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  const schoolIds = entries.every((id) => /^[1-9]\d{0,8}$/.test(id)) ? new Set(entries) : new Set();
  const clusterId = env.NEX_COINS_CLUSTER_ID?.trim();
  const enabled = env.NEX_COINS_ENABLED === 'true'
    && env.NEX_COINS_ENVIRONMENT === 'SANDBOX'
    && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(clusterId ?? '')
    && schoolIds.size > 0;
  return { enabled, clusterId, schoolIds };
}

export function requireNexCoinsRollout(req, res, next) {
  if (!nexCoinsRollout().enabled) {
    return res.set('Cache-Control', 'no-store').status(404).json({ success: false, code: 'NEX_COINS_DISABLED' });
  }
  return next();
}

export function nexCoinsOrigin(req, env = process.env) {
  let origin = req.get('Origin');
  try {
    // Same-origin GETs may omit Origin. Mutations always need an explicit Origin.
    if (!origin && req.method === 'GET' && req.get('Sec-Fetch-Site') === 'same-origin') {
      origin = new URL(req.get('Referer')).origin;
    }
    if (!origin || !env.NEX_COINS_WEB_ORIGINS?.split(',').map((entry) => entry.trim()).includes(origin)) return null;
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin ? origin : null;
  } catch {
    return null;
  }
}
