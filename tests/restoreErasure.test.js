import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readPurgeManifest } from '../scripts/verify_restore_erasure.mjs';

const sourceFingerprint = 'a'.repeat(64);
const cutoff = '2025-12-07T00:00:00Z';
const entry = { schoolId: 5, studentId: 'a35d3388-e7b0-4f50-bf79-be8de9d56f11' };
const manifest = {
  version: 1,
  sourceFingerprint,
  capturedAt: '2025-12-07T06:00:00.000Z',
  entryCount: 1,
  entries: [entry],
};

function read(value, options) {
  const bytes = Buffer.from(JSON.stringify(value));
  return readPurgeManifest(bytes, {
    expectedDigest: createHash('sha256').update(bytes).digest('hex'),
    sourceFingerprint,
    requiredThrough: cutoff,
    ...options,
  });
}

test('accepts current evidence scoped to the authoritative source, including a verified zero count', () => {
  assert.deepEqual(read(manifest), manifest);
  assert.deepEqual(read({ ...manifest, entryCount: 0, entries: [] }).entries, []);
});

test('rejects stale, unverified, wrong-source, and malformed evidence', () => {
  assert.throws(() => read(manifest, { expectedDigest: 'b'.repeat(64) }), /SHA-256/);
  assert.throws(() => read(manifest, { sourceFingerprint: 'b'.repeat(64) }), /source database/);
  assert.throws(() => read(manifest, { requiredThrough: '2025-12-07T07:00:00Z' }), /cutoff/);
  assert.throws(() => read({ ...manifest, capturedAt: '2025-02-30T00:00:00Z' }), /valid UTC timestamp/);
  assert.throws(() => read({ ...manifest, entries: [] }), /entry count/);
  assert.throws(() => read({ ...manifest, entries: [{ ...entry, studentId: null }] }), /invalid school or student/);
  assert.throws(() => read({ ...manifest, entryCount: 2, entries: [entry, entry] }), /duplicate/);
});

test('the digest covers exact file bytes and verified bytes must parse as JSON', () => {
  const bytes = Buffer.from('{');
  const expectedDigest = createHash('sha256').update(bytes).digest('hex');
  assert.throws(() => readPurgeManifest(bytes, { expectedDigest }), /not valid JSON/);
  const changed = Buffer.from('{\n');
  assert.throws(() => readPurgeManifest(changed, { expectedDigest }), /SHA-256/);
});
