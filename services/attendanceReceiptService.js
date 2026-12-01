import sql from '../db.js';

// Reconcile an interrupted submission without requiring the old phone's key.
// The same advisory lock as verification makes an expired/unrecorded result
// definitive: an earlier verification cannot still commit behind this read.
export async function readAttendanceReceipt(schoolId, staffId, idempotencyKey, challengeId) {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`staff-attendance:${schoolId}:${staffId}`}, 0))`;
    const [event] = await tx`SELECT e.action, e.event_timestamp, e.verification_status, e.challenge_id,
      c.attendance_date::text, a.status, a.check_in_time, a.check_out_time
      FROM staff_attendance_events e
      LEFT JOIN attendance_challenges c ON c.id=e.challenge_id AND c.school_id=e.school_id AND c.staff_id=e.staff_id
      LEFT JOIN staff_attendance a ON a.school_id=e.school_id AND a.staff_id=e.staff_id AND a.attendance_date=c.attendance_date AND a.deleted_at IS NULL
      WHERE e.school_id=${schoolId} AND e.staff_id=${staffId} AND e.idempotency_key=${idempotencyKey}
      LIMIT 1`;
    if (event && (!event.attendance_date || event.challenge_id !== challengeId)) return { state: 'pending' };
    if (event) return { state: 'confirmed', receipt: { success: true, action: event.action, attendanceDate: event.attendance_date,
      eventTimestamp: event.event_timestamp, verificationStatus: event.verification_status,
      summary: { status: event.status, checkInTime: event.check_in_time, checkOutTime: event.check_out_time } } };
    const [challenge] = await tx`SELECT expires_at FROM attendance_challenges
      WHERE id=${challengeId} AND school_id=${schoolId} AND staff_id=${staffId}`;
    return { state: !challenge || new Date(challenge.expires_at).getTime() <= Date.now() ? 'not_recorded' : 'pending' };
  });
}
