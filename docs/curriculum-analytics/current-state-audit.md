# SchoolIMS Curriculum Analytics & Event Instrumentation: Current-State Audit

**Document Version:** 1.0.0  
**Date:** September 25, 2026  
**Auditor:** Principal Backend Engineer & Analytics Architect  
**Scope:** Existing Production SchoolIMS Platform (Backend, Database, Frontend Mobile/Web, Offline Queues)  
**Testing Tenant:** `school_id = 1`

---

## 1. Executive Summary

This audit establishes the baseline architecture of the SchoolIMS production system before introducing the **Curriculum Analytics & Event Instrumentation Platform**. 

SchoolIMS is a mature, multi-tenant school management and learning system with active deployments. It features strict tenant isolation (`school_id`), a dual-portal architecture (Management/Staff Web & Mobile, Student Learning Journey App), structured curriculum versioning, question banks, deterministic remediation, transactional sync outbox, and an academic calendar/planner engine.

The primary objective is to instrument the platform with a unified, production-grade **Curriculum Analytics Event Backbone** capturing five canonical events:
1. `curriculum.lesson_opened`
2. `curriculum.resource_used`
3. `curriculum.assessment_attempted`
4. `curriculum.mastery_changed`
5. `curriculum.plan_delayed`

This audit inspects authoritative data flows, schemas, services, offline sync engines, security barriers, and background job processors to guarantee that the new analytics backbone introduces zero regressions, zero tenant leakage, and zero transactional vulnerabilities.

---

## 2. System Architecture & Component Inventory

### 2.1 Technology Stack Baseline
- **Runtime & Language:** Node.js (>=18.18.0) using ECMAScript Modules (`"type": "module"`).
- **Framework:** Express 5.2.1 with JSON/URL-encoded body parsers, cookie parsers, compression, and Helmet.
- **Database Engine:** PostgreSQL 17.6 with Supabase connection pooling (IPv4 preferred, `max_pipeline: 1` configured for PgBouncer/Supavisor safety).
- **Database Drivers:** 
  - `postgres` (postgres.js) for high-performance parameterized tagged SQL queries (`sql\`...\``).
  - `@supabase/supabase-js` (2.90.1) for administrative and storage operations.
  - `pg` (8.20.0) for connection pooling and compatibility.
- **Queue & Job Infrastructure:** `pg-boss` (9.0.3) for background workers; custom transactional outboxes (`sync_change_log`, `support_message_notification_outbox`, `learning_sync_queue`).
- **Frontend Stack:** React Native / Expo Web & Mobile with WatermelonDB for local offline relational storage and offline mutation queues (`MutationQueueManager`).
- **Validation & Serialization:** Zod, express-validator, date-fns, date-fns-tz.

### 2.2 Database & Table Inventory

| Domain | Relevant Production Tables | Description |
|---|---|---|
| **Multi-Tenancy** | `schools`, `users`, `school_features`, `school_settings` | Multi-tenant tenant boundaries, RBAC roles, feature gating. |
| **Curriculum Structure** | `curricula`, `curriculum_versions`, `curriculum_nodes`, `curriculum_units`, `curriculum_chapters`, `curriculum_topics`, `curriculum_master_lessons` | Hierarchical framework definitions, syllabus versions, learning objectives, and competencies. |
| **Content & Resources** | `content_assets`, `content_asset_variants`, `content_asset_bindings`, `content_access_rules`, `content_download_events`, `student_resource_progress` | Universal asset registry (PDF, Video, Worksheets), variants, role/student scoped permissions, CDN delivery tokens, and telemetry. |
| **Assessment & Pipeline** | `question_bank_items`, `question_competency_mappings`, `assessment_question_snapshots`, `curriculum_v1_assessments`, `assessment_assignments`, `assessment_attempts`, `student_question_responses`, `response_evaluations`, `assessment_results` | Question authoring, frozen publication snapshots, student attempts, autosaved responses, auto/teacher evaluations, and canonical result records. |
| **Mastery Intelligence** | `mastery_evidence`, `student_competency_mastery`, `student_competency_mastery_history`, `competencies`, `learning_outcomes` | Immutable assessment evidence rows, composite multi-factor mastery scores (0-100), categorical mastery bands (`NEEDS_SUPPORT`, `DEVELOPING`, `PROFICIENT`, `MASTERED`, `ADVANCED`), and audit history. |
| **Academic Planner & Calendar** | `academic_plans`, `academic_plan_items`, `academic_progress_events`, `academic_plan_metrics`, `academic_risk_events`, `calendar_events`, `timetable_slots`, `timetable_substitutions` | Class execution pacing, topic schedules, daily teacher execution logs, cached velocity metrics, risk/delay detection, and working day calendar overrides. |
| **Offline & Sync** | `sync_change_log`, `mutation_idempotency`, `learning_sync_queue`, WatermelonDB `mutation_queue` | Durable client-side mutation queue, server idempotent deduplication (SHA-256 fingerprint), and monotonic change streaming. |
| **Command Center & Dashboards** | `management_curriculum_exceptions`, `academic_plan_metrics`, `curriculum_domain_events` | Aggregated coverage, pacing, teacher delivery completion, and critical risk alerts. |

---

## 3. Authoritative Data Flow Tracing

### Flow A: Assessment Attempt -> Evaluation -> Result -> Evidence -> Mastery
```
Student In-Progress Attempt (assessment_attempts)
        │
        ▼ (Autosave Responses)
student_question_responses (linked to assessment_question_snapshots)
        │
        ▼ (Student Submits: AssessmentAttemptService.submitAttempt)
Update assessment_attempts.status = 'submitted'
        │
        ▼ (AssessmentEvaluationEngine.evaluateAttempt)
Deterministic Auto-Score / Teacher Moderation
        │
        ▼
Insert response_evaluations (eval_version, marks_awarded, is_correct)
        │
        ▼ (All questions evaluated)
AssessmentResultService.generateResult
        │
        ▼
Upsert assessment_results (canonical total_score, maximum_score, percentage, competency_breakdown)
Update assessment_attempts.status = 'evaluated' (score, max_score, percentage)
        │
        ▼
MasteryEvidenceService.generateEvidenceForResult
        │
        ▼
Insert mastery_evidence (append-only: score_ratio, marks_awarded, max_marks, evidence_source, algorithm_version)
        │
        ▼
MasteryAggregationEngine.recalculateStudentMastery
        │
        ▼
Upsert student_competency_mastery (mastery_score, mastery_state, confidence, trend, evidence_summary)
Insert student_competency_mastery_history (old_score, new_score, old_state, new_state, trigger_event)
```
*Key Architectural Invariant:* Client devices **never** calculate or submit scores. The client only submits answers (`student_answer`). The backend validates answers against frozen snapshots (`assessment_question_snapshots`), executes auto-grading, persists canonical results, creates evidence, and updates mastery.

---

### Flow B: Academic Plan -> Timetable -> Calendar -> Execution -> Risk & Delay
```
Academic Plan Created (academic_plans)
        │
        ▼
Academic Plan Items Scheduled (academic_plan_items: planned_start_date, planned_end_date, planned_periods)
        │
        ▼
Teacher Classroom Delivery (AcademicProgressService.getTodayExecution)
  - Resolves Timetable Slot (timetable_slots)
  - Checks Daily Substitutions (timetable_substitutions)
  - Resolves Calendar Working Day / Holiday Override (workingDayResolver: resolveSchoolDay)
        │
        ▼ (Teacher 1-Tap Execution / Diary Sync)
Insert academic_progress_events (status: COMPLETED | PARTIALLY_COMPLETED | CONTINUE_NEXT_PERIOD | SKIPPED)
Update academic_plan_items (actual_periods_consumed, completed_at, status)
        │
        ▼ (AcademicAnalyticsService.recalculatePlanMetrics)
Upsert academic_plan_metrics (actual_progress, expected_progress, variance, velocity, projected_delay_days, health_status)
        │
        ▼ (AcademicRiskService.scanAndDetectRisks / Pacing Evaluation)
Detect Delay Condition (Variance < -15%, Projected Delay > 10 Days, or Topic Stalls)
        │
        ▼
Insert academic_risk_events (risk_type: SYLLABUS_DELAY, status: 'ACTIVE')
```
*Key Architectural Invariant:* Plan delay is a **derived domain condition**, not a manual toggle. It is adjusted for authorized school calendar events (holidays, closures, special working days).

---

## 4. Canonical Events Analysis Matrix

| Event Name | Authoritative Trigger | Source Service | Source Table | Client/Server Origin | Required Payload Keys | Duplicate Risk | Offline Risk | Tenant Risk | Recommended Implementation Location |
|---|---|---|---|---|---|---|---|---|---|
| **curriculum.lesson_opened** | Student enters lesson workspace or Teacher starts instructional unit | `studentLearningService` / `academicProgressService` | `student_lesson_progress` / `academic_progress_events` | Client or Server | `lesson_id`, `chapter_id`, `subject_id`, `grade_id`, `class_id`, `actor_type`, `entry_source` | High (UI re-render, tab changes) | High (offline study) | High (client-supplied tenant) | Backend event receiver with client session deduplication & server session logger |
| **curriculum.resource_used** | Media consumption threshold reached (PDF opened, video played >= 10s or completed) | `ContentDeliveryService` / `studentLearningService` | `content_download_events` / `student_resource_progress` | Client or Server | `resource_id`, `resource_type`, `lesson_id`, `usage_action`, `duration_seconds`, `completion_percent` | Medium (multiple opens) | High (offline consumption) | High (asset binding scope) | Content delivery token generator + client progress sync |
| **curriculum.assessment_attempted** | Assessment submission accepted and canonical result computed | `AssessmentAttemptService` / `AssessmentResultService` | `assessment_attempts` / `assessment_results` | **Server Authoritative** | `assessment_id`, `attempt_id`, `student_id`, `attempt_number`, `assessment_type`, `score`, `max_score`, `percentage`, `status`, `duration_seconds`, `submitted_at` | Low (transactional lock) | Zero (emitted upon server commit) | Critical (cross-student/school leakage) | `AssessmentAttemptService.submitAttempt` & `AssessmentResultService.generateResult` transactional hook |
| **curriculum.mastery_changed** | Material change in student mastery band or score delta exceeding threshold | `MasteryAggregationEngine` / `MasteryEvidenceService` | `student_competency_mastery` / `student_competency_mastery_history` | **Server Authoritative** | `student_id`, `competency_id`, `previous_score`, `new_score`, `previous_level`, `new_level`, `change_direction`, `reason`, `evidence_ids`, `mastery_model_version` | Low (diff check against prior state) | Zero (server-side computation) | Critical (student profile boundary) | `MasteryAggregationEngine.recalculateStudentMastery` after DB commit |
| **curriculum.plan_delayed** | Plan pacing metrics transition from `ON_TRACK`/`AT_RISK` to `DELAYED` | `AcademicRiskService` / `AcademicAnalyticsService` | `academic_plan_metrics` / `academic_risk_events` | **Server Authoritative** | `academic_plan_id`, `class_id`, `section_id`, `subject_id`, `teacher_id`, `expected_progress`, `actual_progress`, `variance`, `projected_delay_days`, `delay_reason`, `calendar_adjustments` | High (daily cron re-triggering) | Zero (server calculation) | High (school-scoped academic year) | `AcademicRiskService.scanAndDetectRisks` state machine transition |

---

## 5. Security & Multi-Tenant Enforcement Audit

### 5.1 The Tenant Boundary Contract
SchoolIMS enforces multi-tenancy through a multi-tiered defense:
1. **JWT Verification (`middleware/auth.js`):** Extracts `req.user.schoolId` from verified token claims.
2. **Tenant Middleware (`middleware/schoolId.js`):**
   - Routes in `JWT_SCHOOL_ID_PATHS` ignore client-provided `school_id` and strictly assign `req.schoolId = req.user.schoolId`.
   - On general authenticated routes, if client provides `school_id` and it does not match `req.user.schoolId`, the request is immediately terminated with HTTP `403 Forbidden` (`CROSS_TENANT_FORBIDDEN`).
   - Platform administrators with explicit `platform.cross_school` permission are permitted cross-tenant access for diagnostic tools.
3. **Database Context (`withTenantContext` in `db.js`):**
   - Runs `SELECT set_school_context(numericId)` within transaction boundaries where Row Level Security (RLS) is active.
   - All explicit queries include `WHERE school_id = $n`.

### 5.2 Technical Risks & Vulnerabilities Identified
1. **Client-Provided School ID in Analytics Payloads:**
   - *Risk:* If an event ingestion endpoint trusts `event.school_id` in the JSON body, a compromised client could inject fake engagement metrics into School 2 while authenticated in School 1.
   - *Mitigation:* The centralized analytics ingestion layer MUST strictly override `event.school_id` with `req.schoolId` (the authenticated tenant).
2. **Client-Reported Assessment Scores:**
   - *Risk:* A malicious mobile client calling an analytics endpoint could forge `curriculum.assessment_attempted` claiming a 100% score.
   - *Mitigation:* `curriculum.assessment_attempted` MUST NOT be accepted from client ingestion endpoints. It must originate solely from the server-side `AssessmentResultService`.
3. **PII in Event Payloads:**
   - *Risk:* Accidental logging or indexing of student names, guardian phone numbers, or free-text teacher remarks in analytics stores violates student privacy regulations.
   - *Mitigation:* Event payloads must restrict entity identification strictly to immutable UUIDs (`student_id`, `lesson_id`, `competency_id`). Resolving names will occur at query time through authorized read APIs.

---

## 6. Offline Queue & Idempotency Infrastructure Audit

### 6.1 Existing Offline Assets
1. **Client Queue (`MutationQueueManager`):**
   - Built on WatermelonDB (`mutation_queue` collection).
   - Generates client UUID, SHA-256 payload hash, monotonic `local_sequence`.
   - Supports states: `queued`, `in_flight`, `retry_scheduled`, `dead_letter`.
   - Exponential backoff with random jitter, capped at 30 seconds.
2. **Server Durable Idempotency Registry (`mutation_idempotency` table):**
   - Unique constraint `(school_id, idempotency_key)`.
   - Stores `payload_hash`, `status`, `response_code`, and cached `response_body`.
   - 30-day retention with index on `expires_at`.
3. **Learning Telemetry Queue (`learning_sync_queue` table):**
   - Unique constraint `(school_id, client_uuid)`.
   - Used for offline practice question attempts.

### 6.2 Idempotency Strategy for Analytics Events
- Every event produced by a client (e.g. `lesson_opened`, `resource_used`) must carry a deterministic or client-generated `event_id` (UUIDv4).
- The raw event store (`curriculum_events`) must enforce `UNIQUE (school_id, event_id)` or `UNIQUE (event_id)`.
- When a retry occurs after a network drop, the backend detects the duplicate `event_id`, skips insertion, and returns `status: "duplicate"` with HTTP 200 OK.

---

## 7. Plan Delay & Calendar Working Day Rules

### 7.1 Pacing & Delay Mechanics
- Teaching progress is tracked in `academic_plan_items` and materialized into `academic_plan_metrics`.
- Pacing metrics calculate:
  - `actual_progress`: $\sum \text{weight of completed topics} / \sum \text{total topic weights}$.
  - `expected_progress`: Expected completion based on scheduled timeline.
  - `variance`: $\text{actual\_progress} - \text{expected\_progress}$.
  - `current_velocity`: Topics/periods consumed per elapsed week.
  - `projected_delay_days`: Calendar days between projected finish date and target deadline.
- Delay is categorized into:
  - `ON_TRACK`: Variance $\ge -5\%$.
  - `SLIGHT_DELAY`: Variance between $-5\%$ and $-15\%$.
  - `AT_RISK`: Variance between $-15\%$ and $-25\%$ or projected delay $> 10$ days.
  - `DELAYED` (Critical): Variance $< -25\%$ or projected delay $> 21$ days.

### 7.2 Calendar and Holiday Adjustments
- `workingDayResolver.js` queries `calendar_events` for `HOLIDAY`, `VACATION`, `SPECIAL_WORKING_DAY`.
- If a school holiday occurs, instructional time is frozen: no delay penalty may accrue against the teacher.
- The `curriculum.plan_delayed` domain event must only fire when a plan transitions into `DELAYED` status from a non-delayed status, preventing redundant daily event spam.

---

## 8. Implementation Recommendations & Action Plan

1. **Create Unified Append-Only Raw Event Store (`curriculum_events`):**
   - Migration `20260925_v463_curriculum_analytics_backbone.sql`.
   - Fields: `id`, `event_id`, `event_name`, `event_version`, `school_id`, `academic_year_id`, `actor_id`, `actor_role`, `entity_type`, `entity_id`, `session_id`, `correlation_id`, `source_app`, `source_version`, `payload` (JSONB), `occurred_at`, `received_at`, `created_at`.
   - Transactional outbox table `curriculum_event_outbox` for reliable server-side domain events.
2. **Implement Analytics Event Envelope & Typed Schema Validation:**
   - Schema validation with Zod for all 5 canonical events.
   - Version contract: `event_version = 1`.
3. **Build Central Analytics Event Service (`services/curriculumAnalyticsEventService.js`):**
   - Strongly typed methods for tracking each canonical event.
   - Built-in tenant verification, deduplication, and transactional outbox writing.
4. **Implement Batch Ingestion Endpoint (`POST /api/v1/curriculum/analytics/events/batch`):**
   - Strict tenant enforcement (`req.schoolId`).
   - Idempotent deduplication via `event_id`.
   - Bulk insertion with per-event status reporting (`accepted`, `duplicate`, `rejected`).
5. **Create Analytics Read Models (Projections):**
   - `curriculum_lesson_engagement_daily`
   - `curriculum_resource_usage_daily`
   - `curriculum_student_assessment_summary`
   - `curriculum_plan_pacing_status`
   - `curriculum_teacher_progress_summary`
6. **Implement Analytics Read APIs:**
   - Endpoints under `/api/v1/curriculum/analytics/*` scoped by school tenant and role permissions.
7. **Automated Testing Suite:**
   - Unit tests for validation, schema, and thresholds.
   - Integration tests verifying domain actions create proper events and projections.
   - Multi-tenant security tests verifying cross-tenant isolation with test tenant `school_id = 1`.
