import express from 'express';
import { requireAuth, requireAnyPermission } from '../middleware/auth.js';
import { curriculumRequestIdMiddleware, sendCurriculumSuccess, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { asyncHandler } from '../utils/asyncHandler.js';

import CurriculumAnalyticsService from '../services/curriculumCommandCenter/curriculumAnalyticsService.js';
import CoverageEngineService from '../services/curriculumCommandCenter/coverageEngineService.js';
import PacingEngineService from '../services/curriculumCommandCenter/pacingEngineService.js';
import TeacherExecutionService from '../services/curriculumCommandCenter/teacherExecutionService.js';
import MasteryAggregationService from '../services/curriculumCommandCenter/masteryAggregationService.js';
import MatrixEngineService from '../services/curriculumCommandCenter/matrixEngineService.js';
import ExceptionEngineService from '../services/curriculumCommandCenter/exceptionEngineService.js';
import AcademicPilotService from '../services/curriculumCommandCenter/academicPilotService.js';

const router = express.Router();

// Required permissions for management curriculum operations
const MANAGEMENT_PERMISSIONS = [
  'academics.manage',
  'academics.view',
  'curriculum.view',
  'admin.manage',
  'academic_planner.view'
];

const MANAGEMENT_ACTION_PERMISSIONS = [
  'academics.manage',
  'admin.manage',
  'academic_planner.approve',
  'academic_planner.recovery'
];

// Global router middleware: request ID, authentication, tenant isolation
router.use(curriculumRequestIdMiddleware);
router.use(requireAuth);
router.use(curriculumTenantGuard);

/**
 * GET /api/v1/management/curriculum/filters
 * Dynamic filter options (academic years, terms, classes, sections, subjects, teachers)
 */
router.get('/filters', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const data = await CurriculumAnalyticsService.getFilterOptions(req.schoolId);
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/overview
 * Primary Executive KPI Strip, health summaries, and operational counts
 */
router.get('/overview', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, term_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await CurriculumAnalyticsService.getExecutiveOverview({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    termId: term_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/coverage
 * Deep weighted curriculum coverage calculations
 */
router.get('/coverage', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, term_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await CoverageEngineService.calculateCoverage({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    termId: term_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/pacing
 * Pacing health distribution and teaching capacity intelligence
 */
router.get('/pacing', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, term_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await PacingEngineService.calculatePacing({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    termId: term_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/teachers
 * Teacher academic execution summaries and completion scores
 */
router.get('/teachers', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await TeacherExecutionService.calculateExecution({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/mastery
 * NEXMAXX Mastery Intelligence rollups, bands, and significant gaps
 */
router.get('/mastery', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await MasteryAggregationService.aggregateMastery({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/matrix
 * Coverage × Mastery 2×2 Operational Matrix
 */
router.get('/matrix', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await MatrixEngineService.generateMatrix({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * GET /api/v1/management/curriculum/exceptions
 * Operational Exception Center list
 */
router.get('/exceptions', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, severity, status, exception_type, class_id, subject_id, teacher_id, limit, offset } = req.query;
  const data = await ExceptionEngineService.listExceptions({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    severity,
    status: status || 'ACTIVE',
    exceptionType: exception_type,
    classId: class_id,
    subjectId: subject_id,
    teacherId: teacher_id,
    limit: limit ? Number(limit) : 50,
    offset: offset ? Number(offset) : 0
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * POST /api/v1/management/curriculum/exceptions/:id/action
 * Acknowledge, Snooze, or Resolve an exception
 */
router.post('/exceptions/:id/action', requireAnyPermission(MANAGEMENT_ACTION_PERMISSIONS), asyncHandler(async (req, res) => {
  const { action, notes, snooze_days } = req.body || {};
  if (!['ACKNOWLEDGE', 'SNOOZE', 'RESOLVE'].includes(action)) {
    return sendCurriculumError(res, 400, 'INVALID_ACTION', 'Action must be ACKNOWLEDGE, SNOOZE, or RESOLVE');
  }

  const updated = await ExceptionEngineService.updateExceptionAction({
    schoolId: req.schoolId,
    exceptionId: req.params.id,
    action,
    userId: req.userId,
    notes,
    snoozeDays: snooze_days ? Number(snooze_days) : 3
  });

  return sendCurriculumSuccess(res, updated);
}));

/**
 * GET /api/v1/management/curriculum/recommendations
 * NEXMAXX Academic Pilot proposals
 */
router.get('/recommendations', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { status, limit } = req.query;
  const data = await AcademicPilotService.listRecommendations({
    schoolId: req.schoolId,
    status: status || 'PROPOSED',
    limit: limit ? Number(limit) : 20
  });
  return sendCurriculumSuccess(res, data);
}));

/**
 * POST /api/v1/management/curriculum/recommendations/:id/review
 * Management review of NEXMAXX recommendation (APPROVE, REJECT, MODIFY, SNOOZE)
 */
router.post('/recommendations/:id/review', requireAnyPermission(MANAGEMENT_ACTION_PERMISSIONS), asyncHandler(async (req, res) => {
  const { action, notes, modified_actions } = req.body || {};
  if (!['APPROVE', 'REJECT', 'MODIFY', 'SNOOZE', 'EXECUTE'].includes(action)) {
    return sendCurriculumError(res, 400, 'INVALID_ACTION', 'Action must be APPROVE, REJECT, MODIFY, SNOOZE, or EXECUTE');
  }

  const updated = await AcademicPilotService.reviewRecommendation({
    schoolId: req.schoolId,
    recommendationId: req.params.id,
    action,
    userId: req.userId,
    reviewNotes: notes,
    modifiedActions: modified_actions
  });

  return sendCurriculumSuccess(res, updated);
}));

/**
 * GET /api/v1/management/curriculum/drilldown
 * Deep multi-level drilldown: School -> Grade -> Section -> Subject -> Teacher -> Lesson -> Objective
 */
router.get('/drilldown', requireAnyPermission(MANAGEMENT_PERMISSIONS), asyncHandler(async (req, res) => {
  const { academic_year_id, grade_id, class_id, section_id, subject_id, teacher_id } = req.query;
  const data = await CurriculumAnalyticsService.getDrilldown({
    schoolId: req.schoolId,
    academicYearId: academic_year_id,
    classId: class_id || grade_id,
    sectionId: section_id,
    subjectId: subject_id,
    teacherId: teacher_id
  });
  return sendCurriculumSuccess(res, data);
}));

export default router;
