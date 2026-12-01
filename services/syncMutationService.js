import crypto from 'crypto';
import sql from '../db.js';
import { SyncChangeLogService } from './syncChangeLogService.js';

/**
 * Service: SyncMutationService
 * Handles batched offline mutation push with transactional idempotency,
 * optimistic concurrency checks, and outbox event emission.
 */
export class SyncMutationService {
  /**
   * Process a single mutation inside its own database transaction.
   *
   * @param {Object} params
   * @param {number|string} params.schoolId
   * @param {string} params.actorId
   * @param {string} params.deviceId
   * @param {Object} params.mutation
   * @returns {Promise<Object>} Acknowledgment / error result
   */
  static async processSingleMutation({ schoolId, actorId, deviceId, mutation }) {
    const {
      mutation_id: mutationId,
      idempotency_key: idempotencyKey,
      entity_type: entityType,
      entity_id: entityId,
      operation,
      base_version: baseVersion,
      payload = {},
    } = mutation;

    if (!idempotencyKey || !entityType || !operation) {
      return {
        mutation_id: mutationId,
        idempotency_key: idempotencyKey,
        status: 'REJECTED',
        code: 'INVALID_MUTATION_ENVELOPE',
        error: 'idempotency_key, entity_type, and operation are required',
      };
    }

    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');

    return await sql.begin(async (tx) => {
      // 1. Check idempotency registry under row lock
      const [existing] = await tx`
        SELECT
          status,
          response_code,
          response_body,
          payload_hash
        FROM mutation_idempotency
        WHERE school_id = ${schoolId}
          AND idempotency_key = ${idempotencyKey}
        FOR UPDATE
      `;

      if (existing) {
        // Tampering detection: same idempotency key with differing payload
        if (existing.payload_hash !== payloadHash) {
          return {
            mutation_id: mutationId,
            idempotency_key: idempotencyKey,
            status: 'REJECTED',
            code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
            error: 'Idempotency key reuse with modified payload',
          };
        }

        // Duplicate replay: return original cached response
        return {
          mutation_id: mutationId,
          idempotency_key: idempotencyKey,
          replayed: true,
          ...existing.response_body,
        };
      }

      // 2. Execute domain logic based on entity type
      let domainResult;
      try {
        if (entityType === 'attendance') {
          domainResult = await SyncMutationService._applyAttendanceMutation(tx, {
            schoolId,
            actorId,
            entityId,
            operation,
            baseVersion,
            payload,
          });
        } else if (entityType === 'diary') {
          domainResult = await SyncMutationService._applyDiaryMutation(tx, {
            schoolId,
            actorId,
            entityId,
            operation,
            baseVersion,
            payload,
          });
        } else {
          return {
            mutation_id: mutationId,
            idempotency_key: idempotencyKey,
            status: 'REJECTED',
            code: 'UNSUPPORTED_ENTITY_TYPE',
            error: `Entity type '${entityType}' is not supported for sync mutations`,
          };
        }
      } catch (err) {
        if (err.code === 'VERSION_CONFLICT') {
          return {
            mutation_id: mutationId,
            idempotency_key: idempotencyKey,
            status: 'CONFLICT',
            code: 'VERSION_CONFLICT',
            base_version: baseVersion,
            current_server_version: err.currentVersion,
            server_record: err.serverRecord,
            error: 'Entity modified concurrently on server',
          };
        }
        throw err;
      }

      // 3. Emit change log record into outbox within the same transaction
      const outboxEntry = await SyncChangeLogService.recordChange(tx, {
        schoolId,
        domain: domainResult.domain,
        entityType,
        entityId: domainResult.entityId,
        operation,
        recordVersion: domainResult.version,
        payload: domainResult.payload,
        actorId,
      });

      // 4. Construct acknowledgment payload
      const ackPayload = {
        status: 'ACK',
        code: 'COMMITTED',
        server_id: domainResult.entityId,
        server_version: Number(domainResult.version),
        cursor: String(outboxEntry.id),
        applied_at: new Date().toISOString(),
      };

      // 5. Commit record in mutation_idempotency
      await tx`
        INSERT INTO mutation_idempotency (
          school_id, idempotency_key, actor_id, device_id, operation,
          payload_hash, status, response_code, response_body
        ) VALUES (
          ${schoolId}, ${idempotencyKey}, ${actorId}, ${deviceId}, ${operation},
          ${payloadHash}, 'COMMITTED', 200, ${tx.json(ackPayload)}
        )
      `;

      return {
        mutation_id: mutationId,
        idempotency_key: idempotencyKey,
        replayed: false,
        ...ackPayload,
      };
    });
  }

  /**
   * Process a batch of mutations sequentially to respect intra-batch dependencies.
   */
  static async processBatch({ schoolId, actorId, deviceId, mutations }) {
    if (!Array.isArray(mutations) || mutations.length === 0) {
      return { results: [] };
    }

    const results = [];
    for (const mutation of mutations) {
      try {
        const res = await SyncMutationService.processSingleMutation({
          schoolId,
          actorId,
          deviceId,
          mutation,
        });
        results.push(res);
      } catch (err) {
        results.push({
          mutation_id: mutation.mutation_id,
          idempotency_key: mutation.idempotency_key,
          status: 'REJECTED',
          code: err.code || 'INTERNAL_ERROR',
          error: err.message || 'Failed to process mutation',
        });
      }
    }

    return { results };
  }

  // --- Domain Mutation Handlers ---

  static async _applyAttendanceMutation(tx, {
    schoolId,
    actorId,
    entityId,
    operation,
    baseVersion,
    payload,
  }) {
    const {
      student_enrollment_id,
      attendance_date,
      session,
      status,
    } = payload;

    const sessionCol = session === 'afternoon' ? 'afternoon_status' : 'morning_status';

    // Check for existing record
    const [existing] = await tx`
      SELECT id, version, morning_status, afternoon_status, status, updated_at
      FROM daily_attendance
      WHERE school_id = ${schoolId}
        AND student_enrollment_id = ${student_enrollment_id}
        AND attendance_date = ${attendance_date}::date
        AND deleted_at IS NULL
      FOR UPDATE
    `;

    if (existing && baseVersion != null && Number(existing.version) > Number(baseVersion)) {
      // Optimistic concurrency check failed
      const conflictError = new Error('Version conflict on daily_attendance');
      conflictError.code = 'VERSION_CONFLICT';
      conflictError.currentVersion = Number(existing.version);
      conflictError.serverRecord = {
        id: existing.id,
        morning_status: existing.morning_status,
        afternoon_status: existing.afternoon_status,
        status: existing.status,
      };
      throw conflictError;
    }

    let resultRecord;
    if (existing) {
      const [updated] = await tx`
        UPDATE daily_attendance
        SET
          ${tx(sessionCol)} = ${status}::attendance_status_enum,
          status = ${status}::attendance_status_enum,
          marked_by = ${actorId},
          updated_at = NOW()
        WHERE id = ${existing.id}
          AND school_id = ${schoolId}
        RETURNING id, version, morning_status, afternoon_status, status, updated_at
      `;
      resultRecord = updated;
    } else {
      const [inserted] = await tx`
        INSERT INTO daily_attendance (
          school_id, student_enrollment_id, attendance_date,
          ${tx(sessionCol)}, status, marked_by, updated_at
        ) VALUES (
          ${schoolId}, ${student_enrollment_id}, ${attendance_date}::date,
          ${status}::attendance_status_enum, ${status}::attendance_status_enum,
          ${actorId}, NOW()
        )
        RETURNING id, version, morning_status, afternoon_status, status, updated_at
      `;
      resultRecord = inserted;
    }

    return {
      domain: 'attendance',
      entityId: String(resultRecord.id),
      version: Number(resultRecord.version),
      payload: {
        id: resultRecord.id,
        student_enrollment_id,
        attendance_date,
        morning_status: resultRecord.morning_status,
        afternoon_status: resultRecord.afternoon_status,
        status: resultRecord.status,
      },
    };
  }

  static async _applyDiaryMutation(tx, {
    schoolId,
    actorId,
    entityId,
    operation,
    baseVersion,
    payload,
  }) {
    const {
      class_section_id,
      subject_id,
      entry_date,
      title,
      content,
      homework_due_date,
    } = payload;

    if (operation === 'INSERT') {
      const [inserted] = await tx`
        INSERT INTO diary_entries (
          school_id, class_section_id, subject_id, entry_date,
          title, content, homework_due_date, created_by, created_at, updated_at
        ) VALUES (
          ${schoolId}, ${class_section_id}, ${subject_id || null}, ${entry_date}::date,
          ${title || null}, ${content}, ${homework_due_date || null}, ${actorId}, NOW(), NOW()
        )
        RETURNING id, version, title, content, entry_date, class_section_id, subject_id
      `;

      return {
        domain: 'diary',
        entityId: String(inserted.id),
        version: Number(inserted.version),
        payload: inserted,
      };
    }

    if (operation === 'UPDATE' && entityId) {
      const [existing] = await tx`
        SELECT id, version, title, content
        FROM diary_entries
        WHERE id = ${entityId} AND school_id = ${schoolId}
        FOR UPDATE
      `;

      if (!existing) {
        const error = new Error('Diary entry not found');
        error.code = 'NOT_FOUND';
        throw error;
      }

      if (baseVersion != null && Number(existing.version) > Number(baseVersion)) {
        const conflictError = new Error('Version conflict on diary_entries');
        conflictError.code = 'VERSION_CONFLICT';
        conflictError.currentVersion = Number(existing.version);
        conflictError.serverRecord = existing;
        throw conflictError;
      }

      const [updated] = await tx`
        UPDATE diary_entries
        SET
          title = COALESCE(${title}, title),
          content = COALESCE(${content}, content),
          homework_due_date = COALESCE(${homework_due_date || null}, homework_due_date),
          updated_at = NOW()
        WHERE id = ${entityId} AND school_id = ${schoolId}
        RETURNING id, version, title, content, entry_date, class_section_id, subject_id
      `;

      return {
        domain: 'diary',
        entityId: String(updated.id),
        version: Number(updated.version),
        payload: updated,
      };
    }

    const error = new Error(`Unsupported operation '${operation}' for diary`);
    error.code = 'BAD_OPERATION';
    throw error;
  }
}

export default SyncMutationService;
