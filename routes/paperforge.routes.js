/**
 * PaperForge gateway routes — mounted at /api/v1/paperforge.
 *
 * SchoolIMS remains the single auth authority. Every route:
 *   1. requireAuth        — explicit JWT gate (identifyUser is global but
 *                           non-rejecting, so we must require auth per route).
 *   2. requireSchoolId    — GLOBAL middleware; for these paths (registered in
 *                           JWT_SCHOOL_ID_PATHS) it derives req.schoolId from
 *                           the verified token, never from client input.
 *   3. AI paths require pf_enabled; bank paths require a school assignment.
 *   4. handler selects bank snapshots or proxies to the PaperForge Engine.
 *
 * SECURITY INVARIANT: schoolId and userId forwarded to the engine come ONLY
 * from the verified token (req.user.schoolId / req.user.internal_id) — never
 * from req.body, req.query, or client headers.
 *
 * Generation and export use the same verified, tenant-bound identity contract.
 */
import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { pfEnabled } from '../middleware/pfEnabled.middleware.js';
import { getSchoolReleaseGrants } from '../middleware/schoolFeaturePolicy.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { isPaperForgeEnabled } from '../config/env.js';
import {
  forwardIngest,
  forwardIngestStatus,
  forwardHealth,
  forwardGenerate,
  forwardExport,
} from '../services/paperforgeProxy.service.js';
import {
  generateQuestionPaper,
  listGeneratedPapers,
  getGeneratedPaperById,
  updateGeneratedPaperQuestions,
} from '../services/paperforgeService.js';
import sql from '../db.js';
import { createPaperForgeBankService } from '../services/paperforge/bankService.js';
import { createPaperForgeTemplateService, templateContracts } from '../services/paperforge/templateService.js';
import { paperFormatOptionsWithBoard } from '../services/paperforge/sscReference.js';
import { bankError } from '../services/paperforge/bankSelector.js';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

const router = express.Router();

const PAPERFORGE_ROLES = new Set([
  'admin', 'superadmin', 'principal', 'hod', 'head of department',
  'staff', 'teacher', 'instructor',
]);
const PAPERFORGE_PERMISSIONS = new Set(['academics.view', 'exams.view', 'marks.enter']);

function requirePaperForgeAccess(req, res, next) {
  const roles = Array.isArray(req.user?.roles) ? req.user.roles : [];
  const permissions = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  const normalizedRoles=roles.map(role=>String(role).trim().toLowerCase());
  if(normalizedRoles.some(role=>['student','parent'].includes(role))&&!normalizedRoles.some(role=>PAPERFORGE_ROLES.has(role)))return res.status(403).json({error:'Teacher question-paper access is required',code:'PF_FORBIDDEN'});
  const allowed =
    roles.some((role) => PAPERFORGE_ROLES.has(String(role).trim().toLowerCase())) ||
    permissions.some((permission) => PAPERFORGE_PERMISSIONS.has(String(permission).trim()));
  if (!allowed) {
    return res.status(403).json({ error: 'Forbidden: Paper generation access is required', code: 'PF_FORBIDDEN' });
  }
  return next();
}

function isPaperAdmin(req) {
  return (req.activeContext ? req.activeContext.portal_type === 'admin' : !req.headers['x-active-context']) &&
    (req.user.roles || []).some(role => ['admin', 'principal'].includes(String(role).trim().toLowerCase()));
}

function requirePaperAdmin(req, res, next) {
  if (!isPaperAdmin(req)) return next(bankError(403, 'PF_ADMIN_REQUIRED', 'School admin access is required.'));
  return next();
}

function requireTemplateStaff(req, res, next) {
  const staff = (req.activeContext ? req.activeContext.portal_type === 'staff' : !req.headers['x-active-context']) &&
    (req.user.roles || []).some(role => ['staff', 'teacher'].includes(String(role).trim().toLowerCase()));
  if (staff) return next();
  return next(bankError(403, 'PF_TEACHER_REQUIRED', 'Teaching staff access is required.'));
}

function requireTemplateAccess(req, res, next) {
  if (isPaperAdmin(req)) return next();
  return requireTemplateStaff(req, res, next);
}

function restrictTemplatePaper(req, paper) {
  if (paper?.template_id && !isPaperAdmin(req)) {
    throw bankError(404, 'PF_PAPER_NOT_FOUND', 'Question paper not found');
  }
}

function canManageAllPapers(user = {}) {
  const roles = (user.roles || []).map((role) => String(role).trim().toLowerCase());
  return roles.some((role) => ['admin', 'superadmin', 'principal', 'hod', 'head of department'].includes(role));
}

// Only external AI operations depend on the optional engine configuration.
const bankService = createPaperForgeBankService(sql);
const requireEngine = (req, res, next) => isPaperForgeEnabled() ? next() : res.status(503).json({error:'PaperForge integration is not configured'});
const bankWrites = rateLimit({windowMs:60000,limit:20,keyGenerator:req=>String(req.user.internal_id),standardHeaders:'draft-8',legacyHeaders:false});
// Bank generation is independent of the optional AI engine and its subscription flag.
const generatorEnabled = async (req,res,next) => {
  try {
    req.paperforgeBanksEnabled = (await getSchoolReleaseGrants(req.schoolId, ['paperforge_banks'])).has('paperforge_banks');
    if(req.paperforgeBanksEnabled){
      const [assigned]=await sql`SELECT bank_id FROM public.paperforge_school_banks WHERE school_id=${req.schoolId} AND active LIMIT 1`;
      if(assigned)return next();
    }
    return pfEnabled(req,res,next);
  } catch(error){return next(error);}
};
const templates = createPaperForgeTemplateService(sql, bankService);
const templateActor = req => ({ schoolId: Number(req.schoolId), userId: req.user.internal_id,
  personId: req.user.person_id ?? null, admin: isPaperAdmin(req) });
function parseTemplate(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw bankError(422, 'PF_TEMPLATE_INVALID', result.error.issues.map(issue => issue.message).slice(0, 3).join(' '));
}
const templateId = req => parseTemplate(templateContracts.id, req.params.id);
const templateResult = (handler, status = 200) => asyncHandler(async (req, res) => {
  const data = await handler(req, templateActor(req));
  res.setHeader('Cache-Control', 'private, no-store');
  return sendSuccess(res, req.schoolId, data, status);
});
router.get('/template-catalogue', requireAuth, requireTemplateAccess, templateResult((req, actor) =>
  templates.catalogue(actor, parseTemplate(templateContracts.page, req.query))));
router.post('/template-inventory', requireAuth, requireTemplateAccess, templateResult((req, actor) =>
  templates.inventory(actor, parseTemplate(templateContracts.selection, req.body))));
router.get('/preset-format-options', requireAuth, requireTemplateAccess, templateResult(() => paperFormatOptionsWithBoard));
router.get('/presets', requireAuth, requireTemplateAccess, templateResult((req, actor) =>
  templates.presets(actor, parseTemplate(templateContracts.page, req.query))));
router.post('/presets', requireAuth, requireTemplateAccess, bankWrites, templateResult((req, actor) =>
  templates.savePreset(actor, parseTemplate(templateContracts.createPreset, req.body)), 201));
router.put('/presets/:id', requireAuth, requireTemplateAccess, bankWrites, templateResult((req, actor) =>
  templates.savePreset(actor, parseTemplate(templateContracts.updatePreset, req.body), templateId(req))));
router.post('/presets/:id/archive', requireAuth, requireTemplateAccess, bankWrites, templateResult((req, actor) =>
  templates.savePreset(actor, parseTemplate(templateContracts.revision, req.body), templateId(req), true)));
router.get('/templates', requireAuth, requireTemplateAccess, templateResult((req, actor) =>
  templates.list(actor, parseTemplate(templateContracts.templatePage, req.query))));
router.get('/templates/:id', requireAuth, requireTemplateAccess, templateResult((req, actor) =>
  templates.detail(actor, templateId(req))));
router.post('/templates', requireAuth, requireTemplateStaff, bankWrites, templateResult((req, actor) =>
  templates.save(actor, parseTemplate(templateContracts.create, req.body)), 201));
router.put('/templates/:id', requireAuth, requireTemplateStaff, bankWrites, templateResult((req, actor) =>
  templates.save(actor, parseTemplate(templateContracts.update, req.body), templateId(req))));
router.post('/templates/:id/submit', requireAuth, requireTemplateStaff, bankWrites, templateResult((req, actor) =>
  templates.submit(actor, templateId(req), parseTemplate(templateContracts.revision, req.body))));
router.post('/templates/:id/return', requireAuth, requirePaperAdmin, bankWrites, templateResult((req, actor) =>
  templates.returnTemplate(actor, templateId(req), parseTemplate(templateContracts.return, req.body))));
router.post('/templates/:id/generate', requireAuth, requirePaperAdmin, bankWrites, templateResult((req, actor) =>
  templates.generate(actor, templateId(req), parseTemplate(templateContracts.generate, req.body), req.headers['idempotency-key'])));

const bankPage = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
});
router.get('/banks',requireAuth,requirePaperForgeAccess,asyncHandler(async(req,res)=>{
  const page = bankPage.safeParse(req.query);
  if (!page.success) throw bankError(422, 'PF_BANK_PAGE_INVALID', 'Choose a valid catalogue page.');
  const [schema] = await sql`SELECT to_regclass('public.paperforge_school_banks') IS NOT NULL AS present`;
  res.setHeader('Cache-Control','private, no-store');
  return sendSuccess(res,req.schoolId,schema.present ? await bankService.list(Number(req.schoolId),page.data) : []);
}));
router.get('/papers/:id/figures/:assetId',requireAuth,requirePaperForgeAccess,asyncHandler(async(req,res)=>{
  if(!/^[0-9a-f-]{36}$/i.test(req.params.id)||!/^[0-9a-f-]{36}$/i.test(req.params.assetId))throw bankError(422,'PF_FIGURE_INVALID','Choose a saved figure');
  const paper=await getGeneratedPaperById(req.schoolId,req.params.id,{userId:canManageAllPapers(req.user)?null:req.user.internal_id});
  restrictTemplatePaper(req, paper);
  if(!paper)throw bankError(404,'PF_PAPER_NOT_FOUND','Question paper not found');
  res.setHeader('Cache-Control','private, no-store');return sendSuccess(res,req.schoolId,await bankService.figure({schoolId:Number(req.schoolId),paper,assetId:req.params.assetId}));
}));
router.get('/papers/:id/print',requireAuth,requirePaperForgeAccess,asyncHandler(async(req,res)=>{
  if(!/^[0-9a-f-]{36}$/i.test(req.params.id)||!['true','false',undefined].includes(req.query.teacher_key))throw bankError(422,'PF_PRINT_INVALID','Choose a saved paper and student or teacher output');
  const paper=await getGeneratedPaperById(req.schoolId,req.params.id,{userId:canManageAllPapers(req.user)?null:req.user.internal_id});
  restrictTemplatePaper(req, paper);
  if(!paper)throw bankError(404,'PF_PAPER_NOT_FOUND','Question paper not found');
  const html=await bankService.print({schoolId:Number(req.schoolId),paper,userId:req.user.internal_id,teacherKey:req.query.teacher_key==='true'});
  res.setHeader('Cache-Control','private, no-store');return sendSuccess(res,req.schoolId,{html});
}));

/**
 * POST /api/v1/paperforge/ingest
 * Multipart PDF upload, STREAMED to engine POST /ingest (no in-memory buffering).
 * Returns the engine's { job_id, document_id }.
 */
router.post(
  '/ingest',
  requireEngine,
  requireAuth,
  requirePaperForgeAccess,
  pfEnabled,
  asyncHandler(async (req, res) => {
    const data = await forwardIngest({
      schoolId: req.user.schoolId,       // token-derived
      userId: req.user.internal_id,      // token-derived (users.id)
      stream: req,                       // raw multipart body, piped through
      contentType: req.headers['content-type'],
      contentLength: req.headers['content-length'],
    });
    return sendSuccess(res, req.schoolId, data, 202);
  })
);

/**
 * GET /api/v1/paperforge/ingest/:jobId
 * Proxies engine GET /ingest/{job_id}.
 */
router.get(
  '/ingest/:jobId',
  requireEngine,
  requireAuth,
  requirePaperForgeAccess,
  pfEnabled,
  asyncHandler(async (req, res) => {
    const data = await forwardIngestStatus({
      schoolId: req.user.schoolId,       // token-derived
      userId: req.user.internal_id,      // token-derived (users.id)
      jobId: req.params.jobId,
    });
    return sendSuccess(res, req.schoolId, data);
  })
);

/**
 * GET /api/v1/paperforge/health
 * Proxies engine health (auth required on our side; useful for ops).
 */
router.get(
  '/health',
  requireEngine,
  requireAuth,
  requirePaperForgeAccess,
  pfEnabled,
  asyncHandler(async (req, res) => {
    const data = await forwardHealth({
      schoolId: req.user.schoolId,       // token-derived
      userId: req.user.internal_id,      // token-derived (users.id)
    });
    return sendSuccess(res, req.schoolId, data);
  })
);

router.get(
  '/papers',
  requireAuth,
  requirePaperForgeAccess,
  generatorEnabled,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const papers = await listGeneratedPapers(req.schoolId, {
      userId: req.paperforgeBanksEnabled && isPaperAdmin(req) ? null : req.user.internal_id,
      includeTemplatePapers: req.paperforgeBanksEnabled && isPaperAdmin(req),
      limit,
      offset,
    });
    res.setHeader('Cache-Control', 'private, no-store');
    return sendSuccess(res, req.schoolId, papers);
  })
);

router.get(
  '/papers/:id',
  requireAuth,
  requirePaperForgeAccess,
  generatorEnabled,
  asyncHandler(async (req, res) => {
    const paper = await getGeneratedPaperById(req.schoolId, req.params.id, {
      userId: canManageAllPapers(req.user) ? null : req.user.internal_id,
    });
    restrictTemplatePaper(req, paper);
    if (!paper) {
      return res.status(404).json({ error: 'Question paper not found' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return sendSuccess(res, req.schoolId, paper);
  })
);

router.put(
  '/papers/:id',
  requireAuth,
  requirePaperForgeAccess,
  generatorEnabled,
  asyncHandler(async (req, res) => {
    const existing = await getGeneratedPaperById(req.schoolId,req.params.id,{userId:canManageAllPapers(req.user)?null:req.user.internal_id});
    restrictTemplatePaper(req, existing);
    if(existing?.blueprint?.source==='question_bank')throw bankError(409,'PF_BANK_PAPER_FROZEN','Generate a new bank paper to change its selection; source snapshots are frozen');
    const { questions, title, exam_name } = req.body || {};
    const updated = await updateGeneratedPaperQuestions(req.schoolId, req.params.id, {
      questions,
      title,
      examName: exam_name,
      userId: canManageAllPapers(req.user) ? null : req.user.internal_id,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Question paper not found' });
    }
    return sendSuccess(res, req.schoolId, updated);
  })
);

router.post(
  '/generate',
  requireAuth,
  (req, res, next) => req.body?.blueprint?.source === 'question_bank'
    ? requirePaperAdmin(req, res, error => error ? next(error) : bankWrites(req, res, next))
    : requirePaperForgeAccess(req, res, () => requireEngine(req, res, () => pfEnabled(req, res, next))),
  asyncHandler(async (req, res) => {
    const { subject, class_level, exam_name, title, blueprint, options } = req.body || {};
    if(blueprint?.source==='question_bank'){
      const data=await bankService.generate({schoolId:Number(req.schoolId),userId:req.user.internal_id,key:req.headers['idempotency-key'],input:req.body});
      res.setHeader('Cache-Control','private, no-store');return sendSuccess(res,req.schoolId,data);
    }
    // If request contains full paperforge parameters, persist and return structured record
    if (subject && class_level && blueprint) {
      const data = await generateQuestionPaper({
        schoolId: req.user.schoolId,
        userId: req.user.internal_id,
        subject,
        classLevel: class_level,
        examName: exam_name,
        title,
        blueprint,
        options,
      });
      return sendSuccess(res, req.schoolId, data);
    }

    // Direct forwarding fallback for raw blueprint requests
    const data = await forwardGenerate({
      schoolId: req.user.schoolId,
      userId: req.user.internal_id,
      blueprint: req.body,
    });
    return sendSuccess(res, req.schoolId, data);
  })
);

router.get(
  '/export/:paperId',
  requireEngine,
  requireAuth,
  requirePaperForgeAccess,
  pfEnabled,
  asyncHandler(async (req, res) => {
    const format = req.query.format === 'docx' ? 'docx' : 'pdf';
    const paper = await getGeneratedPaperById(req.schoolId, req.params.paperId, {
      userId: canManageAllPapers(req.user) ? null : req.user.internal_id,
    });
    restrictTemplatePaper(req, paper);
    if (!paper?.paper_id) {
      return res.status(404).json({ error: 'Question paper not found or not exportable' });
    }
    const response = await forwardExport({
      schoolId: req.user.schoolId,
      userId: req.user.internal_id,
      paperId: paper.paper_id,
      format,
    });

    // Audit log export event
    try {
      await sql`
        INSERT INTO audit_logs (school_id, user_id, action, entity, entity_id, details)
        VALUES (
          ${req.schoolId},
          ${req.user.internal_id},
          'paperforge.exported',
          'generated_papers',
          ${String(paper.id)},
          ${sql.json({ format })}
        )
      `;
    } catch (auditErr) {
      // Non-blocking
    }

    res.status(response.status);
    if (response.headers['content-type']) res.setHeader('Content-Type', response.headers['content-type']);
    if (response.headers['content-disposition']) res.setHeader('Content-Disposition', response.headers['content-disposition']);
    response.data.pipe(res);
  })
);

router.use((error,req,res,next)=>{
  if(error.code?.startsWith('PF_')||error.code==='SELECTION_REVIEW_REQUIRED')return res.status(error.statusCode||error.status||500).json({error:(error.statusCode||error.status)<500?error.message:'Question paper operation failed; retry',code:error.code,...(error.details?{details:typeof error.details==='string'?error.details:JSON.stringify(error.details),errors:error.code==='SELECTION_REVIEW_REQUIRED'?{selection_conflicts:[JSON.stringify(error.details)]}:undefined}:{})});
  return next(error);
});
export default router;
