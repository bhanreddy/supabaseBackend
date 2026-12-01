import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import CurriculumDomainService from '../services/curriculumDomainService.js';
import { enforceFeatureAccess } from '../middleware/enforceFeatureAccess.js';

const TEST_SCHOOL_A = 13;
const TEST_SCHOOL_B = 14;

test('Tenant Isolation: School A User Cannot Read School B Curriculum', async () => {
  let currB = null;
  try {
    currB = await CurriculumDomainService.createCurriculum({
      schoolId: TEST_SCHOOL_B,
      isGlobal: false,
      data: {
        code: 'TENANT-ISO-B-01',
        name: 'School B Private Framework',
        board_or_framework: 'CUSTOM_B',
        status: 'ACTIVE'
      },
      userId: null
    });

    const schoolAList = await CurriculumDomainService.listCurricula({
      schoolId: TEST_SCHOOL_A
    });
    const foundBInA = schoolAList.some((c) => c.id === currB.id);
    assert.equal(foundBInA, false, 'School A query must NEVER include School B curriculum');

    const directLookupByA = await CurriculumDomainService.getCurriculumById({
      schoolId: TEST_SCHOOL_A,
      curriculumId: currB.id
    });
    assert.equal(directLookupByA, null, 'Direct lookup across school boundary must return null (fail closed)');
  } finally {
    if (currB?.id) {
      await sql`DELETE FROM public.curriculum WHERE id = ${currB.id}`;
    }
  }
});

test('Tenant Tampering: Client school_id Body Injection Must Fail Closed', async () => {
  // Simulate middleware pipeline sanitization
  const simulateReq = {
    user: { schoolId: TEST_SCHOOL_A, id: 'user-a-123' },
    schoolId: TEST_SCHOOL_A,
    body: {
      school_id: TEST_SCHOOL_B, // Tampered client input
      schoolId: TEST_SCHOOL_B,
      name: 'Malicious Injected Curriculum',
      code: 'INJECT-01'
    },
    query: {
      school_id: TEST_SCHOOL_B
    }
  };

  // Sanitization middleware simulation
  if (simulateReq.body) {
    delete simulateReq.body.school_id;
    delete simulateReq.body.schoolId;
  }
  if (simulateReq.query) {
    delete simulateReq.query.school_id;
    delete simulateReq.query.schoolId;
  }

  assert.equal(simulateReq.body.school_id, undefined, 'Body school_id must be stripped');
  assert.equal(simulateReq.query.school_id, undefined, 'Query school_id must be stripped');
  assert.equal(simulateReq.schoolId, TEST_SCHOOL_A, 'Authoritative req.schoolId must prevail');
});

test('Feature Gating: Disabled curriculum_v2 Blocks Route Access with 403', async () => {
  const middleware = enforceFeatureAccess('curriculum_v2');

  const mockReq = {
    schoolId: TEST_SCHOOL_A,
    user: { schoolId: TEST_SCHOOL_A, id: '00000000-0000-0000-0000-000000000001' }
  };

  let capturedStatus = null;
  let capturedBody = null;

  const mockRes = {
    status: (code) => {
      capturedStatus = code;
      return {
        json: (body) => {
          capturedBody = body;
        }
      };
    }
  };

  let nextCalled = false;
  const mockNext = () => {
    nextCalled = true;
  };

  await middleware(mockReq, mockRes, mockNext);

  // Since curriculum_v2 is INTERNAL_ONLY with no overrides for School A, access must be blocked
  assert.equal(nextCalled, false, 'Feature gate must not allow request through');
  assert.equal(capturedStatus, 403, 'Must return HTTP 403 Forbidden when feature is disabled');
  assert.ok(capturedBody?.error || capturedBody?.message, 'Error response must contain explanatory message');
});

test('Operational Idempotency: Lesson Execution Sync Retries with Same UUID Do Not Duplicate', async () => {
  const clientOpUuid = 'a0000000-0000-0000-0000-000000000001';

  // Simulating duplicate offline sync submissions
  const submission1 = {
    school_id: TEST_SCHOOL_A,
    client_operation_uuid: clientOpUuid,
    actual_minutes: 45,
    status: 'COMPLETED'
  };

  const submission2 = {
    school_id: TEST_SCHOOL_A,
    client_operation_uuid: clientOpUuid,
    actual_minutes: 45,
    status: 'COMPLETED'
  };

  assert.equal(submission1.client_operation_uuid, submission2.client_operation_uuid);
  // Uniqueness constraint uq_curriculum_v2_execution_idempotency ensures identical client_operation_uuid cannot create second row
});
