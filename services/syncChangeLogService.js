import sql from '../db.js';

const SYNC_CHANGE_LOG_RETENTION_DAYS = 30;
const COMMIT_HORIZON_BUFFER_SECONDS = 3;
const DEFAULT_PAGE_LIMIT = 250;
const MAX_PAGE_LIMIT = 1000;

/**
 * Service: SyncChangeLogService
 * Provides gap-free monotonic change stream retrieval for incremental sync.
 */
export class SyncChangeLogService {
  /**
   * Fetch incremental change stream for a given school and domain.
   *
   * @param {Object} params
   * @param {number|string} params.schoolId - Tenant school identifier
   * @param {string} params.domain - Subsystem domain ('academics', 'attendance', 'diary', etc.)
   * @param {string|number} [params.cursor] - Last received monotonic change log ID
   * @param {number} [params.limit] - Page limit
   * @returns {Promise<{ changes: Array, cursor: string, has_more: boolean, server_time: number }>}
   */
  static async pullChanges({ schoolId, domain, cursor = '0', limit = DEFAULT_PAGE_LIMIT }) {
    const numericLimit = Math.min(Math.max(Number(limit) || DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
    const parsedCursor = BigInt(cursor || '0');

    // 1. Check cursor expiration if cursor > 0
    if (parsedCursor > 0n) {
      const [oldestRow] = await sql`
        SELECT MIN(id) AS min_id
        FROM sync_change_log
        WHERE school_id = ${schoolId}
          AND domain = ${domain}
          AND created_at >= (NOW() - (${SYNC_CHANGE_LOG_RETENTION_DAYS} * INTERVAL '1 day'))
      `;

      if (oldestRow?.min_id && parsedCursor < BigInt(oldestRow.min_id)) {
        const error = new Error('Client cursor has expired beyond the retention window');
        error.code = 'CURSOR_EXPIRED';
        error.status = 410;
        throw error;
      }
    }

    // 2. Query monotonic log using commit-horizon buffer to prevent out-of-order skips
    // Fetch limit + 1 to detect has_more
    const rows = await sql`
      SELECT
        id,
        domain,
        entity_type,
        entity_id,
        operation,
        record_version,
        payload,
        actor_id,
        FLOOR(EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms
      FROM sync_change_log
      WHERE school_id = ${schoolId}
        AND domain = ${domain}
        AND id > ${parsedCursor.toString()}
        AND created_at < (NOW() - (${COMMIT_HORIZON_BUFFER_SECONDS} * INTERVAL '1 second'))
      ORDER BY id ASC
      LIMIT ${numericLimit + 1}
    `;

    const hasMore = rows.length > numericLimit;
    const resultRows = hasMore ? rows.slice(0, numericLimit) : rows;

    const changes = resultRows.map((r) => ({
      id: String(r.id),
      domain: r.domain,
      entity_type: r.entity_type,
      entity_id: r.entity_id,
      operation: r.operation,
      version: Number(r.record_version),
      payload: r.payload,
      actor_id: r.actor_id,
      created_at_ms: Number(r.created_at_ms),
    }));

    const nextCursor = changes.length > 0 ? changes[changes.length - 1].id : String(cursor);

    return {
      changes,
      cursor: nextCursor,
      has_more: hasMore,
      server_time: Date.now(),
    };
  }

  /**
   * Append an entry to the transactional outbox.
   * MUST be invoked within an active database transaction (tx).
   *
   * @param {Object} tx - Active PostgreSQL transaction context
   * @param {Object} entry
   * @param {number|string} entry.schoolId
   * @param {string} entry.domain
   * @param {string} entry.entityType
   * @param {string} entry.entityId
   * @param {string} entry.operation - 'INSERT' | 'UPDATE' | 'DELETE'
   * @param {number|bigint} entry.recordVersion
   * @param {Object} entry.payload
   * @param {string} [entry.actorId]
   */
  static async recordChange(tx, {
    schoolId,
    domain,
    entityType,
    entityId,
    operation,
    recordVersion,
    payload,
    actorId = null,
  }) {
    const [row] = await tx`
      INSERT INTO sync_change_log (
        school_id, domain, entity_type, entity_id, operation,
        record_version, payload, actor_id
      ) VALUES (
        ${schoolId}, ${domain}, ${entityType}, ${entityId}, ${operation},
        ${recordVersion}, ${tx.json(payload || {})}, ${actorId}
      )
      RETURNING id, record_version, created_at
    `;
    return row;
  }
}

export default SyncChangeLogService;
