import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import sql from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { requireStudentPortal, resolveStudentId } from '../utils/studentPortal.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';
import { createFluencyService } from '../services/fluency/service.js';
import { fail, id } from '../services/fluency/contracts.js';

const authoring=createCurriculumAuthoringService(sql);
export function createFluencyRouter({service,authenticate=requireAuth,portal=requireStudentPortal,resolveChild=resolveStudentId}={}) {
  const router=express.Router();
  router.use(authenticate,portal);
  router.use(rateLimit({windowMs:60000,limit:60,standardHeaders:'draft-7',legacyHeaders:false}));
  router.use(async(req,res,next)=>{
    try {
      const schoolId=Number(req.user?.schoolId), ownerId=req.user?.internal_id||req.user?.id;
      if (!Number.isSafeInteger(schoolId)||schoolId<=0||!id.safeParse(ownerId).success) throw fail(403,'INVALID_SCOPE','Verified school identity required');
      if (req.activeContext?.school_id && Number(req.activeContext.school_id)!==schoolId) throw fail(403,'TENANT_MISMATCH','School context does not match identity');
      for (const data of [req.query,req.body]) for (const key of ['school_id','schoolId']) if (data?.[key]!==undefined && Number(data[key])!==schoolId) throw fail(403,'TENANT_MISMATCH','School scope mismatch');
      // apiClient adds school_id to legacy envelopes; strip only after checking it.
      if (req.body && typeof req.body==='object') { delete req.body.school_id; delete req.body.schoolId; }
      const studentId=id.parse(req.params.studentId||req.query.studentId||await resolveChild(req));
      req.fluencyScope={schoolId,ownerId,studentId}; next();
    } catch(error) {next(error);}
  });
  const action=(fn)=>async(req,res,next)=>{try {sendSuccess(res,req.fluencyScope.schoolId,await fn(req));}catch(error){next(error);}};
  router.get('/configuration',action(req=>service.configuration(req.fluencyScope)));
  router.get('/bootstrap',action(req=>service.bootstrap(req.fluencyScope)));
  router.get('/chapters/:id/passages',action(req=>service.passages(req.fluencyScope,id.parse(req.params.id))));
  router.post('/consent',action(req=>{z.object({version:z.literal('parent-microphone-1'),accepted:z.literal(true)}).strict().parse(req.body);return service.consent(req.fluencyScope);}));
  router.delete('/consent',action(async req=>{await service.revokeConsent(req.fluencyScope);return {revoked:true};}));
  router.post('/sessions',action(req=>service.submit(req.fluencyScope,req.body)));
  router.get('/sessions',action(req=>{
    const query=z.object({beforeAt:z.iso.datetime().optional(),beforeId:id.optional(),limit:z.coerce.number().int().min(1).max(50).default(20)}).parse(req.query);
    if (!!query.beforeAt!==!!query.beforeId) throw fail(422,'INVALID_CURSOR','Both cursor fields are required');
    return service.history(req.fluencyScope,query.beforeAt?{at:query.beforeAt,id:query.beforeId}:null,query.limit);
  }));
  router.delete('/sessions/:id',action(async req=>{await service.removeSession(req.fluencyScope,id.parse(req.params.id));return {deleted:true};}));
  router.get('/texts',action(req=>{
    const query=z.object({beforeAt:z.iso.datetime().optional(),beforeId:id.optional(),limit:z.coerce.number().int().min(1).max(50).default(20)}).parse(req.query);
    if(!!query.beforeAt!==!!query.beforeId)throw fail(422,'INVALID_CURSOR','Both cursor fields are required');
    return service.texts(req.fluencyScope,query.beforeAt?{at:query.beforeAt,id:query.beforeId}:null,query.limit);
  }));
  router.post('/texts',action(req=>service.saveText(req.fluencyScope,req.body)));
  router.delete('/texts/:id',action(async req=>{await service.removeText(req.fluencyScope,id.parse(req.params.id));return {deleted:true};}));
  router.use((error,req,res,_next)=>{
    const status=error instanceof z.ZodError?422:error.statusCode||500;
    // Do not echo payload, transcript, text or database errors into logs/responses.
    res.status(status).json({success:false,code:error instanceof z.ZodError?'INVALID_FLUENCY_REQUEST':error.code&&status<500?error.code:'FLUENCY_UNAVAILABLE',error:status<500&&!(error instanceof z.ZodError)?error.message:'Fluency request could not be completed'});
  });
  return router;
}
export default createFluencyRouter({service:createFluencyService(sql,{publishedChapter:input=>authoring.getPublishedChapterForSchool(input)})});
