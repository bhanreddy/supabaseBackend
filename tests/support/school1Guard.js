/**
 * Test Harness Guard: School 1 Scope Enforcer
 * FAILS CLOSED if school_id is missing, ambiguous, or anything other than 1.
 */
export function assertSchool1Scope(context) {
  if (!context) {
    throw new Error('CRITICAL TEST HARNESS VIOLATION: Execution attempted without context.');
  }

  const rawSchoolId = context.school_id ?? context.schoolId;
  const numericSchoolId = Number(rawSchoolId);

  if (numericSchoolId !== 1 || String(rawSchoolId) !== '1') {
    throw new Error(
      `CRITICAL TEST HARNESS VIOLATION: Execution attempted outside school_id === 1. Disallowed target: ${rawSchoolId}`
    );
  }
}

/**
 * Validate that a SQL query or synthetic record is tagged with school_id = 1 and testRunId.
 */
export function assertSyntheticSchool1Record(record, testRunId) {
  assertSchool1Scope(record);
  if (!record.test_run_id || record.test_run_id !== testRunId) {
    throw new Error(
      `CRITICAL TEST HARNESS VIOLATION: Record is missing or has mismatched testRunId. Expected: ${testRunId}, Found: ${record.test_run_id}`
    );
  }
}
