/** Soft awareness only. Database TTL is authoritative; presence never excludes a save. */
export function createChapterPresenceService(sql) {
  return {
    async list(chapterId,readerId) {
      const editors=await sql`SELECT l.actor_internal_user_id AS user_id,u.full_name,l.last_seen_at,l.expires_at,
        (l.actor_internal_user_id=${readerId}) AS self
        FROM public.chapter_edit_leases l JOIN public.internal_users u ON u.id=l.actor_internal_user_id
        WHERE l.master_chapter_id=${chapterId} AND l.expires_at>now() AND u.status='ACTIVE' ORDER BY l.last_seen_at DESC`;
      const [lastEditor]=await sql`SELECT d.updated_by_internal_user_id AS user_id,u.full_name,d.updated_at
        FROM public.content_documents d LEFT JOIN public.internal_users u ON u.id=d.updated_by_internal_user_id
        WHERE d.master_chapter_id=${chapterId} ORDER BY d.revision DESC LIMIT 1`;
      return { editors,last_editor:lastEditor || null };
    },
    async heartbeat(chapterId,actorId) {
      const [chapter]=await sql`SELECT id FROM public.curriculum_master_chapters WHERE id=${chapterId}`;
      if (!chapter) throw Object.assign(new Error('Chapter not found'),{ statusCode:404,code:'CHAPTER_NOT_FOUND' });
      await sql`INSERT INTO public.chapter_edit_leases(master_chapter_id,actor_internal_user_id,last_seen_at,expires_at)
        VALUES(${chapterId},${actorId},now(),now()+interval '90 seconds')
        ON CONFLICT(master_chapter_id,actor_internal_user_id) DO UPDATE SET last_seen_at=now(),expires_at=now()+interval '90 seconds'`;
      return this.list(chapterId,actorId);
    },
    async release(chapterId,actorId) {
      await sql`DELETE FROM public.chapter_edit_leases WHERE master_chapter_id=${chapterId} AND actor_internal_user_id=${actorId}`;
    },
  };
}
