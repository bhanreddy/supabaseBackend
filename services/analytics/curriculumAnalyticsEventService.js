import crypto from 'node:crypto';
import sql from '../../db.js';
import logger from '../../utils/logger.js';
import {
  validateCurriculumEvent,
  CURRENT_EVENT_VERSION
} from './curriculumEventContracts.js';

/**
 * Central Curriculum Analytics Event Service
 * 
 * Features:
 * - Append-only raw event persistence in `curriculum_events`
 * - Strict multi-tenant verification
 * - Idempotency & deduplication by `event_id`
 * - Transactional outbox (`curriculum_event_outbox`) for critical domain events
 * - Automatic update of normalized read models / projections
 * - Privacy-safe: zero PII persisted in analytics store
 */
export class CurriculumAnalyticsEventService {
  /**
   * Directly record a validated event into raw event store and update projections.
   */
  static async recordEvent({ event, authenticatedSchoolId = null, tx = sql }) {
    // 1. Schema & Tenant Validation
    const validated = validateCurriculumEvent(event, authenticatedSchoolId);
    const numericSchoolId = Number(validated.school_id);

    // 2. Idempotency Check
    const [existing] = await tx`
      SELECT event_id, event_name, occurred_at
      FROM public.curriculum_events
      WHERE event_id = ${validated.event_id}
      LIMIT 1
    `;

    if (existing) {
      logger.info({
        msg: '[ANALYTICS] Duplicate event ignored',
        event_id: validated.event_id,
        event_name: validated.event_name,
        school_id: numericSchoolId
      });
      return { status: 'duplicate', event_id: validated.event_id };
    }

    // 3. Insert into append-only raw event store
    await tx`
      INSERT INTO public.curriculum_events (
        event_id, event_name, event_version, school_id,
        academic_year_id, actor_id, actor_role,
        entity_type, entity_id, session_id, correlation_id,
        source_app, source_version, payload,
        occurred_at, received_at, created_at
      ) VALUES (
        ${validated.event_id},
        ${validated.event_name},
        ${validated.event_version},
        ${numericSchoolId},
        ${validated.academic_year_id || null},
        ${validated.actor_id || null},
        ${validated.actor_role || null},
        ${validated.entity_type},
        ${validated.entity_id},
        ${validated.session_id || null},
        ${validated.correlation_id || null},
        ${validated.source_app || 'schoolims_web'},
        ${validated.source_version || '1.0.0'},
        ${tx.json(validated.payload)},
        ${validated.occurred_at},
        ${validated.received_at},
        now()
      )
      ON CONFLICT (event_id) DO NOTHING
    `;

    // 4. Update Read Model Projections
    await this.updateProjections(validated, tx);

    logger.info({
      msg: '[ANALYTICS] Event accepted',
      event_id: validated.event_id,
      event_name: validated.event_name,
      school_id: numericSchoolId,
      entity_type: validated.entity_type,
      entity_id: validated.entity_id
    });

    return { status: 'accepted', event_id: validated.event_id };
  }

  /**
   * Enqueue a domain event into the transactional outbox during a business transaction.
   */
  static async recordOutboxEvent({ event, authenticatedSchoolId = null, tx = sql }) {
    const validated = validateCurriculumEvent(event, authenticatedSchoolId);
    const numericSchoolId = Number(validated.school_id);

    await tx`
      INSERT INTO public.curriculum_event_outbox (
        event_id, event_name, event_version, school_id,
        event_data, status, next_retry_at, created_at
      ) VALUES (
        ${validated.event_id},
        ${validated.event_name},
        ${validated.event_version},
        ${numericSchoolId},
        ${tx.json(validated)},
        'PENDING',
        now(),
        now()
      )
      ON CONFLICT (event_id) DO NOTHING
    `;

    return { status: 'queued_in_outbox', event_id: validated.event_id };
  }

  /**
   * Process a batch of outbox events (Worker).
   */
  static async processOutboxBatch({ limit = 50 } = {}) {
    const pendingEvents = await sql`
      SELECT id, event_id, event_name, school_id, event_data, attempts
      FROM public.curriculum_event_outbox
      WHERE status = 'PENDING'
        AND next_retry_at <= now()
      ORDER BY next_retry_at ASC, id ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `;

    let processedCount = 0;
    let failedCount = 0;

    for (const row of pendingEvents) {
      try {
        await sql.begin(async (tx) => {
          const event = row.event_data;
          // Record to raw event store & update projection
          await this.recordEvent({
            event,
            authenticatedSchoolId: row.school_id,
            tx
          });

          // Mark outbox row processed
          await tx`
            UPDATE public.curriculum_event_outbox
            SET status = 'PROCESSED',
                processed_at = now()
            WHERE id = ${row.id}
          `;
        });
        processedCount++;
      } catch (err) {
        failedCount++;
        const nextAttempts = (row.attempts || 0) + 1;
        const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 5); // Capped at 5 min
        const nextRetry = new Date(Date.now() + backoffSeconds * 1000);
        const finalStatus = nextAttempts >= 10 ? 'FAILED' : 'PENDING';

        await sql`
          UPDATE public.curriculum_event_outbox
          SET attempts = ${nextAttempts},
              last_error = ${err.message},
              next_retry_at = ${nextRetry},
              status = ${finalStatus}
          WHERE id = ${row.id}
        `;
        logger.error({
          msg: '[ANALYTICS OUTBOX] Failed to process outbox event',
          outbox_id: row.id,
          event_id: row.event_id,
          error: err.message,
          next_retry: nextRetry
        });
      }
    }

    return { processed: processedCount, failed: failedCount, total: pendingEvents.length };
  }

  /**
   * Process batch ingestion from client (e.g. mobile offline sync).
   */
  static async processBatchEvents({ schoolId, events = [], actorId = null, actorRole = null, sourceApp = 'mobile_app' }) {
    const numericSchoolId = Number(schoolId);
    if (!Array.isArray(events)) {
      throw new Error('Events must be an array');
    }

    const MAX_BATCH_SIZE = 50;
    if (events.length > MAX_BATCH_SIZE) {
      const err = new Error(`Batch size exceeds limit of ${MAX_BATCH_SIZE} events`);
      err.statusCode = 400;
      err.code = 'BATCH_LIMIT_EXCEEDED';
      throw err;
    }

    const accepted = [];
    const duplicates = [];
    const rejected = [];

    for (let i = 0; i < events.length; i++) {
      const item = events[i];
      try {
        // Enforce server-authoritative tenant: overwrite any client-supplied school_id
        const sanitizedEvent = {
          ...item,
          school_id: numericSchoolId,
          actor_id: item.actor_id || actorId || null,
          actor_role: item.actor_role || actorRole || null,
          source_app: item.source_app || sourceApp,
          event_id: item.event_id || `evt_${crypto.randomUUID()}`,
          occurred_at: item.occurred_at || new Date().toISOString()
        };

        // Client cannot emit server-authoritative assessment scores
        if (sanitizedEvent.event_name === 'curriculum.assessment_attempted') {
          throw new Error('curriculum.assessment_attempted is a server-authoritative event and cannot be submitted via client batch ingestion');
        }

        const result = await this.recordEvent({
          event: sanitizedEvent,
          authenticatedSchoolId: numericSchoolId
        });

        if (result.status === 'duplicate') {
          duplicates.push(sanitizedEvent.event_id);
        } else {
          accepted.push(sanitizedEvent.event_id);
        }
      } catch (err) {
        rejected.push({
          index: i,
          event_id: item?.event_id || null,
          event_name: item?.event_name || 'unknown',
          error: err.message
        });
      }
    }

    return {
      accepted,
      duplicates,
      rejected,
      summary: {
        total: events.length,
        accepted_count: accepted.length,
        duplicate_count: duplicates.length,
        rejected_count: rejected.length
      }
    };
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // STRONGLY TYPED CONVENIENCE PRODUCERS
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Track: curriculum.lesson_opened
   */
  static async trackLessonOpened({
    schoolId,
    lessonId,
    chapterId = null,
    subjectId = null,
    gradeId = null,
    classId = null,
    actorId = null,
    actorRole = null,
    actorType = 'student',
    entrySource = 'direct_navigation',
    sessionId = null,
    correlationId = null,
    sourceApp = 'schoolims_web',
    sourceVersion = '1.0.0',
    occurredAt = new Date().toISOString(),
    tx = sql,
    useOutbox = false
  }) {
    const event = {
      event_id: `evt_lopen_${crypto.randomUUID()}`,
      event_name: 'curriculum.lesson_opened',
      event_version: CURRENT_EVENT_VERSION,
      school_id: Number(schoolId),
      actor_id: actorId,
      actor_role: actorRole,
      entity_type: 'LESSON',
      entity_id: String(lessonId),
      session_id: sessionId,
      correlation_id: correlationId,
      source_app: sourceApp,
      source_version: sourceVersion,
      occurred_at: occurredAt,
      payload: {
        lesson_id: String(lessonId),
        chapter_id: chapterId ? String(chapterId) : null,
        subject_id: subjectId ? String(subjectId) : null,
        grade_id: gradeId ? String(gradeId) : null,
        class_id: classId ? String(classId) : null,
        actor_type: actorType,
        entry_source: entrySource
      }
    };

    if (useOutbox) {
      return this.recordOutboxEvent({ event, authenticatedSchoolId: schoolId, tx });
    }
    return this.recordEvent({ event, authenticatedSchoolId: schoolId, tx });
  }

  /**
   * Track: curriculum.resource_used
   */
  static async trackResourceUsed({
    schoolId,
    resourceId,
    resourceType,
    lessonId = null,
    usageAction = 'opened',
    durationSeconds = 0,
    completionPercent = 0,
    actorId = null,
    actorRole = null,
    sessionId = null,
    correlationId = null,
    sourceApp = 'schoolims_web',
    sourceVersion = '1.0.0',
    occurredAt = new Date().toISOString(),
    tx = sql,
    useOutbox = false
  }) {
    const event = {
      event_id: `evt_res_${crypto.randomUUID()}`,
      event_name: 'curriculum.resource_used',
      event_version: CURRENT_EVENT_VERSION,
      school_id: Number(schoolId),
      actor_id: actorId,
      actor_role: actorRole,
      entity_type: 'RESOURCE',
      entity_id: String(resourceId),
      session_id: sessionId,
      correlation_id: correlationId,
      source_app: sourceApp,
      source_version: sourceVersion,
      occurred_at: occurredAt,
      payload: {
        resource_id: String(resourceId),
        resource_type: resourceType.toLowerCase(),
        lesson_id: lessonId ? String(lessonId) : null,
        usage_action: usageAction,
        duration_seconds: Number(durationSeconds || 0),
        completion_percent: Number(completionPercent || 0)
      }
    };

    if (useOutbox) {
      return this.recordOutboxEvent({ event, authenticatedSchoolId: schoolId, tx });
    }
    return this.recordEvent({ event, authenticatedSchoolId: schoolId, tx });
  }

  /**
   * Track: curriculum.assessment_attempted (Server-authoritative)
   */
  static async trackAssessmentAttempted({
    schoolId,
    assessmentId,
    attemptId,
    studentId,
    attemptNumber = 1,
    assessmentType = 'formative',
    score,
    maxScore,
    percentage,
    status = 'evaluated',
    durationSeconds = 0,
    submittedAt = new Date().toISOString(),
    actorId = null,
    actorRole = null,
    correlationId = null,
    sourceApp = 'schoolims_backend',
    sourceVersion = '1.0.0',
    tx = sql,
    useOutbox = true
  }) {
    const event = {
      event_id: `evt_asm_${crypto.randomUUID()}`,
      event_name: 'curriculum.assessment_attempted',
      event_version: CURRENT_EVENT_VERSION,
      school_id: Number(schoolId),
      actor_id: actorId || studentId,
      actor_role: actorRole || 'student',
      entity_type: 'ASSESSMENT_ATTEMPT',
      entity_id: String(attemptId),
      correlation_id: correlationId || String(assessmentId),
      source_app: sourceApp,
      source_version: sourceVersion,
      occurred_at: submittedAt,
      payload: {
        assessment_id: String(assessmentId),
        attempt_id: String(attemptId),
        student_id: String(studentId),
        attempt_number: Number(attemptNumber || 1),
        assessment_type: assessmentType,
        score: Number(Number(score || 0).toFixed(2)),
        max_score: Number(Number(maxScore || 1).toFixed(2)),
        percentage: Number(Number(percentage || 0).toFixed(2)),
        status: String(status),
        duration_seconds: Number(durationSeconds || 0),
        submitted_at: submittedAt
      }
    };

    if (useOutbox) {
      return this.recordOutboxEvent({ event, authenticatedSchoolId: schoolId, tx });
    }
    return this.recordEvent({ event, authenticatedSchoolId: schoolId, tx });
  }

  /**
   * Track: curriculum.mastery_changed (Server-authoritative)
   */
  static async trackMasteryChanged({
    schoolId,
    studentId,
    competencyId,
    previousScore = null,
    newScore,
    previousLevel = null,
    newLevel,
    changeDirection = 'UP',
    reason = 'Score recalculation from verified evidence',
    evidenceIds = [],
    masteryModelVersion = 'v1.0',
    correlationId = null,
    tx = sql,
    useOutbox = true
  }) {
    const event = {
      event_id: `evt_mast_${crypto.randomUUID()}`,
      event_name: 'curriculum.mastery_changed',
      event_version: CURRENT_EVENT_VERSION,
      school_id: Number(schoolId),
      actor_id: String(studentId),
      actor_role: 'student',
      entity_type: 'COMPETENCY_MASTERY',
      entity_id: String(competencyId),
      correlation_id: correlationId,
      source_app: 'nexmaxx_mastery_engine',
      source_version: masteryModelVersion,
      occurred_at: new Date().toISOString(),
      payload: {
        student_id: String(studentId),
        competency_id: String(competencyId),
        previous_score: previousScore !== null && previousScore !== undefined ? Number(Number(previousScore).toFixed(2)) : null,
        new_score: Number(Number(newScore).toFixed(2)),
        previous_level: previousLevel || null,
        new_level: String(newLevel),
        change_direction: changeDirection,
        reason: String(reason),
        evidence_ids: Array.isArray(evidenceIds) ? evidenceIds.map(String) : [],
        mastery_model_version: masteryModelVersion
      }
    };

    if (useOutbox) {
      return this.recordOutboxEvent({ event, authenticatedSchoolId: schoolId, tx });
    }
    return this.recordEvent({ event, authenticatedSchoolId: schoolId, tx });
  }

  /**
   * Track: curriculum.plan_delayed (Server-authoritative derived event)
   */
  static async trackPlanDelayed({
    schoolId,
    academicPlanId,
    classId,
    sectionId,
    subjectId,
    teacherId = null,
    previousState = 'ON_TRACK',
    expectedProgress,
    actualProgress,
    variance,
    projectedDelayDays,
    delayReason,
    calendarAdjustments = null,
    correlationId = null,
    tx = sql,
    useOutbox = true
  }) {
    const event = {
      event_id: `evt_pdel_${crypto.randomUUID()}`,
      event_name: 'curriculum.plan_delayed',
      event_version: CURRENT_EVENT_VERSION,
      school_id: Number(schoolId),
      actor_id: teacherId ? String(teacherId) : null,
      actor_role: 'system',
      entity_type: 'ACADEMIC_PLAN',
      entity_id: String(academicPlanId),
      correlation_id: correlationId,
      source_app: 'pacing_engine',
      source_version: '1.0.0',
      occurred_at: new Date().toISOString(),
      payload: {
        academic_plan_id: String(academicPlanId),
        class_id: String(classId),
        section_id: String(sectionId),
        subject_id: String(subjectId),
        teacher_id: teacherId ? String(teacherId) : null,
        previous_state: String(previousState),
        new_state: 'DELAYED',
        expected_progress: Number(Number(expectedProgress).toFixed(2)),
        actual_progress: Number(Number(actualProgress).toFixed(2)),
        variance: Number(Number(variance).toFixed(2)),
        projected_delay_days: Number(projectedDelayDays),
        delay_reason: String(delayReason),
        calendar_adjustments: calendarAdjustments || null
      }
    };

    if (useOutbox) {
      return this.recordOutboxEvent({ event, authenticatedSchoolId: schoolId, tx });
    }
    return this.recordEvent({ event, authenticatedSchoolId: schoolId, tx });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // PROJECTION / READ MODEL UPDATERS
  // ══════════════════════════════════════════════════════════════════════════════

  static async updateProjections(event, tx) {
    const { school_id, event_name, payload, occurred_at } = event;
    const dateStr = occurred_at.slice(0, 10);

    try {
      if (event_name === 'curriculum.lesson_opened') {
        const isStudent = payload.actor_type === 'student';
        const isTeacher = payload.actor_type === 'teacher';

        await tx`
          INSERT INTO public.curriculum_lesson_engagement_daily (
            school_id, lesson_id, date, total_opens, unique_students, unique_teachers, updated_at
          ) VALUES (
            ${school_id}, ${payload.lesson_id}, ${dateStr}, 1,
            ${isStudent ? 1 : 0}, ${isTeacher ? 1 : 0}, now()
          )
          ON CONFLICT (school_id, lesson_id, date) DO UPDATE SET
            total_opens = curriculum_lesson_engagement_daily.total_opens + 1,
            unique_students = curriculum_lesson_engagement_daily.unique_students + ${isStudent ? 1 : 0},
            unique_teachers = curriculum_lesson_engagement_daily.unique_teachers + ${isTeacher ? 1 : 0},
            updated_at = now()
        `;
      } else if (event_name === 'curriculum.resource_used') {
        const isCompleted = payload.usage_action === 'completed' || (payload.completion_percent || 0) >= 90;
        const duration = Number(payload.duration_seconds || 0);

        await tx`
          INSERT INTO public.curriculum_resource_usage_daily (
            school_id, resource_id, resource_type, lesson_id, date,
            total_views, total_completions, total_duration_seconds, unique_users, updated_at
          ) VALUES (
            ${school_id}, ${payload.resource_id}, ${payload.resource_type},
            ${payload.lesson_id || null}, ${dateStr}, 1,
            ${isCompleted ? 1 : 0}, ${duration}, 1, now()
          )
          ON CONFLICT (school_id, resource_id, date) DO UPDATE SET
            total_views = curriculum_resource_usage_daily.total_views + 1,
            total_completions = curriculum_resource_usage_daily.total_completions + ${isCompleted ? 1 : 0},
            total_duration_seconds = curriculum_resource_usage_daily.total_duration_seconds + ${duration},
            updated_at = now()
        `;
      } else if (event_name === 'curriculum.assessment_attempted') {
        await tx`
          INSERT INTO public.curriculum_student_assessment_summary (
            school_id, student_id, assessment_id, latest_attempt_id,
            attempt_count, latest_score, max_score, percentage,
            status, first_attempt_at, latest_attempt_at, updated_at
          ) VALUES (
            ${school_id}, ${payload.student_id}, ${payload.assessment_id}, ${payload.attempt_id},
            ${payload.attempt_number || 1}, ${payload.score}, ${payload.max_score}, ${payload.percentage},
            ${payload.status}, ${payload.submitted_at}, ${payload.submitted_at}, now()
          )
          ON CONFLICT (school_id, student_id, assessment_id) DO UPDATE SET
            latest_attempt_id = EXCLUDED.latest_attempt_id,
            attempt_count = GREATEST(curriculum_student_assessment_summary.attempt_count + 1, EXCLUDED.attempt_count),
            latest_score = EXCLUDED.latest_score,
            max_score = EXCLUDED.max_score,
            percentage = EXCLUDED.percentage,
            status = EXCLUDED.status,
            latest_attempt_at = EXCLUDED.latest_attempt_at,
            updated_at = now()
        `;
      } else if (event_name === 'curriculum.plan_delayed') {
        await tx`
          INSERT INTO public.curriculum_plan_pacing_status (
            school_id, academic_plan_id, class_id, section_id, subject_id, teacher_id,
            current_status, previous_status, variance, projected_delay_days,
            delay_transition_at, delay_reason, is_delayed, last_evaluated_at, updated_at
          ) VALUES (
            ${school_id}, ${payload.academic_plan_id}, ${payload.class_id}, ${payload.section_id}, ${payload.subject_id}, ${payload.teacher_id || null},
            'DELAYED', ${payload.previous_state}, ${payload.variance}, ${payload.projected_delay_days},
            now(), ${payload.delay_reason}, true, now(), now()
          )
          ON CONFLICT (academic_plan_id) DO UPDATE SET
            previous_status = EXCLUDED.previous_status,
            current_status = 'DELAYED',
            variance = EXCLUDED.variance,
            projected_delay_days = EXCLUDED.projected_delay_days,
            delay_transition_at = now(),
            delay_reason = EXCLUDED.delay_reason,
            is_delayed = true,
            last_evaluated_at = now(),
            updated_at = now()
        `;

        if (payload.teacher_id) {
          await tx`
            INSERT INTO public.curriculum_teacher_progress_summary (
              school_id, teacher_id, total_assigned_plans, delayed_plans, last_activity_at, updated_at
            ) VALUES (
              ${school_id}, ${payload.teacher_id}, 1, 1, now(), now()
            )
            ON CONFLICT (school_id, teacher_id) DO UPDATE SET
              delayed_plans = curriculum_teacher_progress_summary.delayed_plans + 1,
              last_activity_at = now(),
              updated_at = now()
          `;
        }
      }
    } catch (projectionErr) {
      logger.error({
        msg: '[ANALYTICS PROJECTION ERROR] Failed to update projection',
        event_name,
        error: projectionErr.message
      });
      // Projections failure should not crash raw event durability
    }
  }
}

export default CurriculumAnalyticsEventService;
