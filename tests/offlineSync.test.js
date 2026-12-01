import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import sql from '../db.js';
import { assertSchool1Scope } from './support/school1Guard.js';
import { SyncChangeLogService } from '../services/syncChangeLogService.js';
import { SyncMutationService } from '../services/syncMutationService.js';

// MANDATORY TEST BOUNDARY: Exactly school_id === 1
const TEST_SCHOOL_ID = 1;
const TEST_RUN_ID = `test_sync_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

// Verify harness guard right at start
assertSchool1Scope({ school_id: TEST_SCHOOL_ID });

test('1. HARNESS GUARD: Enforces Strict school_id === 1 Boundary', async () => {
  // Positive control: School 1 context passes
  assert.doesNotThrow(() => assertSchool1Scope({ school_id: 1 }));
  assert.doesNotThrow(() => assertSchool1Scope({ schoolId: '1' }));

  // Negative controls: Any other tenant context fails closed immediately
  assert.throws(() => assertSchool1Scope({ school_id: 2 }), /CRITICAL TEST HARNESS VIOLATION/);
  assert.throws(() => assertSchool1Scope({ school_id: 12 }), /CRITICAL TEST HARNESS VIOLATION/);
  assert.throws(() => assertSchool1Scope({ school_id: null }), /CRITICAL TEST HARNESS VIOLATION/);
  assert.throws(() => assertSchool1Scope({}), /CRITICAL TEST HARNESS VIOLATION/);
});

test('2. IDEMPOTENCY: Duplicate Mutation Replay Preserves Single Write', async () => {
  // Query valid School 1 fixtures
  const [s1User] = await sql`SELECT id FROM users WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;
  const [s1Sec] = await sql`SELECT id FROM class_sections WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;
  assert.ok(s1User?.id, 'School 1 user must exist');
  assert.ok(s1Sec?.id, 'School 1 class section must exist');

  const idempotencyKey = `idem_test_${TEST_RUN_ID}_01`;
  const actorId = s1User.id;
  const deviceId = `dev_${TEST_RUN_ID}`;

  // First dispatch: Create a diary entry via sync mutation
  const mutation1 = {
    mutation_id: `mut_${TEST_RUN_ID}_01`,
    idempotency_key: idempotencyKey,
    entity_type: 'diary',
    entity_id: null,
    operation: 'INSERT',
    base_version: null,
    payload: {
      class_section_id: s1Sec.id,
      subject_id: null,
      entry_date: '2026-09-24',
      title: `Sync Test Entry ${TEST_RUN_ID}`,
      content: 'Offline first diary sync payload test',
      homework_due_date: '2026-09-25',
    },
  };

  const res1 = await SyncMutationService.processSingleMutation({
    schoolId: TEST_SCHOOL_ID,
    actorId,
    deviceId,
    mutation: mutation1,
  });

  assert.equal(res1.status, 'ACK', 'First mutation must be acknowledged');
  assert.equal(res1.replayed, false, 'First mutation must not be flagged as replayed');
  assert.ok(res1.server_id, 'Server ID must be returned');
  assert.ok(res1.cursor, 'Outbox cursor must be assigned');

  // Verify exactly 1 row in diary_entries for this test run
  const diaryRows = await sql`
    SELECT id, title, version, school_id
    FROM diary_entries
    WHERE school_id = ${TEST_SCHOOL_ID} AND id = ${res1.server_id}
  `;
  assert.equal(diaryRows.length, 1, 'Exactly one diary row must exist in School 1');
  assert.equal(diaryRows[0].school_id, 1, 'Diary row must belong to School 1');

  // Second dispatch: Exact same idempotency key and payload (simulate network retry)
  const res2 = await SyncMutationService.processSingleMutation({
    schoolId: TEST_SCHOOL_ID,
    actorId,
    deviceId,
    mutation: mutation1,
  });

  assert.equal(res2.status, 'ACK', 'Replay must return cached ACK');
  assert.equal(res2.replayed, true, 'Replay must be flagged as replayed');
  assert.equal(res2.server_id, res1.server_id, 'Server ID must match original commit');

  // Assert NO duplicate record was inserted
  const [countCheck] = await sql`
    SELECT count(*)::int as cnt
    FROM diary_entries
    WHERE school_id = ${TEST_SCHOOL_ID} AND title = ${mutation1.payload.title}
  `;
  assert.equal(countCheck.cnt, 1, 'No duplicate record created on replay');

  // Cleanup synthetic record
  await sql`DELETE FROM diary_entries WHERE school_id = ${TEST_SCHOOL_ID} AND id = ${res1.server_id}`;
  await sql`DELETE FROM mutation_idempotency WHERE school_id = ${TEST_SCHOOL_ID} AND idempotency_key = ${idempotencyKey}`;
  await sql`DELETE FROM sync_change_log WHERE school_id = ${TEST_SCHOOL_ID} AND entity_id = ${res1.server_id}`;
});

test('3. TAMPERING PROTECTION: Reused Idempotency Key with Altered Payload Rejected', async () => {
  const [s1User] = await sql`SELECT id FROM users WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;
  const [s1Sec] = await sql`SELECT id FROM class_sections WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;

  const idempotencyKey = `idem_test_${TEST_RUN_ID}_02`;
  const actorId = s1User.id;
  const deviceId = `dev_${TEST_RUN_ID}`;

  const originalMutation = {
    mutation_id: `mut_${TEST_RUN_ID}_02a`,
    idempotency_key: idempotencyKey,
    entity_type: 'diary',
    entity_id: null,
    operation: 'INSERT',
    payload: {
      class_section_id: s1Sec.id,
      entry_date: '2026-09-24',
      title: 'Original Title',
      content: 'Original content',
    },
  };

  const res1 = await SyncMutationService.processSingleMutation({
    schoolId: TEST_SCHOOL_ID,
    actorId,
    deviceId,
    mutation: originalMutation,
  });
  assert.equal(res1.status, 'ACK');

  // Tampered payload with SAME idempotency key
  const tamperedMutation = {
    mutation_id: `mut_${TEST_RUN_ID}_02b`,
    idempotency_key: idempotencyKey,
    entity_type: 'diary',
    entity_id: null,
    operation: 'INSERT',
    payload: {
      class_section_id: s1Sec.id,
      entry_date: '2026-09-24',
      title: 'TAMPERED TITLE',
      content: 'Tampered content',
    },
  };

  const res2 = await SyncMutationService.processSingleMutation({
    schoolId: TEST_SCHOOL_ID,
    actorId,
    deviceId,
    mutation: tamperedMutation,
  });

  assert.equal(res2.status, 'REJECTED', 'Tampered mutation must be rejected');
  assert.equal(res2.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'Must return payload mismatch code');

  // Cleanup
  await sql`DELETE FROM diary_entries WHERE school_id = ${TEST_SCHOOL_ID} AND id = ${res1.server_id}`;
  await sql`DELETE FROM mutation_idempotency WHERE school_id = ${TEST_SCHOOL_ID} AND idempotency_key = ${idempotencyKey}`;
  await sql`DELETE FROM sync_change_log WHERE school_id = ${TEST_SCHOOL_ID} AND entity_id = ${res1.server_id}`;
});

test('4. CONCURRENCY: Stale base_version Detects Conflict with 409', async () => {
  const [s1User] = await sql`SELECT id FROM users WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;
  const [s1Sec] = await sql`SELECT id FROM class_sections WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;

  const actorId = s1User.id;
  const deviceId = `dev_${TEST_RUN_ID}`;

  // 1. Seed a diary entry with version 1
  const [seed] = await sql`
    INSERT INTO diary_entries (
      school_id, class_section_id, entry_date, title, content, created_by, version
    ) VALUES (
      ${TEST_SCHOOL_ID}, ${s1Sec.id}, '2026-09-24', 'Concurrency Seed', 'Initial content', ${actorId}, 1
    )
    RETURNING id, version
  `;

  // 2. Simulate server update advancing version to 2
  await sql`
    UPDATE diary_entries
    SET content = 'Server modified content', updated_at = NOW()
    WHERE id = ${seed.id} AND school_id = ${TEST_SCHOOL_ID}
  `;

  // 3. Client pushes mutation referencing obsolete base_version: 1
  const conflictingMutation = {
    mutation_id: `mut_${TEST_RUN_ID}_conflict`,
    idempotency_key: `idem_conflict_${TEST_RUN_ID}`,
    entity_type: 'diary',
    entity_id: seed.id,
    operation: 'UPDATE',
    base_version: 1, // Stale! Server is now at version 2
    payload: {
      content: 'Client offline modification',
    },
  };

  const res = await SyncMutationService.processSingleMutation({
    schoolId: TEST_SCHOOL_ID,
    actorId,
    deviceId,
    mutation: conflictingMutation,
  });

  assert.equal(res.status, 'CONFLICT', 'Must signal CONFLICT status');
  assert.equal(res.code, 'VERSION_CONFLICT', 'Must return VERSION_CONFLICT code');
  assert.equal(res.base_version, 1, 'Must report client base_version');
  assert.ok(res.current_server_version > 1, 'Must report higher server version');

  // Cleanup
  await sql`DELETE FROM diary_entries WHERE school_id = ${TEST_SCHOOL_ID} AND id = ${seed.id}`;
  await sql`DELETE FROM mutation_idempotency WHERE school_id = ${TEST_SCHOOL_ID} AND idempotency_key = ${conflictingMutation.idempotency_key}`;
});

test('5. CHANGE STREAM: Monotonic Outbox Recording & Pull Stream', async () => {
  const [s1User] = await sql`SELECT id FROM users WHERE school_id = ${TEST_SCHOOL_ID} AND deleted_at IS NULL LIMIT 1`;
  const domain = `test_domain_${Date.now()}`;
  const actorId = s1User.id;

  // Seed two outbox entries in School 1 with timestamps in the past to clear commit buffer
  const [e1] = await sql`
    INSERT INTO sync_change_log (
      school_id, domain, entity_type, entity_id, operation, record_version, payload, actor_id, created_at
    ) VALUES (
      ${TEST_SCHOOL_ID}, ${domain}, 'student', 'stu-001', 'INSERT', 1, ${sql.json({ name: 'Student 1' })},
      ${actorId}, NOW() - INTERVAL '10 seconds'
    )
    RETURNING id
  `;

  const [e2] = await sql`
    INSERT INTO sync_change_log (
      school_id, domain, entity_type, entity_id, operation, record_version, payload, actor_id, created_at
    ) VALUES (
      ${TEST_SCHOOL_ID}, ${domain}, 'student', 'stu-002', 'INSERT', 1, ${sql.json({ name: 'Student 2' })},
      ${actorId}, NOW() - INTERVAL '8 seconds'
    )
    RETURNING id
  `;

  // Pull changes from cursor '0'
  const pullResult = await SyncChangeLogService.pullChanges({
    schoolId: TEST_SCHOOL_ID,
    domain,
    cursor: '0',
    limit: 10,
  });

  assert.ok(pullResult.changes.length >= 2, 'Must return at least the 2 seeded changes');
  const ids = pullResult.changes.map((c) => c.id);
  assert.ok(ids.includes(String(e1.id)), 'Stream must include entry 1');
  assert.ok(ids.includes(String(e2.id)), 'Stream must include entry 2');
  assert.ok(BigInt(pullResult.cursor) >= BigInt(e2.id), 'Cursor must advance past newest entry');

  // Cleanup
  await sql`DELETE FROM sync_change_log WHERE school_id = ${TEST_SCHOOL_ID} AND domain = ${domain}`;
});

test('6. CLEANUP & SCOPE AUDIT: Zero Cross-School Contamination', async () => {
  // Verify that NO records for this test run exist outside school_id === 1
  const [crossCheckIdem] = await sql`
    SELECT count(*)::int as cnt
    FROM mutation_idempotency
    WHERE school_id != 1 AND idempotency_key LIKE ${'%' + TEST_RUN_ID + '%'}
  `;
  assert.equal(crossCheckIdem.cnt, 0, 'No idempotency records may exist outside school_id === 1');

  const [crossCheckLog] = await sql`
    SELECT count(*)::int as cnt
    FROM sync_change_log
    WHERE school_id != 1 AND domain LIKE ${'%' + TEST_RUN_ID + '%'}
  `;
  assert.equal(crossCheckLog.cnt, 0, 'No change log records may exist outside school_id === 1');
});

test.after(async () => {
  await sql.end({ timeout: 5 });
});
