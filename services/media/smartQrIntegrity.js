import { createHash, createPublicKey, verify } from 'node:crypto';
import { GoogleAuth } from 'google-auth-library';
import { verifyAssertion, verifyAttestation } from 'node-app-attest';
import { decode } from 'cbor2';
import { z } from 'zod';
import { fail } from './contracts.js';
import { printHash } from './smartQrPrint.js';

const blocked = () =>
  fail(403, 'APP_VERIFICATION_FAILED', 'Verify the official SchoolIMS installation and scan again.');
const unavailable = () =>
  fail(503, 'DEVICE_UNSUPPORTED', 'This build cannot be verified. Contact your school.');
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/playintegrity'] });
const releases = z.strictObject({
  package: z.string().regex(/^[a-zA-Z0-9_.]+$/),
  versions: z.array(z.string().min(1)).nonempty(),
  certificates: z.array(z.string().min(43)).optional(),
  team: z.string().min(1).optional(),
});
export function release(env, school, platform) {
  try {
    const cfg = releases.parse(JSON.parse(env.SMARTQR_RELEASES)[String(school)][platform]);
    if (platform === 'ios' ? !cfg.team : !cfg.certificates?.length) throw unavailable();
    return cfg;
  } catch {
    throw unavailable();
  }
}
export function checkPlay(payload, cfg, hash, created) {
  const { requestDetails: r, appIntegrity: a, deviceIntegrity: d, accountDetails: account } = payload;
  const time = Number(r?.timestampMillis);
  if (
    !Number.isSafeInteger(time) ||
    time < created - 5000 ||
    time > Date.now() + 5000 ||
    Date.now() - time > 90000 ||
    r.requestPackageName !== cfg.package ||
    r.requestHash !== hash ||
    a?.appRecognitionVerdict !== 'PLAY_RECOGNIZED' ||
    a.packageName !== cfg.package ||
    !cfg.versions.includes(String(a.versionCode)) ||
    !a.certificateSha256Digest?.some((digest) => cfg.certificates.includes(digest)) ||
    !d?.deviceRecognitionVerdict?.includes('MEETS_DEVICE_INTEGRITY') ||
    account?.appLicensingVerdict !== 'LICENSED'
  )
    throw blocked();
}
const bytes = (s) => Buffer.from(z.base64().max(40000).parse(s), 'base64');
async function android(cfg, c, body, e) {
  const publicKey = createPublicKey({ format: 'der', type: 'spki', key: bytes(e.publicKey) });
  if (
    publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
    printHash(bytes(e.publicKey)) !== c.installation ||
    !verify('sha256', Buffer.from(body), publicKey, bytes(e.signature))
  )
    throw blocked();
  const hash = createHash('sha256').update(body).digest('base64url');
  const client = await auth.getClient();
  const response = await client.request({
    url: 'https://playintegrity.googleapis.com/v1/' + cfg.package + ':decodeIntegrityToken',
    method: 'POST',
    data: { integrityToken: z.string().min(1).max(40000).parse(e.token) },
    retry: false,
    timeout: 4500,
  });
  checkPlay(response.data.tokenPayloadExternal, cfg, hash, +new Date(c.created_at));
  return { publicKey: e.publicKey, counter: 0 };
}
function apple(cfg, c, body, e, key) {
  const identity = { bundleIdentifier: cfg.package, teamIdentifier: cfg.team };
  if (c.action === 'enrol') {
    if (key) throw blocked();
    const attested = verifyAttestation({
      ...identity,
      attestation: bytes(e.attestation),
      keyId: c.installation,
      challenge: body,
      allowDevelopmentEnvironment: false,
      authenticatorExtensions: {
        allowedValidationCategories: [4],
        allowedBundleVersions: cfg.versions,
        required: true,
      },
    });
    if (attested.environment !== 'production') throw blocked();
    return { publicKey: attested.publicKey, counter: 0 };
  }
  if (!key) throw blocked();
  const assertion = bytes(e.assertion);
  const { signCount } = verifyAssertion({
    ...identity,
    assertion,
    payload: body,
    publicKey: key.public_key,
    signCount: Number(key.counter),
  });
  const data = Buffer.from(decode(assertion).authenticatorData);
  const ext = decode(data.subarray(37));
  const get = (k) => (ext instanceof Map ? ext.get(k) : ext[k]);
  const category = Buffer.from(get('apple_validation_category_01'));
  if (
    category.length !== 4 ||
    category.readUInt32BE() !== 4 ||
    !cfg.versions.includes(get('apple_bundle_version_01'))
  )
    throw blocked();
  return { counter: signCount, publicKey: key.public_key };
}
export async function verifyApp(tx, c, body, e, env) {
  const cfg = release(env, c.school_id, c.platform);
  const [key] = await tx`SELECT * FROM smartqr_keys WHERE installation=${c.installation} FOR UPDATE`;
  if (key && (key.revoked || key.platform !== c.platform || key.app !== cfg.package)) throw blocked();
  let result, timer;
  try {
    result = await Promise.race([
      c.platform === 'android' ? android(cfg, c, body, e) : apple(cfg, c, body, e, key),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), 6000);
      }),
    ]);
  } catch {
    throw blocked();
  } finally {
    clearTimeout(timer);
  }
  if (key) {
    if (result.publicKey !== key.public_key || c.action === 'enrol') throw blocked();
    await tx`UPDATE smartqr_keys SET counter=${result.counter} WHERE installation=${c.installation}`;
  } else {
    if (c.action !== 'enrol') throw blocked();
    await tx`INSERT INTO smartqr_keys(installation,public_key,platform,app,registered_by,counter)
 VALUES(${c.installation},${result.publicKey},${c.platform},${cfg.package},${c.user_id},0)`;
  }
}
