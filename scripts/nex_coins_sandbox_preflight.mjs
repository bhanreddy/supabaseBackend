import 'dotenv/config';
import { checkoutPolicy, createSandboxProvider } from '../services/nexCoins/checkout.js';

const env = process.env;
const options = new Set(process.argv.slice(2));
if ([...options].some((option) => option !== '--verify-phonepe-auth')) {
  console.error('Usage: node scripts/nex_coins_sandbox_preflight.mjs [--verify-phonepe-auth]');
  process.exit(2);
}

const sandbox = env.NEX_COINS_ENVIRONMENT === 'SANDBOX';
const phonePeCredentials = ['CLIENT_ID', 'CLIENT_SECRET', 'CLIENT_VERSION'].every((key) => Boolean(env[`NEX_COINS_PHONEPE_${key}`]));
const webhookCredentials = ['USERNAME', 'PASSWORD'].every((key) => Boolean(env[`NEX_COINS_PHONEPE_WEBHOOK_${key}`]));
const walletDatabase = Boolean(env.NEX_COINS_DATABASE_URL);
const checkoutConfigured = Boolean(checkoutPolicy(env));
const stagingOrigins = (env.NEX_COINS_WEB_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean);
const validWebOrigins = stagingOrigins.length > 0 && stagingOrigins.every((value) => {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; } catch { return false; }
});
const cluster = /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(env.NEX_COINS_CLUSTER_ID ?? '');
const reports = { sandbox, phonePeCredentials, webhookCredentials, walletDatabase, checkoutConfigured, validWebOrigins, cluster };
for (const [key, ready] of Object.entries(reports)) console.log(`${key} ${ready ? 'ready' : 'missing or invalid'}`);

let authenticated = !options.has('--verify-phonepe-auth');
if (!authenticated && sandbox && phonePeCredentials) {
  try {
    await createSandboxProvider(env).verifyCredentials();
    authenticated = true;
    console.log('PhonePe sandbox authorization verified');
  } catch {
    console.error('PhonePe sandbox authorization failed');
  }
} else if (!authenticated) {
  console.error('PhonePe sandbox authorization skipped because environment or credentials are missing');
}
process.exitCode = Object.values(reports).every(Boolean) && authenticated ? 0 : 1;
