import express from 'express';
import { requireAuth, requireAnyPermission } from '../middleware/auth.js';
import { curriculumRequestIdMiddleware, sendCurriculumSuccess, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';

// Remediation Services
import PrerequisiteGraphService from '../services/remediation/prerequisiteGraphService.js';
import RemediationDecisionEngine from '../services/remediation/remediationDecisionEngine.js';
import RemediationRecommendationService from '../services/remediation/remediationRecommendationService.js';
import { integrityReport } from '../services/remediation/integrityReport.js';
import RemediationLifecycleService from '../services/remediation/remediationLifecycleService.js';

const router = express.Router();

router.use(curriculumRequestIdMiddleware);
router.use(requireAuth);
router.use(curriculumTenantGuard);

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    const statusCode = err.statusCode || 500;
    const code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REMEDIATION_ERROR');
    return sendCurriculumError(res, statusCode, code, err.message, err.details || null);
  }
};

// ════════════════════════════════════════════════════════════════════
// 1. EVALUATE COMPETENCY & GENERATE RECOMMENDATION (POST /evaluate)
// ════════════════════════════════════════════════════════════════════
const canReview = requireAnyPermission(['academics.manage', 'academic_planner.progress']);
router.post('/evaluate', canReview, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { student_id, competency_id } = req.body;
  if ('mastery_input' in req.body) {
    return sendCurriculumError(res, 422, 'SERVER_EVIDENCE_REQUIRED', 'Use recorded school evidence for evaluation.');
  }

  if (!student_id || !competency_id) {
    return sendCurriculumError(res, 400, 'MISSING_PARAMETERS', 'student_id and competency_id are required');
  }

  const result = await RemediationRecommendationService.generateOrUpdateRecommendation({
    schoolId,
    studentId: student_id,
    targetCompetencyId: competency_id,
    actorId: req.userId || null
  });

  return sendCurriculumSuccess(res, result, 200, {
    action: result.action,
    algorithm_version: result.decision.algorithm_version
  });
}));

// ════════════════════════════════════════════════════════════════════
// 2. GET STUDENT'S RECOMMENDATIONS (GET /student/:studentId)
// ════════════════════════════════════════════════════════════════════
router.get('/student/:studentId', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { studentId } = req.params;
  const { status } = req.query;

  const recommendations = await RemediationRecommendationService.getStudentRecommendations({
    schoolId,
    studentId,
    status: status || null
  });

  return sendCurriculumSuccess(res, recommendations);
}));

// ════════════════════════════════════════════════════════════════════
// 3. GET RECOMMENDATION DETAILS (GET /:id)
// ════════════════════════════════════════════════════════════════════
router.get('/integrity-report', requireAnyPermission(['academics.manage', 'admin.manage']), handle(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const report = await integrityReport({ schoolId: req.schoolId, limit: req.query.limit, offset: req.query.offset });
  return sendCurriculumSuccess(res, report);
}));

router.get('/:id', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;

  const recommendation = await RemediationRecommendationService.getRecommendationById({
    schoolId,
    recommendationId: id
  });

  if (!recommendation) {
    return sendCurriculumError(res, 404, 'RECOMMENDATION_NOT_FOUND', 'Remediation recommendation not found');
  }

  return sendCurriculumSuccess(res, recommendation);
}));

// ════════════════════════════════════════════════════════════════════
// 4. TEACHER APPROVE RECOMMENDATION (POST /:id/approve)
// ════════════════════════════════════════════════════════════════════
router.post('/:id/approve', canReview, handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { notes } = req.body || {};

  const result = await RemediationLifecycleService.approveRecommendation({
    schoolId,
    recommendationId: id,
    teacherId: req.userId || null,
    notes: notes || null
  });

  return sendCurriculumSuccess(res, result);
}));

// ════════════════════════════════════════════════════════════════════
// 5. START REMEDIATION ASSIGNMENT (POST /assignments/:id/start)
// ════════════════════════════════════════════════════════════════════
router.post('/assignments/:id/start', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const studentId = req.body?.student_id || null;

  const assignment = await RemediationLifecycleService.startRemediation({
    schoolId,
    assignmentId: id,
    studentId
  });

  return sendCurriculumSuccess(res, assignment);
}));

// ════════════════════════════════════════════════════════════════════
// 6. COMPLETE REMEDIATION ACTIVITIES (POST /assignments/:id/complete)
// ════════════════════════════════════════════════════════════════════
router.post('/assignments/:id/complete', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const studentId = req.body?.student_id || null;

  const assignment = await RemediationLifecycleService.completeRemediation({
    schoolId,
    assignmentId: id,
    studentId
  });

  return sendCurriculumSuccess(res, assignment);
}));

// ════════════════════════════════════════════════════════════════════
// 7. RESOLVE FROM REASSESSMENT EVIDENCE (POST /assignments/:id/reassess)
// ════════════════════════════════════════════════════════════════════
router.post('/assignments/:id/reassess', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { attempt_id, new_mastery_score } = req.body;

  if (new_mastery_score === undefined) {
    return sendCurriculumError(res, 400, 'MISSING_PARAMETERS', 'new_mastery_score is required');
  }

  const result = await RemediationLifecycleService.resolveFromReassessment({
    schoolId,
    assignmentId: id,
    attemptId: attempt_id || null,
    newMasteryScore: new_mastery_score
  });

  return sendCurriculumSuccess(res, result);
}));

// ════════════════════════════════════════════════════════════════════
// 8. CANCEL RECOMMENDATION (POST /:id/cancel)
// ════════════════════════════════════════════════════════════════════
router.post('/:id/cancel', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { id } = req.params;
  const { reason } = req.body || {};

  const cancelled = await RemediationLifecycleService.cancelRecommendation({
    schoolId,
    recommendationId: id,
    actorId: req.userId || null,
    reason: reason || 'Cancelled by teacher'
  });

  return sendCurriculumSuccess(res, cancelled);
}));

// ════════════════════════════════════════════════════════════════════
// 9. COMPETENCY PREREQUISITE GRAPH (POST /prerequisites, GET /prerequisites/:competencyId)
// ════════════════════════════════════════════════════════════════════
router.post('/prerequisites', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const {
    competency_id,
    prerequisite_competency_id,
    required_mastery_score,
    dependency_weight,
    dependency_type,
    priority
  } = req.body;

  if (!competency_id || !prerequisite_competency_id) {
    return sendCurriculumError(res, 400, 'MISSING_PARAMETERS', 'competency_id and prerequisite_competency_id are required');
  }

  const prereq = await PrerequisiteGraphService.addPrerequisite({
    schoolId,
    competencyId: competency_id,
    prerequisiteCompetencyId: prerequisite_competency_id,
    requiredMasteryScore: required_mastery_score,
    dependencyWeight: dependency_weight,
    dependencyType: dependency_type,
    priority,
    createdBy: req.userId || null
  });

  return sendCurriculumSuccess(res, prereq, 201);
}));

router.get('/prerequisites/:competencyId', handle(async (req, res) => {
  const schoolId = req.schoolId;
  const { competencyId } = req.params;
  const { max_depth } = req.query;

  const tree = await PrerequisiteGraphService.getPrerequisiteTree({
    schoolId,
    competencyId,
    maxDepth: max_depth ? parseInt(max_depth, 10) : 5
  });

  return sendCurriculumSuccess(res, tree);
}));

export default router;
