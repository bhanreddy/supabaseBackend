import express from 'express';
import crypto from 'node:crypto';
import sql from '../db.js';
import logger from '../utils/logger.js';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';
import { createChapterPresenceService } from '../services/curriculum/chapterPresenceService.js';
import {createCurriculumOutboxWorker} from '../services/curriculum/outboxWorker.js';
import {curriculumMetrics} from '../middleware/curriculumMetrics.js';
import {createAssetRecoveryService} from '../services/curriculum/assetRecoveryService.js';
import { createAssignmentControlService } from '../services/curriculum/assignmentControlService.js';
import { createBookAuthoringService } from '../services/curriculum/bookAuthoringService.js';
import { z } from 'zod';
import { createResourceRevisionService,AssetUploadSchema,QuestionSchema } from '../services/curriculum/resourceRevisionService.js';
import { CURRICULUM_PERMISSIONS, requireCurriculumPermission } from '../services/curriculum/platformAuthorAuth.js';
import {createQuestionBankAuthoringRouter} from './questionBankAuthoringRoutes.js';

const router = express.Router();
router.use(curriculumMetrics);
const authoring = createCurriculumAuthoringService(sql);
const presence = createChapterPresenceService(sql);
const books = createBookAuthoringService(sql);
const deployment=createAssignmentControlService(sql);
const outbox=createCurriculumOutboxWorker(sql);
const resources = createResourceRevisionService(sql);
router.use('/question-bank',createQuestionBankAuthoringRouter({sql,requirePermission:requireCurriculumPermission}));

for (const name of ['productId','versionId','offeringId','unitId','chapterId','commentId','bookId','assetId','uploadId','questionId']) {
  router.param(name,(req,res,next,value)=>{
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) {
      return res.status(400).json({success:false,error:`Invalid ${name}`,code:'INVALID_REQUEST'});
    }
    next();
  });
}

router.use((req, res, next) => {
  const supplied = req.headers['x-request-id'];
  req.curriculumRequestId = typeof supplied === 'string' && supplied.length <= 100 && supplied.trim()
    ? supplied.trim()
    : crypto.randomUUID();
  res.setHeader('x-request-id', req.curriculumRequestId);
  next();
});

function sendError(res, err) {
  const status = err.statusCode || (err instanceof z.ZodError?422:500);
  logger[status >= 500 ? 'error' : 'warn']({
    event: 'curriculum.authoring.failed', code: err.code || 'CURRICULUM_AUTHORING_FAILED',
    status, request_id: res.req?.curriculumRequestId, user_id: res.req?.platformAuthor?.id,
    chapter_id: res.req?.params?.chapterId,
  }, 'Curriculum authoring request failed');
  return res.status(status).json({
    success: false,
    error: status === 500 ? 'Curriculum authoring failed' : err.message,
    code: err.code || 'CURRICULUM_AUTHORING_FAILED',
    ...(status < 500 && err.details ? { details: err.details } : {}),
    ...(status < 500 && err.current ? { current: err.current } : {}),
  });
}

function actor(req) {
  return { actorId: req.platformAuthor.id, requestId: req.curriculumRequestId };
}

const keyFor=req=>req.get('Idempotency-Key')||req.body?.idempotencyKey;
const BaseSchema=z.object({revision:z.number().int().nonnegative(),checksum:z.union([z.string().regex(/^[a-f0-9]{64}$/),z.null()])}).strict();
const BookSaveSchema=z.object({document:z.record(z.string(),z.unknown()),base:BaseSchema.optional(),idempotencyKey:z.string().optional()}).strict();
const SnapshotSaveSchema=z.object({document:z.record(z.string(),z.unknown()),layout:z.record(z.string(),z.unknown()),
  contentBase:BaseSchema.extend({edit_version:z.number().int().nonnegative()}).optional(),layoutBase:BaseSchema.optional(),idempotencyKey:z.string().optional()}).strict();
function parseBody(schema,body){const result=schema.safeParse(body);if(!result.success)throw Object.assign(new Error('Correct the request fields'),{statusCode:422,code:'INVALID_REQUEST',details:result.error.issues.map(i=>({path:i.path.join('.'),message:i.message}))});return result.data;}
const AssignmentPreviewSchema=z.object({academicYearId:z.uuid(),productId:z.uuid(),targetVersionId:z.uuid()}).strict();
const AssignmentMutationSchema=z.object({academicYearId:z.uuid(),productId:z.uuid(),targetVersionId:z.uuid().optional(),expectedRevision:z.number().int().nonnegative(),previewToken:z.string().regex(/^[a-f0-9]{64}$/).optional(),reason:z.string().trim().min(1).max(2000)}).strict();
router.post('/schools/:schoolId/assignments/preview-upgrade',requireCurriculumPermission(CURRICULUM_PERMISSIONS.deploy),async(req,res)=>{
  try{return res.json({success:true,data:await deployment.previewUpgrade({...parseBody(AssignmentPreviewSchema,req.body),schoolId:req.params.schoolId})});}catch(error){return sendError(res,error);}
});
for(const [path,operation] of [['assign','ASSIGN'],['upgrade','UPGRADE'],['withdraw','WITHDRAW']])router.post(`/schools/:schoolId/assignments/${path}`,requireCurriculumPermission(CURRICULUM_PERMISSIONS.deploy),async(req,res)=>{
  try{return res.json({success:true,data:await deployment.change({...parseBody(AssignmentMutationSchema,req.body),schoolId:req.params.schoolId,operation,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/operations/outbox',requireCurriculumPermission(CURRICULUM_PERMISSIONS.deploy),async(req,res)=>{
  try{return res.json({success:true,data:await outbox.health()});}catch(error){return sendError(res,error);}
});
router.get('/operations/asset-recovery',requireCurriculumPermission(CURRICULUM_PERMISSIONS.deploy),async(req,res)=>{
  try{return res.json({success:true,data:await createAssetRecoveryService(sql).health()});}catch(error){return sendError(res,error);}
});
router.post('/operations/outbox/:eventId/replay',requireCurriculumPermission(CURRICULUM_PERMISSIONS.deploy),async(req,res)=>{
  try{const eventId=z.uuid().parse(req.params.eventId),body=parseBody(z.object({reason:z.string().trim().min(1).max(2000)}).strict(),req.body);return res.json({success:true,data:await outbox.replay({eventId,...body,...actor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/versions/:versionId/books',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await books.list(req.params.versionId,req.query)});}catch(error){return sendError(res,error);}
});
router.post('/versions/:versionId/books',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{const body=parseBody(z.object({id:z.uuid().optional(),offeringId:z.uuid(),document:z.record(z.string(),z.unknown()),idempotencyKey:z.string().optional()}).strict(),req.body);
    return res.status(201).json({success:true,data:await books.create({...body,curriculumVersionId:req.params.versionId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/books/:bookId',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await books.load(req.params.bookId)});}catch(error){return sendError(res,error);}
});
const PageLinksSchema = z.strictObject({mapping:z.record(z.string(),z.unknown()), base:BaseSchema});
for (const [method, suffix] of [['post','/validate'], ['put','']]) {
  router[method](`/books/:bookId/page-links${suffix}`, requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req,res) => {
    try {
      const data = await books.pageLinks({...parseBody(PageLinksSchema,req.body), bookId:req.params.bookId,
        ...actor(req), dryRun:method === 'post', idempotencyKey:keyFor(req)});
      return res.json({success:true,data});
    } catch (error) { return sendError(res,error); }
  });
}
router.put('/books/:bookId',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{return res.json({success:true,data:await books.save({...parseBody(BookSaveSchema,req.body),bookId:req.params.bookId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/books/:bookId/history',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await books.history(req.params.bookId,null,req.query)});}catch(error){return sendError(res,error);}
});
router.get('/books/:bookId/chapters/:chapterId/snapshot',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await books.loadSnapshot(req.params.bookId,req.params.chapterId)});}catch(error){return sendError(res,error);}
});
router.put('/books/:bookId/chapters/:chapterId/snapshot',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{return res.json({success:true,data:await books.saveSnapshot({...parseBody(SnapshotSaveSchema,req.body),bookId:req.params.bookId,chapterId:req.params.chapterId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/books/:bookId/chapters/:chapterId/history',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await books.history(req.params.bookId,req.params.chapterId,req.query)});}catch(error){return sendError(res,error);}
});
router.post('/books/:bookId/revisions/:revision/restore',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{const body=parseBody(z.object({base:BaseSchema.optional()}).strict(),req.body),revision=z.coerce.number().int().positive().parse(req.params.revision);
    return res.json({success:true,data:await books.restoreMetadata({...body,revision,bookId:req.params.bookId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.post('/books/:bookId/chapters/:chapterId/revisions/:revision/restore',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{const body=parseBody(z.object({contentBase:BaseSchema.extend({edit_version:z.number().int().nonnegative()}).optional(),layoutBase:BaseSchema.optional()}).strict(),req.body),revision=z.coerce.number().int().positive().parse(req.params.revision);
    return res.json({success:true,data:await books.restoreSnapshot({...body,revision,bookId:req.params.bookId,chapterId:req.params.chapterId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/questions/:questionId/revisions/:revision',requireCurriculumPermission(CURRICULUM_PERMISSIONS.questionRead),async(req,res)=>{
  try{return res.json({success:true,data:await resources.loadQuestion(req.params.questionId,z.coerce.number().int().positive().parse(req.params.revision))});}catch(error){return sendError(res,error);}
});
router.get('/assets',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await resources.listAssets({...req.query,studentOnly:!req.platformAuthor.permissions.includes(CURRICULUM_PERMISSIONS.questionRead)})});}catch(error){return sendError(res,error);}
});
router.post('/assets/uploads',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{return res.status(201).json({success:true,data:await resources.initiateUpload({...parseBody(AssetUploadSchema,req.body),...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.post('/assets/uploads/:uploadId/confirm',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{return res.json({success:true,data:await resources.confirmUpload({uploadId:req.params.uploadId,...actor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/assets/:assetId/usage',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await resources.assetUsage(req.params.assetId)});}catch(error){return sendError(res,error);}
});
router.get('/assets/:assetId/revisions/:revision/download',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{const [asset]=await sql`SELECT COALESCE(to_jsonb(a)->>'audience','student') AS audience FROM public.curriculum_assets a WHERE id=${req.params.assetId}`;
    if(asset?.audience==='teacher'&&!req.platformAuthor.permissions.includes(CURRICULUM_PERMISSIONS.questionRead))return res.status(403).json({success:false,code:'CURRICULUM_PERMISSION_DENIED',error:'Question-key permission is required'});
    const revision=z.coerce.number().int().positive().parse(req.params.revision);res.setHeader('cache-control','private, no-store');return res.json({success:true,data:await resources.downloadAsset(req.params.assetId,revision)});}catch(error){return sendError(res,error);}
});
router.post('/assets/:assetId/archive',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try{return res.json({success:true,data:await resources.archiveAsset({assetId:req.params.assetId,...actor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/questions',requireCurriculumPermission(CURRICULUM_PERMISSIONS.questionRead),async(req,res)=>{
  try{return res.json({success:true,data:await resources.listQuestions(req.query)});}catch(error){return sendError(res,error);}
});
const QuestionSaveSchema=z.object({document:QuestionSchema,base:BaseSchema.optional(),idempotencyKey:z.string().optional()}).strict();
router.post('/questions',requireCurriculumPermission(CURRICULUM_PERMISSIONS.questionAuthor),async(req,res)=>{
  try{return res.status(201).json({success:true,data:await resources.saveQuestion({...parseBody(QuestionSaveSchema,req.body),...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.put('/questions/:questionId',requireCurriculumPermission(CURRICULUM_PERMISSIONS.questionAuthor),async(req,res)=>{
  try{return res.json({success:true,data:await resources.saveQuestion({...parseBody(QuestionSaveSchema,req.body),questionId:req.params.questionId,...actor(req),idempotencyKey:keyFor(req)})});}catch(error){return sendError(res,error);}
});
router.get('/questions/:questionId',requireCurriculumPermission(CURRICULUM_PERMISSIONS.questionRead),async(req,res)=>{
  try{return res.json({success:true,data:await resources.loadQuestion(req.params.questionId)});}catch(error){return sendError(res,error);}
});

router.get('/products',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try { return res.json({success:true,data:await authoring.listProducts({offset:req.query.offset})}); }
  catch(error){ return sendError(res,error); }
});
router.get('/products/:productId/versions',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try { return res.json({success:true,data:await authoring.listVersions(req.params.productId,{offset:req.query.offset})}); }
  catch(error){ return sendError(res,error); }
});
router.get('/versions/:versionId/tree',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try { const tree=await authoring.getFullTree(req.params.versionId);
    if (!tree.version) return res.status(404).json({success:false,error:'Version not found',code:'VERSION_NOT_FOUND'});
    return res.json({success:true,data:tree}); }
  catch(error){ return sendError(res,error); }
});

router.post('/products', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const { code, name, board_or_framework } = req.body || {};
    if (!code || !name || !board_or_framework) {
      return res.status(400).json({ success: false, error: 'code, name, and board_or_framework are required', code: 'INVALID_REQUEST' });
    }
    const product = await authoring.createProduct({ ...req.body, ...actor(req) });
    return res.status(201).json({ success: true, data: product });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/products/:productId/versions', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const version = await authoring.createVersion({
      productId: req.params.productId,
      versionType: req.body?.version_type || req.body?.versionType || 'MINOR',
      releaseName: req.body?.release_name || req.body?.releaseName,
      releaseNotes: req.body?.release_notes || req.body?.releaseNotes,
      basedOnVersionId: req.body?.based_on_version_id || req.body?.basedOnVersionId,
      major: req.body?.major,
      minor: req.body?.minor,
      patch: req.body?.patch,
      ...actor(req),
    });
    return res.status(201).json({ success: true, data: version });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/offerings', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.standard_grade_level || !body.canonical_subject_code || !body.canonical_subject_name) {
      return res.status(400).json({ success: false, error: 'standard_grade_level, canonical_subject_code, and canonical_subject_name are required', code: 'INVALID_REQUEST' });
    }
    const offering = await authoring.createOffering({
      versionId: req.params.versionId,
      standardGradeLevel: body.standard_grade_level,
      canonicalSubjectCode: body.canonical_subject_code,
      canonicalSubjectName: body.canonical_subject_name,
      subjectType: body.subject_type,
      sequence: body.sequence || 1,
      weeklyPeriods: body.weekly_periods || 5,
      ...actor(req),
    });
    return res.status(201).json({ success: true, data: offering });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/offerings/:offeringId/units', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.code || !body.title) {
      return res.status(400).json({ success: false, error: 'code and title are required', code: 'INVALID_REQUEST' });
    }
    const unit = await authoring.createUnit({
      offeringId: req.params.offeringId,
      code: body.code,
      title: body.title,
      description: body.description,
      sequence: body.sequence || 1,
      estimatedPeriods: body.estimated_periods || 10,
      ...actor(req),
    });
    return res.status(201).json({ success: true, data: unit });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/units/:unitId/chapters', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.code || !body.title) {
      return res.status(400).json({ success: false, error: 'code and title are required', code: 'INVALID_REQUEST' });
    }
    const chapter = await authoring.createChapter({
      unitId: req.params.unitId,
      code: body.code,
      title: body.title,
      description: body.description,
      sequence: body.sequence || 1,
      estimatedPeriods: body.estimated_periods || 2,
      difficultyLevel: body.difficulty_level || 'MEDIUM',
      ...actor(req),
    });
    return res.status(201).json({ success: true, data: chapter });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/chapters/:chapterId/lessons', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.code || !body.title) {
      return res.status(400).json({ success: false, error: 'code and title are required', code: 'INVALID_REQUEST' });
    }
    const lesson = await authoring.createLesson({
      chapterId: req.params.chapterId,
      code: body.code,
      title: body.title,
      description: body.description,
      sequence: body.sequence || 1,
      lessonType: body.lesson_type || 'THEORY',
      estimatedMinutes: body.estimated_minutes || 45,
      teacherGuidance: body.teacher_guidance,
      studentSummary: body.student_summary,
      isOptional: body.is_optional || false,
      ...actor(req),
    });
    return res.status(201).json({ success: true, data: lesson });
  } catch (err) {
    return sendError(res, err);
  }
});

router.put('/chapters/:chapterId/document', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const saved = await authoring.saveChapterDocument({
      chapterId: req.params.chapterId,
      curriculumVersionId: req.body?.curriculum_version_id,
      document: req.body?.document,
      base: req.body?.base,
      idempotencyKey: req.headers['idempotency-key'],
      ...actor(req),
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    return sendError(res, err);
  }
});

router.get('/chapters/:chapterId/presence',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try { return res.json({success:true,data:await presence.list(req.params.chapterId,req.platformAuthor.id)}); }
  catch(error){ return sendError(res,error); }
});
router.post('/chapters/:chapterId/presence',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try { return res.json({success:true,data:await presence.heartbeat(req.params.chapterId,req.platformAuthor.id)}); }
  catch(error){ return sendError(res,error); }
});
router.post('/chapters/:chapterId/presence/release',requireCurriculumPermission(CURRICULUM_PERMISSIONS.author),async(req,res)=>{
  try { await presence.release(req.params.chapterId,req.platformAuthor.id);return res.json({success:true}); }
  catch(error){ return sendError(res,error); }
});

router.get('/chapters/:chapterId/document', requireCurriculumPermission(CURRICULUM_PERMISSIONS.read), async (req, res) => {
  try {
    const row = await authoring.getChapterDocument({
      chapterId: req.params.chapterId,
      revision: req.query.revision,
    });
    if (!row) return res.status(404).json({ success: false, error: 'Chapter document not found', code: 'DOCUMENT_NOT_FOUND' });
    return res.status(200).json({ success: true, data: row });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/chapters/:chapterId/revisions/:revision/submit', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const row = await authoring.submitChapterRevision({ chapterId: req.params.chapterId, revision: req.params.revision, ...actor(req) });
    return res.status(200).json({ success: true, data: row });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/chapters/:chapterId/revisions/:revision/approve', requireCurriculumPermission(CURRICULUM_PERMISSIONS.review), async (req, res) => {
  try {
    const row = await authoring.approveChapterRevision({ chapterId: req.params.chapterId, revision: req.params.revision, ...actor(req) });
    return res.status(200).json({ success: true, data: row });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/chapters/:chapterId/revisions/:revision/publish', requireCurriculumPermission(CURRICULUM_PERMISSIONS.publish), async (req, res) => {
  try {
    const row = await authoring.publishChapterRevision({
      chapterId: req.params.chapterId,
      revision: req.params.revision,
      curriculumVersionId: req.body?.curriculum_version_id,
      ...actor(req),
    });
    return res.status(200).json({ success: true, data: row });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/preflight',requireCurriculumPermission(CURRICULUM_PERMISSIONS.review),async(req,res)=>{
  try{return res.json({success:true,data:await authoring.preflightVersion(req.params.versionId)});}catch(error){return sendError(res,error);}
});
router.get('/versions/:versionId/review-state',requireCurriculumPermission(CURRICULUM_PERMISSIONS.read),async(req,res)=>{
  try{return res.json({success:true,data:await authoring.reviewState(req.params.versionId)});}catch(error){return sendError(res,error);}
});
router.post('/versions/:versionId/reviewer',requireCurriculumPermission(CURRICULUM_PERMISSIONS.review),async(req,res)=>{
  try{return res.json({success:true,data:await authoring.assignReviewer(req.params.versionId,{...parseBody(z.object({reviewerId:z.uuid()}).strict(),req.body),...actor(req)})});}catch(error){return sendError(res,error);}
});
router.post('/versions/:versionId/request-changes',requireCurriculumPermission(CURRICULUM_PERMISSIONS.review),async(req,res)=>{
  try{return res.json({success:true,data:await authoring.requestChanges(req.params.versionId,{...parseBody(z.object({reason:z.string().trim().min(1).max(2000)}).strict(),req.body),...actor(req)})});}catch(error){return sendError(res,error);}
});
router.post('/versions/:versionId/submit-review', requireCurriculumPermission(CURRICULUM_PERMISSIONS.author), async (req, res) => {
  try {
    const updated = await authoring.submitForReview(req.params.versionId, req.platformAuthor.id, req.curriculumRequestId);
    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/reviews', requireCurriculumPermission(CURRICULUM_PERMISSIONS.review), async (req, res) => {
  try {
    const review = await authoring.addReview(req.params.versionId, {
      reviewType: req.body?.review_type,
      summary: req.body?.summary,
      status: req.body?.status || 'IN_PROGRESS',
      reviewerId: req.platformAuthor.id,
      requestId: req.curriculumRequestId,
    });
    return res.status(201).json({ success: true, data: review });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/comments', requireCurriculumPermission(CURRICULUM_PERMISSIONS.review), async (req, res) => {
  try {
    const comment = await authoring.addComment(req.params.versionId, {
      reviewId: req.body?.review_id,
      entityType: req.body?.entity_type,
      entityId: req.body?.entity_id,
      fieldPath: req.body?.field_path,
      severity: req.body?.severity,
      comment: req.body?.comment,
      createdBy: req.platformAuthor.id,
      requestId: req.curriculumRequestId,
    });
    return res.status(201).json({ success: true, data: comment });
  } catch (err) {
    return sendError(res, err);
  }
});

router.patch('/comments/:commentId/resolve', requireCurriculumPermission(CURRICULUM_PERMISSIONS.review), async (req, res) => {
  try {
    const comment = await authoring.resolveComment(req.params.commentId, {
      resolvedBy: req.platformAuthor.id,
      resolutionNotes: req.body?.resolution_notes,
      requestId: req.curriculumRequestId,
    });
    return res.status(200).json({ success: true, data: comment });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/approve', requireCurriculumPermission(CURRICULUM_PERMISSIONS.publish), async (req, res) => {
  try {
    const approved = await authoring.approveVersion(req.params.versionId, req.platformAuthor.id, req.curriculumRequestId);
    return res.status(200).json({ success: true, data: approved });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/publish', requireCurriculumPermission(CURRICULUM_PERMISSIONS.publish), async (req, res) => {
  try {
    const published = await authoring.publishVersion(req.params.versionId, {
      releaseNotes: req.body?.release_notes,
      publishedBy: req.platformAuthor.id,
      requestId: req.curriculumRequestId,
    });
    return res.status(200).json({ success: true, data: published });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/versions/:versionId/withdraw', requireCurriculumPermission(CURRICULUM_PERMISSIONS.publish), async (req, res) => {
  try {
    if (!req.body?.reason) {
      return res.status(400).json({ success: false, error: 'reason is required for withdrawal', code: 'INVALID_REQUEST' });
    }
    const result = await authoring.withdrawVersion(req.params.versionId, {
      reason: req.body.reason,
      replacementVersionId: req.body.recommended_replacement_version_id,
      withdrawnBy: req.platformAuthor.id,
      requestId: req.curriculumRequestId,
    });
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendError(res, err);
  }
});

export default router;
