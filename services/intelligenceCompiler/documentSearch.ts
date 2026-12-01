import { z } from 'zod';
import { identifier } from './contracts.js';
import type { Database } from './repository.js';

const resultSchema = z.object({
  id: identifier, title: z.string(), event_id: identifier, event_title: z.string(),
  version: z.number().int().positive(), page: z.number().int().positive().nullable(),
  excerpt: z.string().nullable(), indexed: z.boolean(), location_kind: z.enum(['page', 'section']).nullable(),
});

export async function searchEventDocuments(db: Database, schoolId: number, terms: string, admin: boolean, limit: number) {
  const accessLevels = admin ? ['PUBLIC', 'STAFF', 'ADMIN'] : ['PUBLIC', 'STAFF'];
  const rows = await db.query(`
    WITH terms AS (SELECT plainto_tsquery('simple', $2) AS query),
    visible AS (
      SELECT d.id, d.title, d.event_id, e.title AS event_title, d.version
      FROM event_documents d
      JOIN events e ON e.id = d.event_id AND e.school_id = d.school_id AND e.deleted_at IS NULL
      WHERE d.school_id = $1 AND d.deleted_at IS NULL AND d.access_level = ANY($3::text[])
    ),
    matched_pages AS (
      SELECT DISTINCT ON (p.document_id)
             p.document_id, p.page_number, p.location_kind, p.body
      FROM sic_event_document_pages p
      JOIN visible d ON d.id = p.document_id AND d.version = p.document_version
      CROSS JOIN terms t
      WHERE p.school_id = $1 AND p.search_vector @@ t.query
      ORDER BY p.document_id, p.page_number
    )
    SELECT d.*, p.page_number AS page, p.location_kind,
      CASE WHEN p.page_number IS NULL THEN NULL
           ELSE left(ts_headline('simple', p.body, t.query, 'MaxWords=28, MinWords=8, StartSel=[, StopSel=]'), 400)
      END AS excerpt,
      EXISTS (SELECT 1 FROM sic_event_document_pages i WHERE i.school_id = $1 AND i.document_id = d.id
        AND i.document_version = d.version) AS indexed
    FROM visible d
    LEFT JOIN matched_pages p ON p.document_id = d.id
    CROSS JOIN terms t
    WHERE p.page_number IS NOT NULL OR strpos(lower(d.title), $2) > 0
    ORDER BY (p.page_number IS NOT NULL) DESC, d.title, d.id
    LIMIT $4
  `, [schoolId, terms, accessLevels, limit]);
  return z.array(resultSchema).max(limit).parse(rows);
}
