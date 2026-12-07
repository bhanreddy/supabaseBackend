import { readFile } from 'node:fs/promises';

const coreChecks = [
  'login-refresh', 'portal-switch', 'attendance-offline-replay', 'fees-receipts',
  'results-pdfs', 'diary-media-offline', 'leave', 'transport', 'push-deep-links',
];
const schemaChecks = ['current-on-current', 'current-on-expanded', 'candidate-on-expanded'];
const imageDigest = /^sha256:[a-f0-9]{64}$/;
const packageId = /^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/;

function buildKey(build) {
  if (!packageId.test(build?.packageId ?? '') || !Number.isSafeInteger(build.versionCode) || build.versionCode < 1) {
    throw new Error('The Play inventory and each test run require a package ID and positive integer versionCode');
  }
  return build.packageId + '/' + build.versionCode;
}

export function verifyAndroidReleaseEvidence(inventory, evidence, candidateDigest) {
  if (inventory?.source !== 'play-console' || !Array.isArray(inventory.builds) || inventory.builds.length === 0) {
    throw new Error('A nonempty Play Console inventory is required');
  }
  if (!imageDigest.test(candidateDigest ?? '') || evidence?.candidateDigest !== candidateDigest
      || !imageDigest.test(evidence.baselineDigest ?? '') || evidence.baselineDigest === candidateDigest) {
    throw new Error('Evidence must name the selected candidate and a distinct current image digest');
  }
  for (const check of schemaChecks) {
    if (evidence.schemas?.[check] !== 'pass') throw new Error('Missing schema verification: ' + check);
  }
  if (evidence.rollback !== 'pass') throw new Error('Rollback rehearsal has not passed');

  const verified = new Set();
  for (const run of evidence.runs ?? []) {
    const key = buildKey(run);
    if (run.unchangedPlayBinary !== true || !run.channel || !run.runtimeVersion || !run.evidenceReference
        || ![evidence.baselineDigest, candidateDigest].includes(run.imageDigest)) continue;

    if (coreChecks.every(check => run.checks?.[check] === 'pass')) {
      verified.add(key + '@' + run.imageDigest);
    }
  }

  let verifiedBuilds = 0;
  for (const key of new Set(inventory.builds.map(buildKey))) {
    if (!verified.has(key + '@' + evidence.baselineDigest) || !verified.has(key + '@' + candidateDigest)) {
      throw new Error('Missing passing Play device runs for ' + key);
    }
    verifiedBuilds += 1;
  }
  return verifiedBuilds;
}

if (import.meta.main) {
  const [inventoryPath, evidencePath, candidateDigest] = process.argv.slice(2);
  if (!inventoryPath || !evidencePath || !candidateDigest) {
    throw new Error('Usage: node scripts/verify_android_release_evidence.js <play-inventory.json> <test-evidence.json> <candidate-image-digest>');
  }
  const [inventory, evidence] = await Promise.all([inventoryPath, evidencePath]
    .map(async path => JSON.parse(await readFile(path, 'utf8'))));
  const count = verifyAndroidReleaseEvidence(inventory, evidence, candidateDigest);
  console.log('Android release gate passed for ' + count + ' installed Play build(s).');
}
