export async function expireFluencyBodies(sql) {
  const [present] = await sql`SELECT to_regclass('public.fluency_sessions') AS name`;
  if (!present?.name) return { expired: 0 };
  const [lessons] = await sql`SELECT to_regclass('public.smartqr_lesson_sessions') AS name`;
  if (lessons?.name) {
    await sql`DELETE FROM smartqr_lesson_sessions WHERE id IN
      (SELECT id FROM smartqr_lesson_sessions WHERE expires_at<now() ORDER BY expires_at LIMIT 2000 FOR UPDATE SKIP LOCKED)`;
    await sql`DELETE FROM smartqr_lesson_progress WHERE ctid IN
      (SELECT ctid FROM smartqr_lesson_progress WHERE completed_at<=now()-interval '90 days' ORDER BY completed_at LIMIT 2000 FOR UPDATE SKIP LOCKED)`;
  }
  const [readings] = await sql`SELECT to_regclass('public.smartqr_readings') AS name`;
  if (readings?.name)
    await sql`DELETE FROM smartqr_readings WHERE id IN
    (SELECT id FROM smartqr_readings WHERE started_at < now()-interval '7 days' ORDER BY started_at LIMIT 500 FOR UPDATE SKIP LOCKED)`;
  // Purge expired result bodies in bounded batches, retaining replay-blocking IDs/hashes.
  const rows = await sql`WITH expired AS (
    SELECT school_id,owner_id,student_id,client_session_id FROM fluency_sessions
    WHERE expires_at<=now() AND deleted_at IS NULL ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
  ) UPDATE fluency_sessions s SET result='{}'::jsonb,deleted_at=now() FROM expired e
    WHERE s.school_id=e.school_id AND s.owner_id=e.owner_id AND s.student_id=e.student_id AND s.client_session_id=e.client_session_id
    RETURNING s.client_session_id`;
  return { expired: rows.length };
}
export async function registerFluencyRetention(boss, sql) {
  await boss.work('fluency-retention', () => expireFluencyBodies(sql));
  await boss.schedule(
    'fluency-retention',
    '*/15 * * * *',
    {},
    { singletonKey: 'fluency-retention', retryLimit: 3, retryDelay: 60 },
  );
}
