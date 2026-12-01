import express from 'express';
import { requireAuth, requireAnyPermission } from '../middleware/auth.js';
import { sendSuccess, sendError } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import CurriculumDomainService from '../services/curriculumDomainService.js';
import CurriculumAssignmentService from '../services/curriculumAssignmentService.js';
import CurriculumOverrideService from '../services/curriculumOverrideService.js';
import CurriculumConflictEngine from '../services/curriculumConflictEngine.js';
import EffectiveCurriculumResolver from '../services/effectiveCurriculumResolver.js';

const router = express.Router();

// Permissions matrix
const CURRICULUM_VIEW = ['curriculum.view', 'academics.view', 'academics.manage'];
const CURRICULUM_CREATE = ['curriculum.create', 'curriculum.manage', 'academics.manage'];
const CURRICULUM_PUBLISH = ['curriculum.publish', 'curriculum.manage', 'academics.manage'];
const CURRICULUM_ASSIGN = ['curriculum.school.assign', 'academics.manage'];
const CURRICULUM_UPGRADE = ['curriculum.school.upgrade', 'academics.manage'];
const CURRICULUM_ROLLBACK = ['curriculum.school.rollback', 'academics.manage'];
const CURRICULUM_OVERRIDE = ['curriculum.school.override.create', 'curriculum.school.override.manage', 'academics.manage'];

// Middleware to sanitize tenant schoolId
router.use((req, _res, next) => {
  if (req.user?.schoolId) {
    req.schoolId = req.user.schoolId;
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    delete req.body.school_id;
    delete req.body.schoolId;
  }
  if (req.query && typeof req.query === 'object') {
    delete req.query.school_id;
    delete req.query.schoolId;
  }
  next();
});

// ══════════════════════════════════════════════════════════════════════════════
// 1. CURRICULUM FRAMEWORKS & VERSIONS
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/frameworks
 * List curriculum frameworks accessible to current school
 */
router.get('/frameworks', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { board, curriculum_type, status } = req.query;
  const curricula = await CurriculumDomainService.listCurricula({
    schoolId: req.schoolId,
    board,
    curriculumType: curriculum_type,
    status
  });
  return sendSuccess(res, req.schoolId, curricula, 'Curriculum frameworks retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/frameworks/:id
 * Get details of a single curriculum framework with version list
 */
router.get('/frameworks/:id', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const curriculum = await CurriculumDomainService.getCurriculumById({
    schoolId: req.schoolId,
    curriculumId: req.params.id
  });

  if (!curriculum) {
    return sendError(res, 404, 'Curriculum framework not found');
  }

  return sendSuccess(res, req.schoolId, curriculum, 'Curriculum framework retrieved successfully');
}));

/**
 * POST /api/v1/curriculum/frameworks
 * Create a new school-specific curriculum framework (or global if super-admin)
 */
router.post('/frameworks', requireAuth, requireAnyPermission(CURRICULUM_CREATE), asyncHandler(async (req, res) => {
  const { code, name, description, curriculum_type, board_or_framework, default_language, metadata } = req.body;

  if (!code || !name) {
    return sendError(res, 400, 'Code and name are required');
  }

  const isSuperAdmin = req.user?.is_super_admin === true || req.user?.roles?.includes('super_admin');
  const isGlobal = isSuperAdmin && req.body.is_global === true;

  const created = await CurriculumDomainService.createCurriculum({
    schoolId: req.schoolId,
    isGlobal,
    data: { code, name, description, curriculum_type, board_or_framework, default_language, metadata },
    userId: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, created, 'Curriculum framework created successfully', 201);
}));

/**
 * POST /api/v1/curriculum/frameworks/:id/versions
 * Create a new draft version for a curriculum framework
 */
router.post('/frameworks/:id/versions', requireAuth, requireAnyPermission(CURRICULUM_CREATE), asyncHandler(async (req, res) => {
  const { version_label, effective_from, effective_to, created_from_version_id, change_summary, metadata } = req.body;

  const version = await CurriculumDomainService.createVersion({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: { version_label, effective_from, effective_to, created_from_version_id, change_summary, metadata },
    userId: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, version, 'Curriculum draft version created successfully', 201);
}));

/**
 * POST /api/v1/curriculum/versions/:id/publish
 * Publish a curriculum version (making it immutable)
 */
router.post('/versions/:id/publish', requireAuth, requireAnyPermission(CURRICULUM_PUBLISH), asyncHandler(async (req, res) => {
  const published = await CurriculumDomainService.publishVersion({
    schoolId: req.schoolId,
    versionId: req.params.id
  });

  return sendSuccess(res, req.schoolId, published, 'Curriculum version published successfully');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 2. CURRICULUM TREE API (Optimized zero N+1 query)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/versions/:id/tree
 * High-speed hierarchical curriculum tree
 * Query params: ?gradeId=...&subjectId=...&includeOutcomes=true&includeActivities=true&includeResources=true
 */
router.get('/versions/:id/tree', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { grade_id, subject_id, include_outcomes, include_activities, include_resources } = req.query;

  const tree = await CurriculumDomainService.getCurriculumTree({
    schoolId: req.schoolId,
    curriculumVersionId: req.params.id,
    gradeId: grade_id || null,
    subjectId: subject_id || null,
    includeOutcomes: include_outcomes === 'true' || include_outcomes === '1',
    includeActivities: include_activities === 'true' || include_activities === '1',
    includeResources: include_resources === 'true' || include_resources === '1'
  });

  return sendSuccess(res, req.schoolId, tree, 'Curriculum tree retrieved successfully');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 3. GRADES, SUBJECTS, & OFFERINGS
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/grades
 * List standardized grades (Nursery through Grade 12)
 */
router.get('/grades', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const grades = await CurriculumDomainService.listGrades({ schoolId: req.schoolId });
  return sendSuccess(res, req.schoolId, grades, 'Grades retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/subjects
 * List standardized curriculum subjects
 */
router.get('/subjects', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { subject_type } = req.query;
  const subjects = await CurriculumDomainService.listSubjects({
    schoolId: req.schoolId,
    subjectType: subject_type
  });
  return sendSuccess(res, req.schoolId, subjects, 'Subjects retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/offerings
 * List curriculum offerings (GradeSubject associations)
 */
router.get('/offerings', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { curriculum_version_id, grade_id, subject_id } = req.query;
  const offerings = await CurriculumDomainService.listOfferings({
    schoolId: req.schoolId,
    curriculumVersionId: curriculum_version_id,
    gradeId: grade_id,
    subjectId: subject_id
  });
  return sendSuccess(res, req.schoolId, offerings, 'Curriculum offerings retrieved successfully');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 4. LEARNING OUTCOMES & PEDAGOGICAL ASSETS
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/objectives
 * List measurable learning outcomes
 */
router.get('/objectives', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { domain, bloom_level } = req.query;
  const objectives = await CurriculumDomainService.listObjectives({
    schoolId: req.schoolId,
    domain,
    bloomLevel: bloom_level
  });
  return sendSuccess(res, req.schoolId, objectives, 'Objectives retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/competencies
 * List longitudinal competencies
 */
router.get('/competencies', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { progression_stage, domain } = req.query;
  const competencies = await CurriculumDomainService.listCompetencies({
    schoolId: req.schoolId,
    progressionStage: progression_stage,
    domain
  });
  return sendSuccess(res, req.schoolId, competencies, 'Competencies retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/activities
 * List pedagogical activities
 */
router.get('/activities', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { activity_type } = req.query;
  const activities = await CurriculumDomainService.listActivities({
    schoolId: req.schoolId,
    activityType: activity_type
  });
  return sendSuccess(res, req.schoolId, activities, 'Activities retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/assessments
 * List competency-based instructional assessments
 */
router.get('/assessments', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { assessment_type, scope_type } = req.query;
  const assessments = await CurriculumDomainService.listAssessments({
    schoolId: req.schoolId,
    assessmentType: assessment_type,
    scopeType: scope_type
  });
  return sendSuccess(res, req.schoolId, assessments, 'Assessments retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/resources
 * List pedagogical resources
 */
router.get('/resources', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { resource_type, language_code } = req.query;
  const resources = await CurriculumDomainService.listResources({
    schoolId: req.schoolId,
    resourceType: resource_type,
    languageCode: language_code
  });
  return sendSuccess(res, req.schoolId, resources, 'Resources retrieved successfully');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 5. LEGACY ADAPTER LOOKUPS
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/legacy-mappings/classes
 * Get mapping of current school classes to standardized grades
 */
router.get('/legacy-mappings/classes', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const mappings = await CurriculumDomainService.getLegacyClassGradeMappings(req.schoolId);
  return sendSuccess(res, req.schoolId, mappings, 'Class-to-grade mappings retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/legacy-mappings/subjects
 * Get mapping of current school subjects to standardized subjects
 */
router.get('/legacy-mappings/subjects', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const mappings = await CurriculumDomainService.getLegacySubjectMappings(req.schoolId);
  return sendSuccess(res, req.schoolId, mappings, 'Subject mappings retrieved successfully');
}));

// ══════════════════════════════════════════════════════════════════════════════
// 6. SCHOOL ASSIGNMENTS, EFFECTIVE RESOLVER & RUNTIME API
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/curriculum/assigned
 * Get active curriculum assignment for this school and academic year
 */
router.get('/assigned', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id } = req.query;
  const assignment = await CurriculumAssignmentService.getSchoolAssignment({
    schoolId: req.schoolId,
    academicYearId: academic_year_id
  });
  return sendSuccess(res, req.schoolId, assignment, 'Active curriculum assignment retrieved successfully');
}));

/**
 * POST /api/v1/curriculum/assign
 * Deploy curriculum version to this school
 */
router.post('/assign', requireAuth, requireAnyPermission(CURRICULUM_ASSIGN), asyncHandler(async (req, res) => {
  const { academic_year_id, product_id, version_id, policy, reason } = req.body || {};
  if (!academic_year_id || !product_id || !version_id) {
    return sendError(res, 400, 'academic_year_id, product_id, and version_id are required');
  }

  const assignment = await CurriculumAssignmentService.assignCurriculum({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    productId: product_id,
    versionId: version_id,
    policy: policy || 'MANUAL',
    assignedBy: req.user?.internal_id,
    reason
  });

  return sendSuccess(res, req.schoolId, assignment, 'Curriculum assigned successfully', 201);
}));

/**
 * GET /api/v1/curriculum/effective
 * High-speed Effective Curriculum Resolver: Master + Overrides + Custom Content
 */
router.get('/effective', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id, grade, subject_code, unit_id, chapter_id } = req.query;
  const effective = await EffectiveCurriculumResolver.getEffectiveCurriculum({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    standardGradeLevel: grade,
    canonicalSubjectCode: subject_code,
    unitId: unit_id,
    chapterId: chapter_id
  });

  return sendSuccess(res, req.schoolId, effective, 'Effective curriculum resolved successfully');
}));

/**
 * GET /api/v1/curriculum/manifest
 * Lightweight offline sync manifest check
 */
router.get('/manifest', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id } = req.query;
  const manifest = await EffectiveCurriculumResolver.getCurriculumManifest({
    schoolId: req.schoolId,
    academicYearId: academic_year_id
  });

  return sendSuccess(res, req.schoolId, manifest, 'Curriculum manifest retrieved successfully');
}));

/**
 * GET /api/v1/curriculum/overrides
 * List school-specific curriculum overrides
 */
router.get('/overrides', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id, entity_type } = req.query;
  const overrides = await CurriculumOverrideService.listOverrides({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    entityType: entity_type
  });

  return sendSuccess(res, req.schoolId, overrides, 'Overrides retrieved successfully');
}));

/**
 * POST /api/v1/curriculum/overrides
 * Create or update school-specific curriculum override
 */
router.post('/overrides', requireAuth, requireAnyPermission(CURRICULUM_OVERRIDE), asyncHandler(async (req, res) => {
  const { academic_year_id, entity_type, entity_id, override_type, payload, reason, expected_revision } = req.body || {};
  if (!academic_year_id || !entity_type || !entity_id) {
    return sendError(res, 400, 'academic_year_id, entity_type, and entity_id are required');
  }

  const override = await CurriculumOverrideService.createOverride({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    entityType: entity_type,
    entityId: entity_id,
    overrideType: override_type || 'MODIFY',
    expectedRevision: expected_revision,
    payload,
    reason,
    userId: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, override, 'Override saved successfully', 201);
}));

/**
 * GET /api/v1/curriculum/custom-content
 * List school-specific custom add-on content
 */
router.get('/custom-content', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id, parent_entity_id } = req.query;
  const content = await CurriculumOverrideService.listCustomContent({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    parentEntityId: parent_entity_id
  });

  return sendSuccess(res, req.schoolId, content, 'Custom content retrieved successfully');
}));

/**
 * POST /api/v1/curriculum/custom-content
 * Create school-specific custom content
 */
router.post('/custom-content', requireAuth, requireAnyPermission(CURRICULUM_OVERRIDE), asyncHandler(async (req, res) => {
  const { academic_year_id, parent_entity_type, parent_entity_id, content_type, title, description, content_payload, sequence } = req.body || {};
  if (!academic_year_id || !parent_entity_type || !parent_entity_id || !content_type || !title) {
    return sendError(res, 400, 'academic_year_id, parent_entity_type, parent_entity_id, content_type, and title are required');
  }

  const created = await CurriculumOverrideService.createCustomContent({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    parentEntityType: parent_entity_type,
    parentEntityId: parent_entity_id,
    contentType: content_type,
    title,
    description,
    contentPayload: content_payload,
    sequence: sequence || 100,
    userId: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, created, 'Custom content created successfully', 201);
}));

/**
 * GET /api/v1/curriculum/upgrade-preview
 * Preview upgrade diff & detect 3-way merge conflicts
 */
router.get('/upgrade-preview', requireAuth, requireAnyPermission(CURRICULUM_UPGRADE), asyncHandler(async (req, res) => {
  const { academic_year_id, target_version_id } = req.query;
  if (!target_version_id) {
    return sendError(res, 400, 'target_version_id is required');
  }

  const preview = await CurriculumConflictEngine.previewUpgrade({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    targetVersionId: target_version_id
  });

  return sendSuccess(res, req.schoolId, preview, 'Upgrade preview computed successfully');
}));

/**
 * POST /api/v1/curriculum/upgrade
 * Execute upgrade with explicit conflict resolutions
 */
router.post('/upgrade', requireAuth, requireAnyPermission(CURRICULUM_UPGRADE), asyncHandler(async (req, res) => {
  const { academic_year_id, target_version_id, conflict_resolutions } = req.body || {};
  if (!academic_year_id || !target_version_id) {
    return sendError(res, 400, 'academic_year_id and target_version_id are required');
  }

  const result = await CurriculumConflictEngine.executeUpgrade({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    targetVersionId: target_version_id,
    conflictResolutions: conflict_resolutions || [],
    userId: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, result, 'Curriculum upgraded successfully');
}));

/**
 * POST /api/v1/curriculum/rollback
 * Revert active assignment to earlier version without mutating historical execution
 */
router.post('/rollback', requireAuth, requireAnyPermission(CURRICULUM_ROLLBACK), asyncHandler(async (req, res) => {
  const { academic_year_id, target_version_id, reason } = req.body || {};
  if (!academic_year_id || !target_version_id) {
    return sendError(res, 400, 'academic_year_id and target_version_id are required');
  }

  const result = await CurriculumAssignmentService.rollbackAssignment({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    targetVersionId: target_version_id,
    reason,
    performedBy: req.user?.internal_id
  });

  return sendSuccess(res, req.schoolId, result, 'Curriculum rolled back successfully');
}));

/**
 * GET /api/v1/curriculum/assignment-history
 * View audit history of upgrades and rollbacks
 */
router.get('/assignment-history', requireAuth, requireAnyPermission(CURRICULUM_VIEW), asyncHandler(async (req, res) => {
  const { academic_year_id } = req.query;
  const history = await CurriculumAssignmentService.getAssignmentHistory({
    schoolId: req.schoolId,
    academicYearId: academic_year_id
  });

  return sendSuccess(res, req.schoolId, history, 'Assignment history retrieved successfully');
}));

export default router;
