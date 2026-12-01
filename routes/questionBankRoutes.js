import express from 'express';
import { requireAuth, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { curriculumRequestIdMiddleware, sendCurriculumSuccess, sendCurriculumPaginated, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { curriculumTenantGuard } from '../middleware/curriculumTenantGuard.js';
import { idempotencyMiddleware } from '../middleware/idempotencyMiddleware.js';
import QuestionBankService from '../services/questionBankService.js';
import sql from '../db.js';
import {z} from 'zod';
import {createQuestionRuntimeService} from '../services/questionBank/runtimeService.js';
import {schoolTeacherAllowed,studentQuestion,toRuntimeQuestion,assertSelection} from '../services/questionBank/serializers.js';
import {createAssignedArtifactService} from '../services/curriculum/assignedArtifactService.js';

const router = express.Router();

router.use(curriculumRequestIdMiddleware);
router.use(requireAuth);
router.use(curriculumTenantGuard);
router.use(idempotencyMiddleware);

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    const statusCode = err.statusCode || (err instanceof z.ZodError?422:500);
    const code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'CURRICULUM_VALIDATION_ERROR');
    return sendCurriculumError(res, statusCode, code, statusCode>=500?'Question bank operation failed; retry':err.message, err.details || (err instanceof z.ZodError?err.issues.map(i=>({field:i.path.join('.'),message:i.message})):null));
  }
};
const teacherOnly=(req,res,next)=>schoolTeacherAllowed(req.user)?next():sendCurriculumError(res,403,'TEACHER_ACCESS_REQUIRED','Teacher question-bank access is required');
router.get('/assessments',teacherOnly,handle(async(req,res)=>sendCurriculumSuccess(res,await sql`SELECT id,title,status FROM public.curriculum_v1_assessments WHERE school_id=${Number(req.schoolId)} AND deleted_at IS NULL ORDER BY id LIMIT 100`)));
router.post('/selection/preview',teacherOnly,handle(async(req,res)=>{
  const body=z.object({academicYearId:z.uuid(),versionId:z.uuid(),questions:z.array(z.object({id:z.uuid(),revision:z.number().int().positive()}).strict()).min(1).max(100)}).strict().parse(req.body);
  const assigned=createAssignedArtifactService(sql),questions=[];
  for(const q of body.questions)questions.push(toRuntimeQuestion(await assigned.question({schoolId:Number(req.schoolId),academicYearId:body.academicYearId,versionId:body.versionId,questionId:q.id,revision:q.revision,teacherAuthorized:true})));
  let conflicts=[];try{assertSelection(questions);}catch(e){if(e.code!=='SELECTION_REVIEW_REQUIRED')throw e;conflicts=e.details;}
  return sendCurriculumSuccess(res,{valid:conflicts.length===0,conflicts,totalMarks:questions.reduce((s,q)=>s+q.default_marks,0)});
}));
router.get('/assigned/destinations',teacherOnly,handle(async(req,res)=>sendCurriculumSuccess(res,await createQuestionRuntimeService(sql).destinations(Number(req.schoolId)))));
router.get('/assigned',teacherOnly,handle(async(req,res)=>{
  const { school_id, schoolId, ...query } = req.query;
  const parsed=z.object({academicYearId:z.uuid(),versionId:z.uuid(),chapterId:z.uuid().optional(),search:z.string().max(200).optional(),offset:z.coerce.number().int().min(0).max(10000).default(0)}).strict().parse(query);
  return sendCurriculumSuccess(res,await createQuestionRuntimeService(sql).list({...parsed,schoolId:Number(req.schoolId)}));
}));
router.post('/assigned/resolve',teacherOnly,handle(async(req,res)=>{
  const parsed=z.object({academicYearId:z.uuid(),versionId:z.uuid(),questionId:z.uuid(),revision:z.number().int().positive()}).strict().parse(req.body);
  const data=await createQuestionRuntimeService(sql).project({...parsed,schoolId:Number(req.schoolId)});return sendCurriculumSuccess(res,data);
}));

/**
 * POST /api/v1/question-bank
 * Create a new question with fractional multi-competency mappings.
 */
router.post('/', teacherOnly,requireAnyPermission(['questions.create', 'academics.manage', 'admin.manage']), handle(async (req, res) => {
  const question = await QuestionBankService.createQuestion({
    schoolId: req.schoolId,
    data: req.body,
    userId: req.userId
  });
  return sendCurriculumSuccess(res, question, 201);
}));

/**
 * GET /api/v1/question-bank
 * List questions with optional node, difficulty, or question_type filtering.
 */
router.get('/',teacherOnly, requireAnyPermission(['questions.view', 'academics.view', 'admin.manage']), handle(async (req, res) => {
  const { node_id, question_type, difficulty, limit = 50, page = 1 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  const items = await QuestionBankService.listQuestions({
    schoolId: req.schoolId,
    node_id,
    question_type,
    difficulty,
    limit,
    offset
  });
  return sendCurriculumPaginated(res, items, {
    page: Number(page),
    limit: Number(limit),
    total: items.length,
    has_more: items.length === Number(limit)
  });
}));

/**
 * GET /api/v1/question-bank/:id
 * Get detailed question by ID with mapped competencies and learning outcomes.
 */
router.get('/:id',teacherOnly, requireAnyPermission(['questions.view', 'academics.view', 'admin.manage']), handle(async (req, res) => {
  const question = await QuestionBankService.getQuestionById({
    schoolId: req.schoolId,
    id: req.params.id
  });
  if (!question) {
    return sendCurriculumError(res, 404, 'CURRICULUM_NOT_FOUND', 'Question not found');
  }
  return sendCurriculumSuccess(res, schoolTeacherAllowed(req.user)?question:studentQuestion(question));
}));

export default router;
