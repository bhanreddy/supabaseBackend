import test from 'node:test';
import assert from 'node:assert/strict';
import { rollbackCandidates } from '../services/avatarMigrationManifest.js';

test('rollback includes an intent when a crash prevents the committed status from being recorded', () => {
  const intent = { status: 'copy-intent', schoolId: 12, personId: 'person', previous: 'supabase', next: 'r2', checksum: 'sha' };
  assert.deepEqual(rollbackCandidates([intent, { ...intent, status: 'failed' }]), [intent]);
  // The caller still requires the database URL and original checksum to match.
  assert.deepEqual(rollbackCandidates([{ status: 'unsupported-reference', schoolId: 12, personId: 'person' }]), []);
});

test('rollback uses the latest known copy for each person and respects the school filter', () => {
  const first = { status: 'copy-intent', schoolId: 12, personId: 'person', next: 'first' };
  const last = { ...first, status: 'migrated', next: 'latest' };
  const other = { ...last, schoolId: 13 };
  assert.deepEqual(rollbackCandidates([first, last, other], '12'), [last]);
  assert.deepEqual(rollbackCandidates([first, last, other]), [last, other]);
});
