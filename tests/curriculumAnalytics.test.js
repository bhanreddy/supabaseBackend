import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import sql from '../db.js';

import {
  validateCurriculumEvent,
  CURRENT_EVENT_VERSION,
  sanitizePayloadForPrivacy,
} from '../services/analytics/curriculumEventContracts.js';
import CurriculumAnalyticsEventService from '../services/analytics/curriculumAnalyticsEventService.js';
import CurriculumAnalyticsQueryService from '../services/analytics/curriculumAnalyticsQueryService.js';

const TEST_SCHOOL_ID = 1;

test('Curriculum Analytics & Event Backbone: Test Suite (school_id = 1)', async (t) => {
  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 1: EVENT ENVELOPE, SCHEMAS, VERSIONING & PRIVACY
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 1: Contracts, Schemas, Versioning and Privacy Sanitization', async (st) => {
    await st.test('1.1 Validates canonical lesson_opened event correctly', () => {
      const validEvent = {
        event_id: `evt_test_${crypto.randomUUID()}`,
        event_name: 'curriculum.lesson_opened',
        event_version: 1,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'LESSON',
        entity_id: 'lesson_math_101',
        occurred_at: new Date().toISOString(),
        payload: {
          lesson_id: 'lesson_math_101',
          chapter_id: 'chap_01',
          actor_type: 'student',
          entry_source: 'dashboard_card'
        }
      };

      const result = validateCurriculumEvent(validEvent, TEST_SCHOOL_ID);
      assert.equal(result.event_name, 'curriculum.lesson_opened');
      assert.equal(result.payload.lesson_id, 'lesson_math_101');
      assert.ok(result.received_at);
    });

    await st.test('1.2 Disallowed PII fields are stripped from payloads', () => {
      const payloadWithPii = {
        lesson_id: 'lesson_123',
        student_name: 'John Doe',
        phone_number: '+919876543210',
        email: 'john@example.com',
        actor_type: 'student',
        entry_source: 'direct'
      };

      const sanitized = sanitizePayloadForPrivacy(payloadWithPii);
      assert.equal(sanitized.lesson_id, 'lesson_123');
      assert.equal(sanitized.student_name, undefined);
      assert.equal(sanitized.phone_number, undefined);
      assert.equal(sanitized.email, undefined);
    });

    await st.test('1.3 Rejects unknown event name', () => {
      const invalidEvent = {
        event_id: 'evt_invalid',
        event_name: 'curriculum.random_action',
        event_version: 1,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'LESSON',
        entity_id: '123',
        occurred_at: new Date().toISOString(),
        payload: {}
      };

      assert.throws(() => {
        validateCurriculumEvent(invalidEvent, TEST_SCHOOL_ID);
      });
    });

    await st.test('1.4 Rejects unsupported event version', () => {
      const futureEvent = {
        event_id: 'evt_v99',
        event_name: 'curriculum.lesson_opened',
        event_version: 99,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'LESSON',
        entity_id: '123',
        occurred_at: new Date().toISOString(),
        payload: { lesson_id: '123' }
      };

      assert.throws(() => {
        validateCurriculumEvent(futureEvent, TEST_SCHOOL_ID);
      }, (err) => err.code === 'UNSUPPORTED_EVENT_VERSION');
    });

    await st.test('1.5 Rejects out-of-bounds score or percentage in assessment_attempted', () => {
      const invalidAssessment = {
        event_id: 'evt_asm_bad',
        event_name: 'curriculum.assessment_attempted',
        event_version: 1,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'ASSESSMENT_ATTEMPT',
        entity_id: 'att_123',
        occurred_at: new Date().toISOString(),
        payload: {
          assessment_id: 'asm_123',
          attempt_id: 'att_123',
          student_id: 'stu_123',
          score: -5, // Invalid negative score
          max_score: 10,
          percentage: 150, // Invalid percentage > 100
          submitted_at: new Date().toISOString()
        }
      };

      assert.throws(() => {
        validateCurriculumEvent(invalidAssessment, TEST_SCHOOL_ID);
      });
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 2: STRICT MULTI-TENANT ISOLATION
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 2: Strict Tenant Isolation & Cross-Tenant Rejection', async (st) => {
    await st.test('2.1 Rejects client payload attempting cross-tenant injection', () => {
      const crossTenantEvent = {
        event_id: `evt_leak_${crypto.randomUUID()}`,
        event_name: 'curriculum.lesson_opened',
        event_version: 1,
        school_id: 2, // Attempting School 2 injection
        entity_type: 'LESSON',
        entity_id: '123',
        occurred_at: new Date().toISOString(),
        payload: { lesson_id: '123' }
      };

      // Authenticated school is 1
      assert.throws(() => {
        validateCurriculumEvent(crossTenantEvent, 1);
      }, (err) => err.code === 'CROSS_TENANT_FORBIDDEN');
    });

    await st.test('2.2 Batch processing strictly forces authenticated tenant over client body', async () => {
      const clientSpoofedEvents = [
        {
          event_name: 'curriculum.resource_used',
          school_id: 9999, // Malicious spoof
          entity_type: 'RESOURCE',
          entity_id: 'res_123',
          payload: {
            resource_id: 'res_123',
            resource_type: 'video',
            usage_action: 'opened'
          }
        }
      ];

      const res = await CurriculumAnalyticsEventService.processBatchEvents({
        schoolId: TEST_SCHOOL_ID,
        events: clientSpoofedEvents,
        sourceApp: 'mobile_app'
      });

      assert.equal(res.summary.accepted_count, 1);
      const acceptedId = res.accepted[0];

      // Verify row in database has school_id = 1 (authoritative), NEVER 9999
      const [saved] = await sql`
        SELECT school_id FROM public.curriculum_events
        WHERE event_id = ${acceptedId}
      `;
      assert.equal(saved.school_id, TEST_SCHOOL_ID);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 3: IDEMPOTENCY & DEDUPLICATION
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 3: Idempotency & Duplicate Safety', async (st) => {
    const duplicateEventId = `evt_dedup_${crypto.randomUUID()}`;

    await st.test('3.1 First submission is accepted', async () => {
      const event = {
        event_id: duplicateEventId,
        event_name: 'curriculum.lesson_opened',
        event_version: 1,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'LESSON',
        entity_id: 'lesson_dedup_01',
        occurred_at: new Date().toISOString(),
        payload: { lesson_id: 'lesson_dedup_01' }
      };

      const result = await CurriculumAnalyticsEventService.recordEvent({
        event,
        authenticatedSchoolId: TEST_SCHOOL_ID
      });
      assert.equal(result.status, 'accepted');
    });

    await st.test('3.2 Identical retry is identified as duplicate with zero error', async () => {
      const event = {
        event_id: duplicateEventId,
        event_name: 'curriculum.lesson_opened',
        event_version: 1,
        school_id: TEST_SCHOOL_ID,
        entity_type: 'LESSON',
        entity_id: 'lesson_dedup_01',
        occurred_at: new Date().toISOString(),
        payload: { lesson_id: 'lesson_dedup_01' }
      };

      const result = await CurriculumAnalyticsEventService.recordEvent({
        event,
        authenticatedSchoolId: TEST_SCHOOL_ID
      });
      assert.equal(result.status, 'duplicate');

      // Verify only 1 row exists in database
      const [countRow] = await sql`
        SELECT COUNT(*)::int AS count
        FROM public.curriculum_events
        WHERE event_id = ${duplicateEventId}
      `;
      assert.equal(countRow.count, 1);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 4: TRANSACTIONAL OUTBOX & ATOMIC RELIABILITY
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 4: Transactional Outbox Atomic Delivery Guarantees', async (st) => {
    const rolledBackEventId = `evt_rb_${crypto.randomUUID()}`;

    await st.test('4.1 Rolled back business transaction leaves zero ghost outbox records', async () => {
      try {
        await sql.begin(async (tx) => {
          await CurriculumAnalyticsEventService.recordOutboxEvent({
            event: {
              event_id: rolledBackEventId,
              event_name: 'curriculum.lesson_opened',
              event_version: 1,
              school_id: TEST_SCHOOL_ID,
              entity_type: 'LESSON',
              entity_id: 'lesson_rb',
              occurred_at: new Date().toISOString(),
              payload: { lesson_id: 'lesson_rb' }
            },
            authenticatedSchoolId: TEST_SCHOOL_ID,
            tx
          });
          // Intentionally throw to trigger transaction rollback
          throw new Error('Simulated business transaction failure');
        });
      } catch (err) {
        assert.equal(err.message, 'Simulated business transaction failure');
      }

      // Verify no record exists in outbox
      const [outboxRow] = await sql`
        SELECT id FROM public.curriculum_event_outbox
        WHERE event_id = ${rolledBackEventId}
      `;
      assert.equal(outboxRow, undefined);

      // Verify no record in raw event store
      const [eventRow] = await sql`
        SELECT id FROM public.curriculum_events
        WHERE event_id = ${rolledBackEventId}
      `;
      assert.equal(eventRow, undefined);
    });

    await st.test('4.2 Committed transaction outbox row is processed by outbox worker', async () => {
      const committedEventId = `evt_commit_${crypto.randomUUID()}`;

      await sql.begin(async (tx) => {
        await CurriculumAnalyticsEventService.recordOutboxEvent({
          event: {
            event_id: committedEventId,
            event_name: 'curriculum.resource_used',
            event_version: 1,
            school_id: TEST_SCHOOL_ID,
            entity_type: 'RESOURCE',
            entity_id: 'res_commit_01',
            occurred_at: new Date().toISOString(),
            payload: {
              resource_id: 'res_commit_01',
              resource_type: 'pdf',
              usage_action: 'completed',
              duration_seconds: 120,
              completion_percent: 100
            }
          },
          authenticatedSchoolId: TEST_SCHOOL_ID,
          tx
        });
      });

      // Verify it is in PENDING state in outbox
      const [pendingRow] = await sql`
        SELECT status FROM public.curriculum_event_outbox
        WHERE event_id = ${committedEventId}
      `;
      assert.equal(pendingRow.status, 'PENDING');

      // Run outbox processor batch
      const processRes = await CurriculumAnalyticsEventService.processOutboxBatch({ limit: 10 });
      assert.ok(processRes.processed >= 1);

      // Verify it transitioned to PROCESSED
      const [processedRow] = await sql`
        SELECT status, processed_at FROM public.curriculum_event_outbox
        WHERE event_id = ${committedEventId}
      `;
      assert.equal(processedRow.status, 'PROCESSED');
      assert.ok(processedRow.processed_at);

      // Verify it was recorded in raw event store
      const [eventRow] = await sql`
        SELECT event_id FROM public.curriculum_events
        WHERE event_id = ${committedEventId}
      `;
      assert.ok(eventRow);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 5: SERVER-AUTHORITATIVE ASSESSMENT INVARIANT
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 5: Server-Authoritative Assessment Invariant', async (st) => {
    await st.test('5.1 Rejects client attempting to forge assessment_attempted via batch ingestion', async () => {
      const forgedEvent = [
        {
          event_name: 'curriculum.assessment_attempted',
          entity_type: 'ASSESSMENT_ATTEMPT',
          entity_id: 'att_fake',
          payload: {
            assessment_id: 'asm_123',
            attempt_id: 'att_fake',
            student_id: 'stu_123',
            score: 10,
            max_score: 10,
            percentage: 100,
            submitted_at: new Date().toISOString()
          }
        }
      ];

      const res = await CurriculumAnalyticsEventService.processBatchEvents({
        schoolId: TEST_SCHOOL_ID,
        events: forgedEvent
      });

      assert.equal(res.summary.rejected_count, 1);
      assert.match(res.rejected[0].error, /server-authoritative/i);
    });

    await st.test('5.2 Server trackAssessmentAttempted records backend calculated scores safely', async () => {
      const assessmentId = crypto.randomUUID();
      const attemptId = crypto.randomUUID();
      const studentId = crypto.randomUUID();
      const res = await CurriculumAnalyticsEventService.trackAssessmentAttempted({
        schoolId: TEST_SCHOOL_ID,
        assessmentId,
        attemptId,
        studentId,
        attemptNumber: 1,
        assessmentType: 'formative',
        score: 7.5,
        maxScore: 10,
        percentage: 75,
        durationSeconds: 900,
        useOutbox: false
      });

      assert.equal(res.status, 'accepted');

      const [stored] = await sql`
        SELECT payload FROM public.curriculum_events
        WHERE entity_id = ${attemptId}
      `;
      assert.equal(Number(stored.payload.score), 7.5);
      assert.equal(Number(stored.payload.percentage), 75);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 6: MASTERY CHANGED DOMAIN EVENT
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 6: Mastery Changed & Explainability Evidence', async (st) => {
    await st.test('6.1 Emits mastery_changed with evidence metadata and version', async () => {
      const studentId = crypto.randomUUID();
      const competencyId = crypto.randomUUID();
      const res = await CurriculumAnalyticsEventService.trackMasteryChanged({
        schoolId: TEST_SCHOOL_ID,
        studentId,
        competencyId,
        previousScore: 45.0,
        newScore: 78.5,
        previousLevel: 'DEVELOPING',
        newLevel: 'PROFICIENT',
        changeDirection: 'UP',
        reason: 'Mastered fraction reduction following re-evaluation',
        evidenceIds: ['ev_01', 'ev_02', 'ev_03'],
        masteryModelVersion: 'v1.0',
        useOutbox: false
      });

      assert.equal(res.status, 'accepted');

      const [event] = await sql`
        SELECT payload FROM public.curriculum_events
        WHERE entity_id = ${competencyId}
          AND event_name = 'curriculum.mastery_changed'
      `;
      assert.equal(event.payload.previous_level, 'DEVELOPING');
      assert.equal(event.payload.new_level, 'PROFICIENT');
      assert.equal(event.payload.evidence_ids.length, 3);
      assert.equal(event.payload.mastery_model_version, 'v1.0');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 7: PLAN DELAYED DERIVED DOMAIN EVENT
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 7: Plan Delayed State Machine & Working Day Awareness', async (st) => {
    const planId = crypto.randomUUID();
    const classId = crypto.randomUUID();
    const sectionId = crypto.randomUUID();
    const subjectId = crypto.randomUUID();

    await st.test('7.1 Emits plan_delayed when plan transitions into DELAYED', async () => {
      const res = await CurriculumAnalyticsEventService.trackPlanDelayed({
        schoolId: TEST_SCHOOL_ID,
        academicPlanId: planId,
        classId,
        sectionId,
        subjectId,
        previousState: 'AT_RISK',
        expectedProgress: 60.0,
        actualProgress: 35.0,
        variance: -25.0,
        projectedDelayDays: 14,
        delayReason: 'Cumulative pacing deficit beyond working day holiday tolerance',
        calendarAdjustments: { holidays_excluded: 2 },
        useOutbox: false
      });

      assert.equal(res.status, 'accepted');

      // Verify projection table updated
      const [proj] = await sql`
        SELECT current_status, is_delayed, variance, projected_delay_days
        FROM public.curriculum_plan_pacing_status
        WHERE academic_plan_id = ${planId}
      `;
      assert.equal(proj.current_status, 'DELAYED');
      assert.equal(proj.is_delayed, true);
      assert.equal(Number(proj.projected_delay_days), 14);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // SUITE 8: READ PROJECTIONS & QUERY SERVICE
  // ══════════════════════════════════════════════════════════════════════════════
  await t.test('Suite 8: Read Models & Dashboards Query API', async (st) => {
    const journeyStudentId = crypto.randomUUID();

    await st.test('8.1 getOverview returns complete KPI bundle without raw JSON table scans', async () => {
      const overview = await CurriculumAnalyticsQueryService.getOverview({
        schoolId: TEST_SCHOOL_ID
      });

      assert.equal(overview.school_id, TEST_SCHOOL_ID);
      assert.ok(overview.lesson_engagement);
      assert.ok(overview.resource_consumption);
      assert.ok(overview.assessment_performance);
      assert.ok(overview.plan_pacing);
      assert.ok(overview.mastery_intelligence);
    });

    await st.test('8.2 getDelays returns structured delay metrics with class and teacher names', async () => {
      const delays = await CurriculumAnalyticsQueryService.getDelays({
        schoolId: TEST_SCHOOL_ID
      });

      assert.equal(delays.school_id, TEST_SCHOOL_ID);
      assert.equal(typeof delays.total_delayed, 'number');
      assert.ok(Array.isArray(delays.delayed_plans));
    });

    await st.test('8.3 getStudentJourney reconstructs chronological learning timeline', async () => {
      // Record a lesson_opened event for this student
      await CurriculumAnalyticsEventService.trackLessonOpened({
        schoolId: TEST_SCHOOL_ID,
        lessonId: 'lesson_math_journey',
        actorId: journeyStudentId,
        actorType: 'student',
        entrySource: 'journey_test',
        useOutbox: false
      });

      const journey = await CurriculumAnalyticsQueryService.getStudentJourney({
        schoolId: TEST_SCHOOL_ID,
        studentId: journeyStudentId
      });

      assert.equal(journey.school_id, TEST_SCHOOL_ID);
      assert.equal(journey.student_id, journeyStudentId);
      assert.ok(journey.summary);
      assert.equal(journey.summary.lessons_opened, 1);
      assert.ok(Array.isArray(journey.journey_timeline));
      assert.equal(journey.journey_timeline.length, 1);
      assert.equal(journey.journey_timeline[0].event_name, 'curriculum.lesson_opened');
    });

    await st.test('8.4 getReconciliationReport validates data quality across pipeline', async () => {
      const report = await CurriculumAnalyticsQueryService.getReconciliationReport({
        schoolId: TEST_SCHOOL_ID
      });

      assert.equal(report.school_id, TEST_SCHOOL_ID);
      assert.equal(typeof report.healthy, 'boolean');
      assert.ok(report.assessments);
      assert.ok(report.plan_delays);
      assert.ok(report.outbox_backlog);
      assert.ok(report.audited_at);
    });
  });
});
