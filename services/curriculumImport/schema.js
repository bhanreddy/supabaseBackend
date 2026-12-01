import { z } from 'zod';

export const PipelineSchoolIdSchema = z.number().int().positive().safe();
export const SUPPORTED_SCHEMA_VERSIONS = ['1.0.0'];

/**
 * Zod schema for Source Citations & Educational Provenance
 */
export const SourceCitationSchema = z.object({
  source_key: z.string().min(1, 'source_key is required'),
  source_title: z.string().min(1, 'source_title is required'),
  publisher_or_author: z.string().optional().nullable(),
  url_or_identifier: z.string().optional().nullable(),
  locator: z.string().optional().nullable(), // e.g. "Chapter 3, Page 42"
  retrieval_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'retrieval_date must be YYYY-MM-DD').optional().nullable(),
  checksum: z.string().optional().nullable(),
  excerpt_or_note: z.string().optional().nullable(),
  provenance_type: z.enum(['sourced', 'inferred', 'illustrative']).default('sourced')
});

/**
 * Node Entity Schema (Unit -> Chapter -> Lesson)
 */
export const NodeEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  type: z.enum(['unit', 'chapter', 'lesson']),
  parent_key: z.string().optional().nullable(),
  sequence: z.number().int().min(1).default(1),
  title: z.string().min(1, 'title is required'),
  description: z.string().optional().nullable(),
  estimated_periods: z.number().int().min(1).default(1),
  metadata: z.record(z.unknown()).default({}),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Competency Schema
 */
export const CompetencyEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  code: z.string().min(1, 'code is required'),
  name: z.string().min(1, 'name is required'),
  category: z.string().min(1, 'category is required'),
  description: z.string().optional().nullable(),
  status: z.enum(['active', 'draft', 'archived']).default('active'),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Learning Outcome Schema
 */
export const LearningOutcomeEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  node_key: z.string().min(1, 'node_key is required'),
  competency_key: z.string().optional().nullable(),
  code: z.string().min(1, 'code is required'),
  statement: z.string().min(1, 'statement is required'),
  domain: z.enum(['knowledge', 'understanding', 'application', 'analysis', 'evaluation', 'creation', 'skill', 'attitude']).default('knowledge'),
  bloom_level: z.enum(['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create']).optional().nullable(),
  expected_mastery_percentage: z.number().min(0).max(100).default(80.0),
  measurable: z.boolean().default(true),
  sequence: z.number().int().min(1).default(1),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Lesson Activity Schema
 */
export const LessonActivitySchema = z.object({
  title: z.string().min(1, 'activity title is required'),
  duration_minutes: z.number().int().min(1).default(15),
  description: z.string().optional().nullable(),
  activity_type: z.enum(['individual', 'group', 'whole_class', 'peer_work', 'lab', 'demonstration']).default('group'),
  resources_needed: z.array(z.string()).default([])
});

/**
 * Lesson Plan Schema
 */
export const LessonPlanEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  lesson_key: z.string().min(1, 'lesson_key is required'),
  title: z.string().min(1, 'title is required'),
  duration_minutes: z.number().int().min(1).default(45),
  teaching_mode: z.enum(['classroom', 'activity', 'project', 'lab', 'hybrid', 'digital']).default('classroom'),
  introduction: z.union([z.string(), z.record(z.unknown())]).optional().nullable(),
  activities: z.array(LessonActivitySchema).default([]),
  guided_practice: z.union([z.string(), z.record(z.unknown())]).optional().nullable(),
  independent_practice: z.union([z.string(), z.record(z.unknown())]).optional().nullable(),
  differentiation: z.record(z.unknown()).optional().nullable(),
  teacher_notes: z.string().optional().nullable(),
  outcome_keys: z.array(z.string()).default([]),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Question Schema
 */
export const AssessmentQuestionSchema = z.object({
  question: z.string().min(1, 'question text is required'),
  type: z.enum([
    'mcq', 'multiple_select', 'true_false', 'fill_blank', 'match',
    'short_answer', 'long_answer', 'numeric', 'oral', 'practical',
    'activity', 'project', 'observation'
  ]).default('short_answer'),
  options: z.union([z.array(z.unknown()), z.record(z.unknown())]).optional().nullable(),
  correct_answer: z.unknown().optional().nullable(),
  marks: z.number().min(0.5).default(1.0),
  difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
  sequence: z.number().int().min(1).default(1),
  outcome_keys: z.array(z.string()).default([])
});

/**
 * Assessment Schema
 */
export const AssessmentEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  node_key: z.string().min(1, 'node_key is required'),
  title: z.string().min(1, 'title is required'),
  type: z.enum(['diagnostic', 'formative', 'summative', 'quiz', 'worksheet', 'project', 'oral', 'activity', 'homework', 'observation']).default('formative'),
  delivery_mode: z.enum(['offline', 'online', 'hybrid']).default('offline'),
  total_marks: z.number().min(0).optional().nullable(),
  passing_marks: z.number().min(0).optional().nullable(),
  duration_minutes: z.number().int().min(1).optional().nullable(),
  instructions: z.string().optional().nullable(),
  outcome_keys: z.array(z.string()).default([]),
  questions: z.array(AssessmentQuestionSchema).default([]),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Resource Attachment Reference Schema
 */
export const ResourceAttachmentSchema = z.object({
  entity_type: z.enum(['curriculum', 'grade', 'subject', 'unit', 'chapter', 'lesson', 'lesson_plan', 'activity', 'assessment', 'question', 'outcome']),
  entity_key: z.string().min(1, 'entity_key is required'),
  purpose: z.enum(['student_material', 'teacher_guide', 'worksheet', 'reference', 'multimedia']).default('student_material'),
  sequence: z.number().int().min(1).default(1)
});

/**
 * Learning Resource Schema
 */
export const LearningResourceEntitySchema = z.object({
  external_key: z.string().min(1, 'external_key is required'),
  title: z.string().min(1, 'title is required'),
  description: z.string().optional().nullable(),
  resource_type: z.enum(['pdf', 'image', 'video', 'audio', 'worksheet', 'presentation', 'external_link', 'interactive', 'teacher_guide', 'student_material']).default('worksheet'),
  storage_provider: z.enum(['r2', 'supabase', 'external']).default('external'),
  external_url: z.string().url('external_url must be a valid URL').optional().nullable(),
  mime_type: z.string().optional().nullable(),
  size_bytes: z.number().int().min(0).optional().nullable(),
  checksum: z.string().optional().nullable(),
  attachments: z.array(ResourceAttachmentSchema).default([]),
  school_id: PipelineSchoolIdSchema.optional(),
  source_citation: SourceCitationSchema.optional().nullable()
});

/**
 * Review Metadata Schema
 */
export const ReviewMetadataSchema = z.object({
  reviewer_name: z.string().optional().nullable(),
  reviewer_role: z.string().optional().nullable(),
  reviewed_at: z.string().optional().nullable(),
  review_notes: z.string().optional().nullable(),
  checklist: z.array(z.string()).default([]),
  // Declaring "status": "approved" does not bypass the pipeline; status remains draft
  declared_approval: z.boolean().default(false)
});

/**
 * Root Curriculum Header Schema
 */
export const CurriculumHeaderSchema = z.object({
  code: z.string().min(1, 'curriculum code is required'),
  name: z.string().min(1, 'curriculum name is required'),
  description: z.string().optional().nullable(),
  academic_year: z.string().min(1, 'academic_year is required'), // e.g. "2026 - 27"
  board_or_framework: z.string().min(1, 'board_or_framework is required'), // e.g. "NCERT"
  grade: z.string().min(1, 'grade is required'), // e.g. "GRADE_1" or "1"
  subject: z.string().min(1, 'subject is required'), // e.g. "MATH" or "Mathematics"
  default_language: z.string().min(2).max(10).default('en'),
  intended_release_version: z.string().regex(/^\d+\.\d+\.\d+$/, 'intended_release_version must be semver e.g. 1.0.0').default('1.0.0')
});

/**
 * Complete Research Package Contract Schema (v1.0.0)
 */
export const ResearchPackageContractSchema = z.object({
  schema_version: z.literal('1.0.0'),
  package_key: z.string().regex(/^[a-z0-9_-]+$/i, 'package_key must be alphanumeric with dashes or underscores'),
  package_version: z.string().regex(/^\d+\.\d+\.\d+$/, 'package_version must be semver e.g. 1.0.0'),
  school_id: PipelineSchoolIdSchema,
  curriculum: CurriculumHeaderSchema,
  entities: z.object({
    nodes: z.array(NodeEntitySchema).min(1, 'At least one node is required'),
    competencies: z.array(CompetencyEntitySchema).default([]),
    learning_outcomes: z.array(LearningOutcomeEntitySchema).default([]),
    lesson_plans: z.array(LessonPlanEntitySchema).default([]),
    assessments: z.array(AssessmentEntitySchema).default([]),
    resources: z.array(LearningResourceEntitySchema).default([])
  }),
  provenance: z.array(SourceCitationSchema).default([]),
  review_metadata: ReviewMetadataSchema.default({})
}).strict(); // Disallows unmodeled top-level structural fields
