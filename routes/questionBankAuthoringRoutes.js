import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import { z } from 'zod';
import { createQuestionBankService } from '../services/questionBank/bankService.js';
import { createQuestionImportService } from '../services/questionBank/importService.js';
import { renderQuestionPaper } from '../services/questionBank/paperRenderer.js';
import { toRuntimeQuestion, assertSelection } from '../services/questionBank/serializers.js';
import { BaseSchema, DestinationSchema } from '../services/questionBank/contracts.js';
import { CURRICULUM_PERMISSIONS as P } from '../services/curriculum/platformPermissions.js';
import { authoringError as fail } from '../services/curriculum/authoringReceipt.js';
import {AssetUploadSchema} from '../services/curriculum/resourceRevisionService.js';

export function createQuestionBankAuthoringRouter({sql,requirePermission,objectStoreFactory,enabled=()=>process.env.NEXMAXX_QUESTION_BANK_ENABLED==='true'}) {
  const router=express.Router(),options=objectStoreFactory?{objectStoreFactory}:{},bank=createQuestionBankService(sql,options),imports=createQuestionImportService(sql,options);
  router.use((req,res,next)=>{if(!enabled())return res.status(404).json({success:false,code:'QUESTION_BANK_DISABLED',error:'Question bank is not enabled'});
    const supplied=req.get('x-request-id');req.curriculumRequestId||=typeof supplied==='string'&&/^[A-Za-z0-9._:-]{1,100}$/.test(supplied)?supplied:crypto.randomUUID();res.setHeader('x-request-id',req.curriculumRequestId);res.setHeader('cache-control','private, no-store');next();});
  const handle=fn=>async(req,res)=>{try{await fn(req,res);}catch(e){const status=e.statusCode||(e instanceof z.ZodError?422:500);
    res.status(status).json({success:false,code:e.code||(status===422?'INVALID_REQUEST':'QUESTION_BANK_FAILED'),error:status>=500?'Question bank operation failed':e.message,
      ...(e.details?{details:e.details}:{}),...(e.current?{current:e.current}:{}),...(e instanceof z.ZodError?{details:e.issues.map(i=>({field:i.path.join('.'),message:i.message}))}:{})});}};
  const actor=req=>({actorId:req.platformAuthor.id,requestId:req.curriculumRequestId,idempotencyKey:req.get('Idempotency-Key')});
  const send=(res,data,status=200)=>res.status(status).json({success:true,data});
  const uuid=value=>z.uuid().parse(value),revision=value=>z.coerce.number().int().positive().parse(value);
  const writeLimit=rateLimit({windowMs:60000,limit:20,standardHeaders:'draft-7',legacyHeaders:false,keyGenerator:req=>req.platformAuthor.id});
  const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:60*1024*1024,files:1,fields:2,fieldSize:4096}}).single('bundle');
  router.get('/capabilities',requirePermission(P.questionRead),handle(async(req,res)=>send(res,{read:true})));
  router.get('/assets',requirePermission(P.questionRead),handle(async(req,res)=>send(res,await bank.resources.listAssets(z.object({search:z.string().max(200).optional(),offset:z.coerce.number().int().min(0).max(10000).optional()}).strict().parse(req.query)))));
  router.post('/assets/uploads',requirePermission(P.questionAuthor),writeLimit,handle(async(req,res)=>send(res,await bank.resources.initiateUpload({...AssetUploadSchema.parse(req.body),...actor(req)}),201)));
  router.post('/assets/uploads/:id/confirm',requirePermission(P.questionAuthor),writeLimit,handle(async(req,res)=>send(res,await bank.resources.confirmUpload({uploadId:uuid(req.params.id),...actor(req)}))));
  router.get('/assets/:id/usage',requirePermission(P.questionRead),handle(async(req,res)=>{
    const id=uuid(req.params.id),links=await sql`SELECT question_id,question_revision,asset_revision,role FROM public.curriculum_question_asset_links WHERE asset_id=${id} ORDER BY question_id,question_revision LIMIT 100`;
    return send(res,{questions:links,releases:await bank.resources.assetUsage(id)});
  }));
  router.get('/destinations',requirePermission(P.questionRead),handle(async(req,res)=>send(res,await bank.destinations(z.object({search:z.string().max(200).optional(),versionId:z.uuid().optional()}).strict().parse(req.query)))));
  router.get('/questions',requirePermission(P.questionRead),handle(async(req,res)=>send(res,await bank.list(req.query))));
  router.get('/questions/:id',requirePermission(P.questionRead),handle(async(req,res)=>send(res,await bank.detail(uuid(req.params.id),req.query.revision?revision(req.query.revision):undefined))));
  router.put('/questions/:id',requirePermission(P.questionAuthor),writeLimit,handle(async(req,res)=>{
    const body=z.object({document:z.record(z.string(),z.unknown()),base:BaseSchema}).strict().parse(req.body);
    return send(res,await bank.save({...body,questionId:uuid(req.params.id),...actor(req)}));
  }));
  for(const action of ['reviewed','approved','changes_requested'])router.post(`/questions/:id/${action}`,requirePermission(action==='approved'?P.questionApprove:P.questionReview),writeLimit,handle(async(req,res)=>{
    const body=z.object({revision:z.number().int().positive(),base:BaseSchema,reason:z.string().trim().min(1).max(2000),contentChecked:z.boolean(),assetsChecked:z.boolean()}).strict().parse(req.body);
    return send(res,await bank.review({...body,questionId:uuid(req.params.id),action,...actor(req)}));
  }));
  router.post('/imports/preview',requirePermission(P.questionImport),writeLimit,(req,res,next)=>upload(req,res,e=>e?res.status(413).json({success:false,code:'UPLOAD_REJECTED',error:'Choose one ZIP/JSON under 60 MB'}):next()),handle(async(req,res)=>{
    if(!req.file)throw fail(422,'BUNDLE_REQUIRED','Choose a review ZIP or versioned JSON file');
    let destination;try{destination=DestinationSchema.parse(JSON.parse(req.body.destination));}catch{throw fail(422,'DESTINATION_REQUIRED','Choose the destination book, edition and chapter');}
    return send(res,await imports.preview({bytes:req.file.buffer,mime:req.file.originalname.toLowerCase().endsWith('.json')?'application/json':'application/zip',destination,...actor(req)}),201);
  }));
  router.get('/imports',requirePermission(P.questionImport),handle(async(req,res)=>send(res,await imports.history(req.platformAuthor.id))));
  router.get('/imports/:id',requirePermission(P.questionImport),handle(async(req,res)=>{const query=z.object({brief:z.enum(['true','false']).default('false')}).strict().parse(req.query);return send(res,await imports.status(uuid(req.params.id),req.platformAuthor.id,{brief:query.brief==='true'}));}));
  router.get('/imports/:id/report',requirePermission(P.questionImport),handle(async(req,res)=>{
    res.setHeader('content-disposition',`attachment; filename="question-import-${uuid(req.params.id)}.json"`);return res.json(await imports.status(req.params.id,req.platformAuthor.id));
  }));
  for(const action of ['commit','retry','cancel'])router.post(`/imports/:id/${action}`,requirePermission(P.questionImport),writeLimit,handle(async(req,res)=>{
    const body=z.object({acceptUpdates:z.boolean().default(false)}).strict().parse(req.body||{});
    return send(res,await imports.transition({...body,jobId:uuid(req.params.id),action,...actor(req)}),202);
  }));
  router.get('/questions/:id/assets/:assetId/:revision/download',requirePermission(P.questionRead),handle(async(req,res)=>{
    const q=await bank.detail(uuid(req.params.id),revision(req.query.questionRevision)),assetId=uuid(req.params.assetId),rev=revision(req.params.revision);
    if(!(q.document.assets||[]).some(a=>a.assetId===assetId&&a.revision===rev))throw fail(404,'QUESTION_ASSET_NOT_FOUND','Figure is not linked to this question revision');
    return send(res,await bank.resources.downloadAsset(assetId,rev));
  }));
  router.post('/paper-preview',requirePermission(P.questionRead),handle(async(req,res)=>{
    const body=z.object({title:z.string().max(200).default('Question paper'),teacherKey:z.boolean().default(false),
      questions:z.array(z.object({id:z.uuid(),revision:z.number().int().positive()}).strict()).min(1).max(100),
      resolutions:z.array(z.object({groupId:z.string().max(200),reason:z.string().trim().min(10).max(2000)}).strict()).max(100).default([])}).strict().parse(req.body);
    const rows=await Promise.all(body.questions.map(q=>bank.detail(q.id,q.revision))),questions=rows.map(toRuntimeQuestion);assertSelection(questions,body.resolutions);
    const media=new Map();for(const q of questions)for(const a of q.assets.filter(a=>body.teacherKey||a.role==='student')){
      const key=`${a.assetId}:${a.revision}:${a.checksum}`;if(!media.has(key))media.set(key,(await bank.resources.downloadAsset(a.assetId,a.revision)).url);
    }
    return send(res,{html:renderQuestionPaper({title:body.title,questions,teacherKey:body.teacherKey,media,draft:rows.some(q=>q.review_state!=='approved')}),totalMarks:questions.reduce((s,q)=>s+q.default_marks,0),expiresIn:300});
  }));
  return router;
}
