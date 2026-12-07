import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyAndroidReleaseEvidence } from '../scripts/verify_android_release_evidence.js';

test('release gate requires both unchanged-device runs for every supported Play build', () => {
  const build = { packageId: 'example.schoolims', versionCode: 42 };
  const inventory = { source: 'play-console', builds: [build] };
  const baselineDigest = 'sha256:' + 'a'.repeat(64);
  const candidateDigest = 'sha256:' + 'b'.repeat(64);
  const checks = Object.fromEntries([
    'login-refresh', 'portal-switch', 'attendance-offline-replay', 'fees-receipts', 'results-pdfs',
    'diary-media-offline', 'leave', 'transport', 'push-deep-links',
  ].map(check => [check, 'pass']));
  const runs = [baselineDigest, candidateDigest].map(imageDigest => ({
    ...build, channel: 'production', runtimeVersion: 'synthetic', unchangedPlayBinary: true,
    imageDigest, evidenceReference: 'synthetic-device-run', checks,
  }));
  const evidence = {
    baselineDigest, candidateDigest, runs, rollback: 'pass',
    schemas: { 'current-on-current': 'pass', 'current-on-expanded': 'pass', 'candidate-on-expanded': 'pass' },
  };

  assert.equal(verifyAndroidReleaseEvidence(inventory, evidence, candidateDigest), 1);
  assert.throws(() => verifyAndroidReleaseEvidence(inventory, { ...evidence, runs: runs.slice(1) }, candidateDigest),
    /Missing passing Play device runs/);
  assert.throws(() => verifyAndroidReleaseEvidence(
    { ...inventory, builds: [...inventory.builds, { ...build, versionCode: 41 }] }, evidence, candidateDigest),
    /version|example\.schoolims\/41/);
});
