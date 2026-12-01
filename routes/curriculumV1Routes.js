import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { curriculumRequestIdMiddleware, sendCurriculumSuccess, sendCurriculumPaginated, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { idempotencyMiddleware } from '../middleware/idempotencyMiddleware.js';
import { isCurriculumV1Path } from '../config/compatibilityRelease.js';

// Services
import CurriculumRootService from '../services/curriculumRootService.js';
import CurriculumHierarchyService from '../services/curriculumHierarchyService.js';
import LessonPlanService from '../services/lessonPlanService.js';
import LearningOutcomeService from '../services/learningOutcomeService.js';
import CompetencyService from '../services/competencyService.js';
import CurriculumAssessmentService from '../services/curriculumAssessmentService.js';
import LearningResourceService from '../services/learningResourceService.js';
import CurriculumProgressEvidenceService from '../services/curriculumProgressEvidenceService.js';
import CurriculumPublishingService from '../services/curriculumPublishingService.js';
import CurriculumEffectiveService from '../services/curriculumEffectiveService.js';
import CurriculumSearchBulkService from '../services/curriculumSearchBulkService.js';
import CurriculumAIService from '../services/curriculumAIService.js';
import MasteryAggregationEngine from '../services/masteryAggregationEngine.js';
import sql from '../db.js';
import {z} from 'zod';
import {schoolTeacherAllowed} from '../services/questionBank/serializers.js';
import {resolveStudentIdentity} from '../services/questionBank/runtimeService.js';
import {createResourceRevisionService} from '../services/curriculum/resourceRevisionService.js';
import {renderQuestionPaper} from '../services/questionBank/paperRenderer.js';

const router = express.Router();

// Apply global middlewares for all curriculum routes
router.use((req, _res, next) => isCurriculumV1Path(req.path) ? next() : next('router'));
router.use(curriculumRequestIdMiddleware);
router.use(requireAuth);
router.use(curriculumTenantGuard);
router.use((req, res, next) => {
  // The attempt service owns the durable state transition for both submit URLs.
  if (/^\/(curriculum\/)?assessment-attempts\/[^/]+\/submit\/?$/i.test(req.path)) return next();
  return idempotencyMiddleware(req, res, next);
});

// Helper for wrapping route handlers with standard error envelope
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    const statusCode = err.statusCode || (err instanceof z.ZodError?422:500);
    const code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'CURRICULUM_VALIDATION_ERROR');
    return sendCurriculumError(res, statusCode, code, statusCode>=500?'Curriculum operation failed; retry':err.message, err.details || (err instanceof z.ZodError?err.issues.map(i=>({field:i.path.join('.'),message:i.message})):null));
  }
};
const teacherOnly=(req,res,next)=>schoolTeacherAllowed(req.user)?next():sendCurriculumError(res,403,'TEACHER_ACCESS_REQUIRED','An authorized teacher is required');
const studentIdentity=req=>resolveStudentIdentity(sql,{schoolId:Number(req.schoolId),personId:req.user.person_id,verifiedStudentId:req.activeContext?.student_id||null});

// ════════════════════════════════════════════════════════════════════
// 1. CURRICULUM ROOT (Section 3)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula', handle(async (req, res) => {
  const { name, code, academic_year, description } = req.body;
  if (!name || !code) {
    return sendCurriculumError(res, 400, 'CURRICULUM_VALIDATION_ERROR', 'Name and code are required', [
      { field: !name ? 'name' : 'code', reason: 'required' }
    ]);
  }
  const curriculum = await CurriculumRootService.createCurriculum({
    schoolId: req.schoolId,
    name,
    code,
    academic_year,
    description,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, curriculum, 201);
}));

router.get('/curricula', handle(async (req, res) => {
  const { status, academic_year, search, page, limit, sort } = req.query;
  const result = await CurriculumRootService.listCurricula({
    schoolId: req.schoolId,
    status,
    academic_year,
    search,
    page,
    limit,
    sort
  });
  return sendCurriculumPaginated(res, result.items, result.pagination);
}));

router.get('/curricula/:id', handle(async (req, res) => {
  const curriculum = await CurriculumRootService.getCurriculumById({
    schoolId: req.schoolId,
    curriculumId: req.params.id
  });
  if (!curriculum) {
    return sendCurriculumError(res, 404, 'CURRICULUM_NOT_FOUND', 'Curriculum not found');
  }
  return sendCurriculumSuccess(res, curriculum);
}));

// ════════════════════════════════════════════════════════════════════
// 2. CURRICULUM HIERARCHY & NODES (Sections 4 & 5)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula/:id/nodes', handle(async (req, res) => {
  const node = await CurriculumHierarchyService.createNode({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, node, 201);
}));

router.get('/curricula/:id/nodes/:nodeId/children', handle(async (req, res) => {
  const children = await CurriculumHierarchyService.getChildren({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    nodeId: req.params.nodeId,
    type: req.query.type
  });
  return sendCurriculumSuccess(res, children);
}));

router.get('/curricula/:id/tree', handle(async (req, res) => {
  const { version_id, depth } = req.query;
  const tree = await CurriculumHierarchyService.getTree({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    versionId: version_id,
    depth: depth ? Number(depth) : 7
  });
  return sendCurriculumSuccess(res, tree);
}));

router.patch('/curricula/:id/nodes/:nodeId/move', handle(async (req, res) => {
  const { new_parent_id, sequence } = req.body;
  const ifMatch = req.headers['if-match'];
  const moved = await CurriculumHierarchyService.moveNode({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    nodeId: req.params.nodeId,
    new_parent_id,
    sequence,
    userId: req.userId,
    ifMatch
  });
  return sendCurriculumSuccess(res, moved);
}));

router.patch('/curricula/:id/nodes/:parentId/reorder', handle(async (req, res) => {
  const { items } = req.body;
  const reordered = await CurriculumHierarchyService.reorderChildren({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    parentId: req.params.parentId,
    items,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, reordered);
}));

// ════════════════════════════════════════════════════════════════════
// 3. LESSON PLANS (Section 6)
// ════════════════════════════════════════════════════════════════════

router.post('/lessons/:id/plans', handle(async (req, res) => {
  const plan = await LessonPlanService.createLessonPlan({
    schoolId: req.schoolId,
    lessonId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, plan, 201);
}));

router.get('/lesson-plans/:id', handle(async (req, res) => {
  const plan = await LessonPlanService.getLessonPlanById({
    schoolId: req.schoolId,
    lessonPlanId: req.params.id
  });
  if (!plan) {
    return sendCurriculumError(res, 404, 'CURRICULUM_NOT_FOUND', 'Lesson plan not found');
  }
  return sendCurriculumSuccess(res, plan);
}));

router.patch('/lesson-plans/:id', handle(async (req, res) => {
  const ifMatch = req.headers['if-match'];
  const updated = await LessonPlanService.updateLessonPlan({
    schoolId: req.schoolId,
    lessonPlanId: req.params.id,
    data: req.body,
    userId: req.userId,
    ifMatch
  });
  return sendCurriculumSuccess(res, updated);
}));

router.post('/lesson-plans/:id/clone', handle(async (req, res) => {
  const cloned = await LessonPlanService.cloneLessonPlan({
    schoolId: req.schoolId,
    lessonPlanId: req.params.id,
    targetLessonId: req.body.target_lesson_id,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, cloned, 201);
}));

// ════════════════════════════════════════════════════════════════════
// 4. LEARNING OUTCOMES & COMPETENCIES (Sections 7 & 8)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula/:id/outcomes', handle(async (req, res) => {
  const outcome = await LearningOutcomeService.createOutcome({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, outcome, 201);
}));

router.get('/curricula/:id/outcomes', handle(async (req, res) => {
  const outcomes = await LearningOutcomeService.listOutcomes({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    filters: req.query
  });
  return sendCurriculumSuccess(res, outcomes);
}));

router.post('/lessons/:lessonId/outcomes/:outcomeId', handle(async (req, res) => {
  const attached = await LearningOutcomeService.attachOutcomeToLesson({
    schoolId: req.schoolId,
    lessonId: req.params.lessonId,
    outcomeId: req.params.outcomeId
  });
  return sendCurriculumSuccess(res, attached, 201);
}));

router.delete('/lessons/:lessonId/outcomes/:outcomeId', handle(async (req, res) => {
  await LearningOutcomeService.removeOutcomeMapping({
    schoolId: req.schoolId,
    lessonId: req.params.lessonId,
    outcomeId: req.params.outcomeId
  });
  return sendCurriculumSuccess(res, { removed: true });
}));

// Competencies
router.post('/competencies', handle(async (req, res) => {
  const comp = await CompetencyService.createCompetency({
    schoolId: req.schoolId,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, comp, 201);
}));

router.get('/competencies', handle(async (req, res) => {
  const list = await CompetencyService.listCompetencies({
    schoolId: req.schoolId,
    category: req.query.category
  });
  return sendCurriculumSuccess(res, list);
}));

router.get('/competencies/:id', handle(async (req, res) => {
  const comp = await CompetencyService.getCompetencyById({
    schoolId: req.schoolId,
    id: req.params.id
  });
  if (!comp) {
    return sendCurriculumError(res, 404, 'CURRICULUM_NOT_FOUND', 'Competency not found');
  }
  return sendCurriculumSuccess(res, comp);
}));

router.patch('/competencies/:id', handle(async (req, res) => {
  const ifMatch = req.headers['if-match'];
  const updated = await CompetencyService.updateCompetency({
    schoolId: req.schoolId,
    id: req.params.id,
    data: req.body,
    userId: req.userId,
    ifMatch
  });
  return sendCurriculumSuccess(res, updated);
}));

// ════════════════════════════════════════════════════════════════════
// 5. ASSESSMENTS, ASSIGNMENTS & ATTEMPTS (Sections 9, 10, 11)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula/:id/assessments',teacherOnly, handle(async (req, res) => {
  const assessment = await CurriculumAssessmentService.createAssessment({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, assessment, 201);
}));

router.post('/assessments/:id/questions',teacherOnly, handle(async (req, res) => {
  const question = await CurriculumAssessmentService.addQuestion({
    schoolId: req.schoolId,
    assessmentId: req.params.id,
    questionData: req.body
  });
  return sendCurriculumSuccess(res, question, 201);
}));

router.post('/assessments/:id/assignments',teacherOnly, handle(async (req, res) => {
  const assignment = await CurriculumAssessmentService.createAssignment({
    schoolId: req.schoolId,
    assessmentId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, assignment, 201);
}));

router.post(['/assessment-assignments/:id/attempts', '/curriculum/assessment-assignments/:id/attempts'], handle(async (req, res) => {
  const studentId = schoolTeacherAllowed(req.user)&&req.body.student_id?z.uuid().parse(req.body.student_id):await studentIdentity(req);
  const attempt = await CurriculumAssessmentService.startAttempt({
    schoolId: req.schoolId,
    assignmentId: req.params.id,
    studentId
  });
  return sendCurriculumSuccess(res, attempt, 201);
}));

router.patch(['/assessment-attempts/:id', '/curriculum/assessment-attempts/:id'], handle(async (req, res) => {
  const saved = await CurriculumAssessmentService.saveAnswers({
    schoolId: req.schoolId,
    attemptId: req.params.id,
    answers: req.body.answers,
    studentId: await studentIdentity(req)
  });
  return sendCurriculumSuccess(res, saved);
}));

router.post(['/assessment-attempts/:id/submit', '/curriculum/assessment-attempts/:id/submit'], handle(async (req, res) => {
  const idempotencyKey = req.headers['idempotency-key'];
  const submitted = await CurriculumAssessmentService.submitAttempt({
    schoolId: req.schoolId,
    attemptId: req.params.id,
    studentId: await studentIdentity(req),
    idempotencyKey
  });
  return sendCurriculumSuccess(res, submitted);
}));

router.post(['/assessments/:id/publish', '/curriculum/assessments/:id/publish'], teacherOnly, handle(async (req, res) => {
  const { question_ids,selection_resolutions } = z.object({question_ids:z.array(z.uuid()).max(200).optional(),selection_resolutions:z.array(z.object({groupId:z.string().max(200),reason:z.string().min(10).max(2000)}).strict()).max(100).default([])}).strict().parse(req.body||{});
  const published = await CurriculumAssessmentService.publishAssessment({
    schoolId: req.schoolId,
    assessmentId: req.params.id,
    questionIds: question_ids,
    userId: req.userId,selectionResolutions:selection_resolutions
  });
  return sendCurriculumSuccess(res, published);
}));

router.get(['/assessments/:id/snapshots', '/curriculum/assessments/:id/snapshots'], handle(async (req, res) => {
  const isStudent = !schoolTeacherAllowed(req.user);
  const snapshots = await CurriculumAssessmentService.getSnapshots({
    schoolId: req.schoolId,
    assessmentId: req.params.id,
    studentView: isStudent,studentId:isStudent?await studentIdentity(req):null
  });
  return sendCurriculumSuccess(res, snapshots);
}));

router.post('/assessment-attempts/:id/evaluate',teacherOnly, handle(async (req, res) => {
  const { evaluations = [] } = req.body || {};
  const evalResult = await CurriculumAssessmentService.evaluateAttempt({
    schoolId: req.schoolId,
    attemptId: req.params.id,
    evaluatorId: req.userId,
    manualEvaluations: evaluations
  });
  return sendCurriculumSuccess(res, evalResult);
}));
router.get(['/assessments/:id/paper', '/curriculum/assessments/:id/paper'],teacherOnly,handle(async(req,res)=>{
  const teacherKey=req.query.teacher_key==='true',snapshots=await CurriculumAssessmentService.getSnapshots({schoolId:req.schoolId,assessmentId:z.uuid().parse(req.params.id)});
  if(!snapshots.length)return sendCurriculumError(res,404,'ASSESSMENT_NOT_FOUND','Published paper not found');
  const questions=snapshots.map(s=>({...s.question_snapshot,default_marks:Number(s.marks)})),resources=createResourceRevisionService(sql),media=new Map();
  for(const q of questions)for(const a of (q.assets||[]).filter(a=>teacherKey||a.role==='student')){const key=`${a.assetId}:${a.revision}:${a.checksum}`;if(!media.has(key))media.set(key,(await resources.downloadAsset(a.assetId,a.revision)).url);}
  res.setHeader('cache-control','private, no-store');return res.type('html').send(renderQuestionPaper({questions,teacherKey,media}));
}));
router.get(['/assessments/:id/figures/:assetId/:revision/download', '/curriculum/assessments/:id/figures/:assetId/:revision/download'],handle(async(req,res)=>{
  const teacher=schoolTeacherAllowed(req.user),assetId=z.uuid().parse(req.params.assetId),rev=z.coerce.number().int().positive().parse(req.params.revision);
  const snapshots=await CurriculumAssessmentService.getSnapshots({schoolId:req.schoolId,assessmentId:z.uuid().parse(req.params.id),studentView:!teacher,studentId:teacher?null:await studentIdentity(req)});
  if(!snapshots.some(s=>(s.question_snapshot.assets||[]).some(a=>a.assetId===assetId&&a.revision===rev&&(teacher||a.role==='student'))))return sendCurriculumError(res,404,'FIGURE_NOT_FOUND','Figure not available in this paper');
  res.setHeader('cache-control','private, no-store');return sendCurriculumSuccess(res,await createResourceRevisionService(sql).downloadAsset(assetId,rev));
}));

router.get('/assessment-attempts/:id/result', handle(async (req, res) => {
  const result = await CurriculumAssessmentService.getResult({
    schoolId: req.schoolId,
    attemptId: req.params.id,studentId:schoolTeacherAllowed(req.user)?null:await studentIdentity(req)
  });
  if (!result) {
    return sendCurriculumError(res, 404, 'CURRICULUM_NOT_FOUND', 'Assessment result not found');
  }
  return sendCurriculumSuccess(res, result);
}));

router.get('/mastery/student/:studentId', handle(async (req, res) => {
  const { subject_code } = req.query;
  const profiles = await MasteryAggregationEngine.getStudentMasteryProfile({
    schoolId: req.schoolId,
    studentId: req.params.studentId,
    subjectCode: subject_code
  });
  return sendCurriculumSuccess(res, profiles);
}));

// ════════════════════════════════════════════════════════════════════
// 6. LEARNING RESOURCES & ATTACHMENTS (Sections 12 & 13)
// ════════════════════════════════════════════════════════════════════

router.post('/resources', handle(async (req, res) => {
  const resource = await LearningResourceService.createResourceMetadata({
    schoolId: req.schoolId,
    curriculumId: req.body.curriculum_id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, resource, 201);
}));

router.post('/resources/upload-url', handle(async (req, res) => {
  const { filename, mime_type, size_bytes } = req.body;
  const uploadInfo = await LearningResourceService.generateUploadUrl({
    schoolId: req.schoolId,
    filename,
    mime_type,
    size_bytes
  });
  return sendCurriculumSuccess(res, uploadInfo);
}));

router.post('/resources/:id/complete', handle(async (req, res) => {
  const confirmed = await LearningResourceService.confirmUpload({
    schoolId: req.schoolId,
    resourceId: req.params.id
  });
  return sendCurriculumSuccess(res, confirmed);
}));

router.post('/resources/:id/attachments', handle(async (req, res) => {
  const { entity_type, entity_id, purpose, sequence } = req.body;
  const attached = await LearningResourceService.attachResource({
    schoolId: req.schoolId,
    resourceId: req.params.id,
    entity_type,
    entity_id,
    purpose,
    sequence
  });
  return sendCurriculumSuccess(res, attached, 201);
}));

// ════════════════════════════════════════════════════════════════════
// 7. PROGRESS, DELIVERY & EVIDENCE (Sections 14 - 19)
// ════════════════════════════════════════════════════════════════════

router.post('/lessons/:id/deliveries', handle(async (req, res) => {
  const delivery = await CurriculumProgressEvidenceService.startLessonDelivery({
    schoolId: req.schoolId,
    lessonId: req.params.id,
    data: req.body
  });
  return sendCurriculumSuccess(res, delivery, 201);
}));

router.post('/lesson-deliveries/:id/complete', handle(async (req, res) => {
  const completed = await CurriculumProgressEvidenceService.completeLessonDelivery({
    schoolId: req.schoolId,
    deliveryId: req.params.id,
    data: req.body
  });
  return sendCurriculumSuccess(res, completed);
}));

router.get('/classes/:id/curriculum-progress', handle(async (req, res) => {
  const progress = await CurriculumProgressEvidenceService.getClassCurriculumProgress({
    schoolId: req.schoolId,
    classId: req.params.id,
    curriculumId: req.query.curriculum_id
  });
  return sendCurriculumSuccess(res, progress);
}));

router.get('/students/:id/outcomes', handle(async (req, res) => {
  const outcomes = await CurriculumProgressEvidenceService.getStudentOutcomes({
    schoolId: req.schoolId,
    studentId: req.params.id
  });
  return sendCurriculumSuccess(res, outcomes);
}));

router.post('/students/:id/outcomes/:outcomeId/evidence', handle(async (req, res) => {
  const recorded = await CurriculumProgressEvidenceService.recordOutcomeEvidence({
    schoolId: req.schoolId,
    studentId: req.params.id,
    outcomeId: req.params.outcomeId,
    evidenceData: req.body
  });
  return sendCurriculumSuccess(res, recorded, 201);
}));

router.post('/students/:id/remediation-plans', handle(async (req, res) => {
  const plan = await CurriculumProgressEvidenceService.createRemediationPlan({
    schoolId: req.schoolId,
    studentId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, plan, 201);
}));

// ════════════════════════════════════════════════════════════════════
// 8. PUBLISHING, VALIDATE, ROLLBACK & DIFF (Sections 20 - 27, 30 - 32)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula/:id/versions', handle(async (req, res) => {
  const version = await CurriculumPublishingService.createDraftVersion({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, version, 201);
}));

router.post('/curriculum-versions/:id/submit-review', handle(async (req, res) => {
  const updated = await CurriculumPublishingService.submitReview({
    schoolId: req.schoolId,
    versionId: req.params.id
  });
  return sendCurriculumSuccess(res, updated);
}));

router.post('/curriculum-versions/:id/reviews', handle(async (req, res) => {
  const reviewed = await CurriculumPublishingService.reviewDecision({
    schoolId: req.schoolId,
    versionId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, reviewed);
}));

router.post('/curriculum-versions/:id/validate', handle(async (req, res) => {
  const validation = await CurriculumPublishingService.validateVersion({
    schoolId: req.schoolId,
    versionId: req.params.id
  });
  return sendCurriculumSuccess(res, validation);
}));

router.post('/curriculum-versions/:id/publish', handle(async (req, res) => {
  const published = await CurriculumPublishingService.publishVersion({
    schoolId: req.schoolId,
    versionId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, published);
}));

router.post('/curricula/:id/rollback', handle(async (req, res) => {
  const rollbackResult = await CurriculumPublishingService.rollback({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, rollbackResult);
}));

router.get('/curriculum-versions/:id/diff/:otherVersionId', handle(async (req, res) => {
  const diff = await CurriculumPublishingService.diffVersions({
    schoolId: req.schoolId,
    versionId: req.params.id,
    otherVersionId: req.params.otherVersionId
  });
  return sendCurriculumSuccess(res, diff);
}));

router.get('/curriculum-versions/:id/audit-log', handle(async (req, res) => {
  const logs = await CurriculumPublishingService.getAuditLog({
    schoolId: req.schoolId,
    versionId: req.params.id
  });
  return sendCurriculumSuccess(res, logs);
}));

// ════════════════════════════════════════════════════════════════════
// 9. SCHOOL OVERRIDES & EFFECTIVE CURRICULUM (Sections 28 & 29)
// ════════════════════════════════════════════════════════════════════

router.post('/curricula/:id/overrides', handle(async (req, res) => {
  const override = await CurriculumEffectiveService.createOverride({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, override, 201);
}));

router.get('/curricula/:id/effective', handle(async (req, res) => {
  const effective = await CurriculumEffectiveService.getEffectiveCurriculum({
    schoolId: req.schoolId,
    curriculumId: req.params.id,
    filters: req.query
  });
  return sendCurriculumSuccess(res, effective);
}));

// ════════════════════════════════════════════════════════════════════
// 10. SEARCH, BULK & IMPORTS (Sections 33 - 36)
// ════════════════════════════════════════════════════════════════════

router.get('/curriculum/search', handle(async (req, res) => {
  const result = await CurriculumSearchBulkService.search({
    schoolId: req.schoolId,
    ...req.query
  });
  return sendCurriculumPaginated(res, result.items, result.pagination);
}));

router.post('/curriculum/bulk', handle(async (req, res) => {
  const { operation, entity_ids, data } = req.body;
  const result = await CurriculumSearchBulkService.bulkOperation({
    schoolId: req.schoolId,
    operation,
    entity_ids,
    data,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, result);
}));

router.post('/curriculum-imports', handle(async (req, res) => {
  const job = await CurriculumSearchBulkService.queueImport({
    schoolId: req.schoolId,
    format: req.body.format,
    payload: req.body.payload
  });
  return sendCurriculumSuccess(res, job, 202);
}));

router.post('/curriculum-imports/:id/validate', handle(async (req, res) => {
  const report = await CurriculumSearchBulkService.validateImport({
    schoolId: req.schoolId,
    jobId: req.params.id
  });
  return sendCurriculumSuccess(res, report);
}));

router.post('/curriculum-imports/:id/commit', handle(async (req, res) => {
  const commit = await CurriculumSearchBulkService.commitImport({
    schoolId: req.schoolId,
    jobId: req.params.id
  });
  return sendCurriculumSuccess(res, commit);
}));

// ════════════════════════════════════════════════════════════════════
// 11. AI GENERATION & PROPOSALS (Sections 43 & 44)
// ════════════════════════════════════════════════════════════════════

router.post('/ai/curriculum/lesson-plans/generate', handle(async (req, res) => {
  const proposal = await CurriculumAIService.generateLessonPlanProposal({
    schoolId: req.schoolId,
    lessonId: req.body.lesson_id,
    requirements: req.body.requirements
  });
  return sendCurriculumSuccess(res, proposal, 201);
}));

router.post('/ai/proposals/:proposalId/accept', handle(async (req, res) => {
  const accepted = await CurriculumAIService.acceptProposal({
    schoolId: req.schoolId,
    proposalId: req.params.proposalId,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, accepted);
}));

router.post('/ai/proposals/:proposalId/reject', handle(async (req, res) => {
  const rejected = await CurriculumAIService.rejectProposal({
    schoolId: req.schoolId,
    proposalId: req.params.proposalId,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, rejected);
}));

export default router;
