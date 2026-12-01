import { z } from 'zod';

/**
 * Curriculum Analytics & Event Backbone: Event Contracts & Vocabulary
 * 
 * Version: 1.0.0
 * Canonical Events:
 * 1. curriculum.lesson_opened
 * 2. curriculum.resource_used
 * 3. curriculum.assessment_attempted
 * 4. curriculum.mastery_changed
 * 5. curriculum.plan_delayed
 */

export const CURRICULUM_EVENT_NAMES = [
  'curriculum.lesson_opened',
  'curriculum.resource_used',
  'curriculum.assessment_attempted',
  'curriculum.mastery_changed',
  'curriculum.plan_delayed'
];

export const CURRENT_EVENT_VERSION = 1;

// ══════════════════════════════════════════════════════════════════════════════
// 1. EVENT PAYLOAD SCHEMAS
// ══════════════════════════════════════════════════════════════════════════════

export const LessonOpenedPayloadSchema = z.object({
  lesson_id: z.string().min(1, 'lesson_id is required'),
  chapter_id: z.string().optional().nullable(),
  subject_id: z.string().optional().nullable(),
  grade_id: z.string().optional().nullable(),
  class_id: z.string().optional().nullable(),
  actor_type: z.enum(['student', 'teacher', 'admin', 'parent', 'system']).default('student'),
  entry_source: z.string().min(1).default('direct_navigation')
}).strict();

export const ResourceUsedPayloadSchema = z.object({
  resource_id: z.string().min(1, 'resource_id is required'),
  resource_type: z.enum([
    'video', 'pdf', 'image', 'worksheet', 'interactive',
    'audio', 'link', 'presentation', 'document', 'simulation'
  ]),
  lesson_id: z.string().optional().nullable(),
  usage_action: z.enum(['opened', 'started', 'progressed', 'completed', 'downloaded']).default('opened'),
  duration_seconds: z.number().nonnegative().optional().nullable(),
  completion_percent: z.number().min(0).max(100).optional().nullable()
}).strict();

export const AssessmentAttemptedPayloadSchema = z.object({
  assessment_id: z.string().min(1, 'assessment_id is required'),
  attempt_id: z.string().min(1, 'attempt_id is required'),
  student_id: z.string().min(1, 'student_id is required'),
  attempt_number: z.number().int().min(1).default(1),
  assessment_type: z.string().min(1).default('formative'),
  score: z.number().min(0, 'score cannot be negative'),
  max_score: z.number().positive('max_score must be positive'),
  percentage: z.number().min(0).max(100, 'percentage must be between 0 and 100'),
  status: z.string().min(1).default('evaluated'),
  duration_seconds: z.number().nonnegative().optional().nullable(),
  submitted_at: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}T/))
}).strict();

export const MasteryChangedPayloadSchema = z.object({
  student_id: z.string().min(1, 'student_id is required'),
  competency_id: z.string().min(1, 'competency_id is required'),
  previous_score: z.number().min(0).max(100).optional().nullable(),
  new_score: z.number().min(0).max(100),
  previous_level: z.string().optional().nullable(),
  new_level: z.string().min(1),
  change_direction: z.enum(['UP', 'DOWN', 'MAINTAINED', 'INITIAL']),
  reason: z.string().min(1),
  evidence_ids: z.array(z.string()).default([]),
  mastery_model_version: z.string().min(1).default('v1.0')
}).strict();

export const PlanDelayedPayloadSchema = z.object({
  academic_plan_id: z.string().min(1, 'academic_plan_id is required'),
  class_id: z.string().min(1),
  section_id: z.string().min(1),
  subject_id: z.string().min(1),
  teacher_id: z.string().optional().nullable(),
  previous_state: z.string().min(1).default('ON_TRACK'),
  new_state: z.literal('DELAYED'),
  expected_progress: z.number().min(0).max(100),
  actual_progress: z.number().min(0).max(100),
  variance: z.number(),
  projected_delay_days: z.number().int().nonnegative(),
  delay_reason: z.string().min(1),
  calendar_adjustments: z.record(z.any()).optional().nullable()
}).strict();

export const PayloadSchemaMap = {
  'curriculum.lesson_opened': LessonOpenedPayloadSchema,
  'curriculum.resource_used': ResourceUsedPayloadSchema,
  'curriculum.assessment_attempted': AssessmentAttemptedPayloadSchema,
  'curriculum.mastery_changed': MasteryChangedPayloadSchema,
  'curriculum.plan_delayed': PlanDelayedPayloadSchema
};

// ══════════════════════════════════════════════════════════════════════════════
// 2. UNIFIED EVENT ENVELOPE SCHEMA
// ══════════════════════════════════════════════════════════════════════════════

export const CurriculumEventEnvelopeSchema = z.object({
  event_id: z.string().min(1, 'event_id is required'),
  event_name: z.enum([
    'curriculum.lesson_opened',
    'curriculum.resource_used',
    'curriculum.assessment_attempted',
    'curriculum.mastery_changed',
    'curriculum.plan_delayed'
  ]),
  event_version: z.number().int().min(1).default(CURRENT_EVENT_VERSION),
  school_id: z.number().int().positive('school_id must be a positive integer'),
  academic_year_id: z.string().optional().nullable(),
  actor_id: z.string().optional().nullable(),
  actor_role: z.string().optional().nullable(),
  entity_type: z.string().min(1, 'entity_type is required'),
  entity_id: z.string().min(1, 'entity_id is required'),
  session_id: z.string().optional().nullable(),
  correlation_id: z.string().optional().nullable(),
  source_app: z.string().min(1).default('schoolims_web'),
  source_version: z.string().optional().nullable().default('1.0.0'),
  occurred_at: z.string().min(1, 'occurred_at timestamp is required'),
  received_at: z.string().optional().nullable(),
  payload: z.record(z.any())
});

// PII Keys that must never be stored in analytics event payloads
const DISALLOWED_PII_KEYS = [
  'student_name', 'name', 'first_name', 'last_name', 'full_name',
  'phone', 'phone_number', 'mobile', 'email', 'parent_email',
  'parent_phone', 'address', 'aadhaar', 'pen_number', 'guardian_name'
];

/**
 * Strips any sensitive PII fields from payload objects.
 */
export function sanitizePayloadForPrivacy(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const clean = { ...payload };
  for (const piiKey of DISALLOWED_PII_KEYS) {
    if (piiKey in clean) {
      delete clean[piiKey];
    }
  }
  return clean;
}

/**
 * Validates a curriculum event envelope and its specific typed payload.
 * Throws ZodError on validation failure.
 */
export function validateCurriculumEvent(rawEvent, authenticatedSchoolId = null) {
  // 1. Validate envelope base
  const envelope = CurriculumEventEnvelopeSchema.parse(rawEvent);

  // 2. Strict tenant verification if authenticatedSchoolId is passed
  if (authenticatedSchoolId !== null && Number(envelope.school_id) !== Number(authenticatedSchoolId)) {
    const err = new Error(`Tenant mismatch: Event school_id (${envelope.school_id}) does not match authenticated tenant (${authenticatedSchoolId})`);
    err.code = 'CROSS_TENANT_FORBIDDEN';
    err.statusCode = 403;
    throw err;
  }

  // 3. Ensure supported event version
  if (envelope.event_version !== CURRENT_EVENT_VERSION) {
    const err = new Error(`Unsupported event_version ${envelope.event_version}. Supported version: ${CURRENT_EVENT_VERSION}`);
    err.code = 'UNSUPPORTED_EVENT_VERSION';
    err.statusCode = 400;
    throw err;
  }

  // 4. Validate event-specific payload
  const payloadSchema = PayloadSchemaMap[envelope.event_name];
  if (!payloadSchema) {
    const err = new Error(`Unknown event_name: ${envelope.event_name}`);
    err.code = 'UNKNOWN_EVENT_NAME';
    err.statusCode = 400;
    throw err;
  }

  const cleanPayload = sanitizePayloadForPrivacy(envelope.payload);
  const validatedPayload = payloadSchema.parse(cleanPayload);

  return {
    ...envelope,
    payload: validatedPayload,
    received_at: envelope.received_at || new Date().toISOString()
  };
}
