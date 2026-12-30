import { z } from 'zod';
import { conversationState, feedbackRating, identifier } from './contracts.js';
import type { CanonicalQuery, PendingQuestion } from './contracts.js';
import type { Actor, Database } from './repository.js';

const conversationSchema = z.strictObject({
  id: identifier,
  updated_at: z.string(),
  expires_at: z.string(),
  state: conversationState.nullable(),
  last_message_id: identifier.nullable(),
});
const fields = `id,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
  to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at,
  state, last_message_id`;
type Conversation = z.infer<typeof conversationSchema>;

export async function createConversation(db: Database, actor: Actor): Promise<Conversation | null> {
  const key = `sic:${actor.schoolId}:${actor.userId}`;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
  await db.query(`
    DELETE FROM sic_conversations
    WHERE school_id = $1 AND owner_id = $2 AND expires_at <= now()
  `, [actor.schoolId, actor.userId]);
  const [row] = await db.query(`
    INSERT INTO sic_conversations (school_id, owner_id)
    SELECT $1, $2
    WHERE (SELECT count(*) FROM sic_conversations WHERE school_id = $1 AND owner_id = $2) < 10
    RETURNING ${fields}
  `, [actor.schoolId, actor.userId]);
  return row ? conversationSchema.parse(row) : null;
}

export async function listConversations(db: Database, actor: Actor): Promise<Conversation[]> {
  return z.array(conversationSchema).max(10).parse(await db.query(`
    SELECT ${fields} FROM sic_conversations
    WHERE school_id = $1 AND owner_id = $2 AND expires_at > now()
    ORDER BY updated_at DESC, id ASC
    LIMIT 10
  `, [actor.schoolId, actor.userId]));
}

export async function getConversation(db: Database, actor: Actor, id: string, forUpdate = false): Promise<Conversation | null> {
  const [row] = await db.query(`
    SELECT ${fields} FROM sic_conversations
    WHERE school_id = $1 AND owner_id = $2 AND id = $3 AND expires_at > now()
    ${forUpdate ? 'FOR UPDATE NOWAIT' : ''}
  `, [actor.schoolId, actor.userId, id]);
  return row ? conversationSchema.parse(row) : null;
}

export async function saveContext(db: Database, actor: Actor, id: string, ir: CanonicalQuery | PendingQuestion | null, messageId: string): Promise<void> {
  // Bind serialized JSON as text so the PostgreSQL driver does not encode it again as a JSON string.
  await db.query(`
    UPDATE sic_conversations SET state = $4::text::jsonb, updated_at = now(), expires_at = now() + interval '30 minutes',
      last_message_id = $5, feedback = NULL, feedback_at = NULL
    WHERE school_id = $1 AND owner_id = $2 AND id = $3 AND expires_at > now()
  `, [actor.schoolId, actor.userId, id, ir ? JSON.stringify(conversationState.parse(ir)) : null, messageId]);
}

export async function deleteConversation(db: Database, actor: Actor, id: string): Promise<boolean> {
  const rows = await db.query(`
    DELETE FROM sic_conversations WHERE school_id = $1 AND owner_id = $2 AND id = $3
    RETURNING id
  `, [actor.schoolId, actor.userId, id]);
  return rows.length > 0;
}

export async function recordFeedback(
  db: Database, actor: Actor, id: string, messageId: string, rating: z.infer<typeof feedbackRating>,
): Promise<boolean> {
  const rows = await db.query(`
    UPDATE sic_conversations SET feedback = $4, feedback_at = now()
    WHERE school_id = $1 AND owner_id = $2 AND id = $3 AND last_message_id = $5 AND expires_at > now()
    RETURNING id
  `, [actor.schoolId, actor.userId, id, rating, messageId]);
  return rows.length > 0;
}
