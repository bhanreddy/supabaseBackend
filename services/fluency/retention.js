export async function expireFluencyBodies(sql) {
  const [present]=await sql`SELECT to_regclass('public.fluency_sessions') AS name`;
  if(!present?.name)return {expired:0};
  // Purge expired result bodies in bounded batches, retaining replay-blocking IDs/hashes.
  const rows=await sql`WITH expired AS (
    SELECT school_id,owner_id,student_id,client_session_id FROM fluency_sessions
    WHERE expires_at<=now() AND deleted_at IS NULL ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
  ) UPDATE fluency_sessions s SET result='{}'::jsonb,deleted_at=now() FROM expired e
    WHERE s.school_id=e.school_id AND s.owner_id=e.owner_id AND s.student_id=e.student_id AND s.client_session_id=e.client_session_id
    RETURNING s.client_session_id`;
  return {expired:rows.length};
}
export async function registerFluencyRetention(boss,sql) {
  await boss.work('fluency-retention',()=>expireFluencyBodies(sql));
  await boss.schedule('fluency-retention','0 * * * *',{}, {singletonKey:'fluency-retention',retryLimit:3,retryDelay:60});
}
