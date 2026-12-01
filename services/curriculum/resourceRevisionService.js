import crypto from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { checksumOf } from './chapterFrameworkSchema.js';
import { resolvePlatformActor,writeAudit } from './curriculumAuthoringService.js';
import { reserveReceipt,requireBase,authoringError as fail } from './authoringReceipt.js';
import { createR2ObjectStore } from '../content/r2ObjectStore.js';
import { AssetLinkSchema, validateBankSemantics } from '../questionBank/contracts.js';
export const AssetUploadSchema=z.object({assetId:z.uuid().optional(),audience:z.enum(['student','teacher']).optional(),title:z.string().trim().min(1).max(300),filename:z.string().trim().min(1).max(255).refine(name=>!/[\x00-\x1f\x7f\/\\]/.test(name)&&name!=='.'&&name!=='..','Provide a plain filename without path separators or control characters'),
  mime:z.enum(['image/png','image/jpeg','image/webp','application/pdf']),size:z.number().int().positive().max(100*1024*1024),checksum:z.string().regex(/^[a-f0-9]{64}$/),idempotencyKey:z.string().optional()}).strict();
export const QuestionSchema=z.object({schemaVersion:z.literal(1),title:z.string().min(1).max(300),type:z.enum(['mcq','multiple_select','true_false','fill_blank','match','short_answer','long_answer','numeric','oral','practical','rubric_project','observation']),
  prompt:z.string().trim().min(1).max(20000),options:z.array(z.string().trim().min(1).max(2000)).max(100).optional(),answer:z.unknown(),solution:z.string().max(20000).optional(),marks:z.number().finite().nonnegative().max(1000),
  language:z.string().min(2).max(32),learningOutcomeIds:z.array(z.string()),assets:z.array(AssetLinkSchema).max(100).optional(),metadata:z.record(z.string(),z.unknown()).default({})}).strict().superRefine((q,ctx)=>{
    if(['mcq','multiple_select'].includes(q.type)&&(!q.options||q.options.length<2))ctx.addIssue({code:'custom',path:['options'],message:'Provide at least two options'});
    if(q.options&&new Set(q.options).size!==q.options.length)ctx.addIssue({code:'custom',path:['options'],message:'Options must be distinct'});
    const text=value=>typeof value==='string'&&value.trim().length>0&&value.length<=20000;
    const choice=value=>q.options&&(typeof value==='string'?q.options.includes(value):Number.isSafeInteger(value)&&value>=0&&value<q.options.length);
    let valid=false;
    switch(q.type){
      case 'mcq': valid=choice(q.answer);break;
      case 'multiple_select':valid=Array.isArray(q.answer)&&q.answer.length>0&&q.answer.length<=100&&q.answer.every(choice)&&new Set(q.answer.map(v=>typeof v==='number'?q.options?.[v]:v)).size===q.answer.length;break;
      case 'true_false':valid=typeof q.answer==='boolean';break;
      case 'numeric':valid=typeof q.answer==='number'&&Number.isFinite(q.answer);break;
      case 'fill_blank':valid=text(q.answer)||(Array.isArray(q.answer)&&q.answer.length>0&&q.answer.length<=100&&q.answer.every(text));break;
      case 'match':valid=Array.isArray(q.answer)&&q.answer.length>0&&q.answer.length<=100&&q.answer.every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(text));break;
      default:valid=text(q.answer);
    }
    if(!valid)ctx.addIssue({code:'custom',path:['answer'],message:`Provide a valid answer or assessment criteria for ${q.type}`});
});
export function sniffAsset(bytes){
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
  if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
  if(bytes.toString('ascii',0,5)==='%PDF-'&&bytes.subarray(Math.max(0,bytes.length-2048)).includes(Buffer.from('%%EOF')))return 'application/pdf';
  throw fail(422,'ASSET_MIME_REJECTED','Upload a valid PNG, JPEG, WebP or PDF. SVG requires a verified sanitization pipeline.');
}
export function createResourceRevisionService(sql,{objectStoreFactory=()=>createR2ObjectStore()}={}){
  return {
    async initiateUpload(input){
      const {actorId,requestId,idempotencyKey,...body}=input;const parsed=AssetUploadSchema.parse(body),actor=await resolvePlatformActor(sql,actorId),store=objectStoreFactory();
      if(parsed.mime!=='application/pdf'&&parsed.size>25*1024*1024)throw fail(413,'ASSET_TOO_LARGE','Images must be at most 25 MB');
      let upload=await sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,'asset.upload',idempotencyKey,parsed);if(receipt.replay)return receipt.replay;
        let assetId=parsed.assetId;
        if(assetId){const [asset]=await tx`SELECT id FROM public.curriculum_assets WHERE id=${assetId} AND archived_at IS NULL FOR UPDATE`;if(!asset)throw fail(404,'ASSET_NOT_FOUND','Active curriculum asset not found');}
        else{const [asset]=parsed.audience?await tx`INSERT INTO public.curriculum_assets(title,audience,created_by_internal_user_id) VALUES(${parsed.title},${parsed.audience},${actor.internalUserId}) RETURNING id`:
          await tx`INSERT INTO public.curriculum_assets(title,created_by_internal_user_id) VALUES(${parsed.title},${actor.internalUserId}) RETURNING id`;assetId=asset.id;}
        const [last]=await tx`SELECT COALESCE(max(revision),0)::int AS revision FROM public.curriculum_asset_uploads WHERE asset_id=${assetId}`;
        const id=crypto.randomUUID(),key=`${store.prefix}/quarantine/${id}`;
        const [row]=await tx`INSERT INTO public.curriculum_asset_uploads(id,asset_id,revision,bucket,quarantine_key,expected_checksum,expected_size,mime_type,original_filename,actor_internal_user_id)
          VALUES(${id},${assetId},${last.revision+1},${store.bucket},${key},${parsed.checksum},${parsed.size},${parsed.mime},${parsed.filename},${actor.internalUserId}) RETURNING *`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_ASSET_UPLOAD_CREATED',entityType:'ASSET',entityId:assetId,afterState:{upload_id:id,revision:row.revision},requestId});
        return receipt.finish(row);
      });
      const [current]=await sql`SELECT * FROM public.curriculum_asset_uploads WHERE id=${upload.id} AND actor_internal_user_id=${actor.internalUserId}`;
      if(!current)throw fail(404,'UPLOAD_NOT_FOUND','Your upload session was not found');
      upload=current;
      if(upload.bucket!==store.bucket||!upload.quarantine_key.startsWith(store.prefix+'/quarantine/'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','Upload belongs to another storage environment');
      if(upload.status==='READY')return {upload_id:upload.id,asset_id:upload.asset_id,revision:upload.revision,status:'READY',mime:upload.mime_type};
      if(upload.status!=='UPLOADING')throw fail(410,'UPLOAD_EXPIRED','Create a new upload session');
      if(new Date(upload.expires_at)<=new Date())throw fail(410,'UPLOAD_EXPIRED','Create a new upload session');
      const expires=Math.max(1,Math.min(900,Math.floor((new Date(upload.expires_at)-Date.now())/1000)));
      return {upload_id:upload.id,asset_id:upload.asset_id,revision:upload.revision,mime:upload.mime_type,upload_url:await store.uploadUrl(upload.quarantine_key,upload.mime_type,upload.expected_size,expires),expires_at:upload.expires_at};
    },
    async confirmUpload({uploadId,actorId,requestId}){
      const actor=await resolvePlatformActor(sql,actorId),store=objectStoreFactory();
      const [upload]=await sql`SELECT * FROM public.curriculum_asset_uploads WHERE id=${uploadId} AND actor_internal_user_id=${actor.internalUserId}`;
      if(!upload)throw fail(404,'UPLOAD_NOT_FOUND','Your upload session was not found');
      if(upload.bucket!==store.bucket||!upload.quarantine_key.startsWith(store.prefix+'/quarantine/'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','Upload belongs to another storage environment');
      if(upload.status==='READY'){const [existing]=await sql`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${upload.asset_id} AND revision=${upload.revision}`;return existing;}
      if(upload.status!=='UPLOADING'||new Date(upload.expires_at)<=new Date())throw fail(410,'UPLOAD_EXPIRED','Create a new upload session');
      if(upload.bucket!==store.bucket)throw fail(503,'R2_ENVIRONMENT_MISMATCH','Upload belongs to another storage environment');
      const bytes=await store.read(upload.quarantine_key,upload.expected_size);
      const checksum=crypto.createHash('sha256').update(bytes).digest('hex');
      if(bytes.length!==upload.expected_size||checksum!==upload.expected_checksum||sniffAsset(bytes)!==upload.mime_type)throw fail(422,'ASSET_VERIFICATION_FAILED','Uploaded size, checksum or MIME does not match the authorized file');
      let dimensions={};if(upload.mime_type.startsWith('image/')){try{const image=sharp(bytes,{limitInputPixels:64000000}),metadata=await image.metadata();if(!metadata.width||!metadata.height)throw fail(422,'ASSET_IMAGE_INVALID','Image dimensions are unavailable');await image.stats();dimensions={width:metadata.width,height:metadata.height};}
        catch(error){if(error.statusCode)throw error;throw fail(422,'ASSET_IMAGE_INVALID','Image bytes failed full decoding; upload a complete supported image within the pixel limit');}}
      // No storage calls inside a DB transaction. Object keys include bytes and
      // revision, so retries after a crash cannot replace a committed revision.
      const key=`${store.prefix}/assets/${upload.asset_id}/v${upload.revision}/${checksum}`;
      await store.putImmutable(key,bytes,upload.mime_type);
      const result=await sql.begin(async tx=>{
        const [locked]=await tx`SELECT status,expires_at FROM public.curriculum_asset_uploads WHERE id=${uploadId} FOR UPDATE`;
        if(locked.status==='READY'){const [row]=await tx`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${upload.asset_id} AND revision=${upload.revision}`;return row;}
        if(locked.status!=='UPLOADING')throw fail(409,'UPLOAD_STATE_CHANGED','Upload state changed before confirmation');
        if(new Date(locked.expires_at)<=new Date())throw fail(410,'UPLOAD_EXPIRED','Upload expired during confirmation; create a new upload session');
        const [asset]=await tx`SELECT id FROM public.curriculum_assets WHERE id=${upload.asset_id} AND archived_at IS NULL FOR UPDATE`;if(!asset)throw fail(409,'ASSET_ARCHIVED','Asset was archived during upload');
        const [row]=await tx`INSERT INTO public.curriculum_asset_revisions(asset_id,revision,bucket,storage_key,checksum,mime_type,size_bytes,original_filename,width_px,height_px,verified_at,actor_internal_user_id)
          VALUES(${upload.asset_id},${upload.revision},${store.bucket},${key},${checksum},${upload.mime_type},${bytes.length},${upload.original_filename},${dimensions.width||null},${dimensions.height||null},now(),${actor.internalUserId}) RETURNING *`;
        await tx`UPDATE public.curriculum_asset_uploads SET status='READY' WHERE id=${uploadId}`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_ASSET_VERIFIED',entityType:'ASSET',entityId:upload.asset_id,afterState:{revision:row.revision,checksum},requestId});return row;
      });
      // Cleanup failure is harmless: expiration cleanup repeats this operation.
      await store.deleteQuarantine(upload.quarantine_key).catch(()=>{});return result;
    },
    async listAssets({offset=0,search='',studentOnly=false}={}){
      const start=Number(offset);if(!Number.isSafeInteger(start)||start<0||start>10000||typeof search!=='string'||search.length>200)throw fail(400,'INVALID_PAGE','Invalid asset search');
      const rows=await sql`SELECT a.id,a.title,a.archived_at,r.revision,r.checksum,r.mime_type,r.size_bytes FROM public.curriculum_assets a
        LEFT JOIN LATERAL(SELECT revision,checksum,mime_type,size_bytes FROM public.curriculum_asset_revisions WHERE asset_id=a.id ORDER BY revision DESC LIMIT 1) r ON true
        WHERE a.archived_at IS NULL AND (${!studentOnly} OR COALESCE(to_jsonb(a)->>'audience','student')='student') AND a.title ILIKE ${'%'+search+'%'} ORDER BY a.created_at DESC,a.id LIMIT 51 OFFSET ${start}`;
      return {items:rows.slice(0,50),next_offset:rows.length>50?start+50:null};
    },
    async assetUsage(assetId){return sql`SELECT curriculum_version_id,revision,checksum FROM public.curriculum_release_assets WHERE asset_id=${assetId} ORDER BY curriculum_version_id,revision LIMIT 100`;},
    async archiveAsset({assetId,actorId,requestId}){const actor=await resolvePlatformActor(sql,actorId);return sql.begin(async tx=>{
      const [asset]=await tx`UPDATE public.curriculum_assets SET archived_at=COALESCE(archived_at,now()) WHERE id=${assetId} RETURNING id,archived_at`;
      if(!asset)throw fail(404,'ASSET_NOT_FOUND','Asset not found');await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_ASSET_ARCHIVED',entityType:'ASSET',entityId:assetId,requestId});return asset;});},
    async downloadAsset(assetId,revision){const store=objectStoreFactory();const [asset]=await sql`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${assetId} AND revision=${revision}`;
      if(!asset)throw fail(404,'ASSET_NOT_FOUND','Asset revision not found');if(asset.bucket!==store.bucket||!asset.storage_key.startsWith(store.prefix+'/assets/'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','Asset belongs to another storage environment');
      return {url:await store.downloadUrl(asset.storage_key,asset.mime_type),expires_in:300,checksum:asset.checksum};},
    async saveQuestion({questionId,document,base,actorId,requestId,idempotencyKey}){
      const parsed=QuestionSchema.parse(document),actor=await resolvePlatformActor(sql,actorId);
      validateBankSemantics(parsed);
      const expectedStore=parsed.assets?.length?objectStoreFactory():null;
      return sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,'question.save',idempotencyKey,{questionId:questionId||null,document:parsed,base:base||null});if(receipt.replay)return receipt.replay;
        let id=questionId;
        if(!id){const [q]=await tx`INSERT INTO public.curriculum_questions(created_by_internal_user_id) VALUES(${actor.internalUserId}) RETURNING id`;id=q.id;}
        else{const [q]=await tx`SELECT id FROM public.curriculum_questions WHERE id=${id} AND archived_at IS NULL FOR UPDATE`;if(!q)throw fail(404,'QUESTION_NOT_FOUND','Active question not found');}
        const [latest]=await tx`SELECT revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=${id} ORDER BY revision DESC LIMIT 1`;
        const identity=latest?.document?.metadata?.bank;
        if(identity&&(!parsed.metadata.bank||parsed.metadata.bank.externalCode!==identity.externalCode||parsed.metadata.bank.sourceNamespace!==identity.sourceNamespace||parsed.language!==latest.document.language))throw fail(422,'QUESTION_IDENTITY_IMMUTABLE','Preserve the imported question identity, language and authoring metadata');
        requireBase(base,{revision:latest?.revision||0,checksum:latest?.checksum||null},'QUESTION');
        const checksum=checksumOf(parsed);if(latest?.checksum===checksum)return receipt.finish({question_id:id,revision:latest.revision,checksum:latest.checksum});
        const positions=new Set();
        for(const link of parsed.assets||[]){
          const position=`${link.role}:${link.order}`;if(positions.has(position))throw fail(422,'DUPLICATE_ASSET_POSITION','Use distinct image positions per role');positions.add(position);
          const [asset]=await tx`SELECT r.asset_id,r.bucket,r.storage_key,a.audience,r.width_px,r.height_px FROM public.curriculum_asset_revisions r JOIN public.curriculum_assets a ON a.id=r.asset_id
            WHERE r.asset_id=${link.assetId} AND r.revision=${link.revision} AND r.checksum=${link.checksum} AND r.verified_at IS NOT NULL AND a.archived_at IS NULL`;
          if(!asset)throw fail(422,'ASSET_REVISION_UNAVAILABLE','Use a verified, active asset revision');
          if(asset.bucket!==expectedStore.bucket||!asset.storage_key.startsWith(expectedStore.prefix+'/assets/'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','Linked figure belongs to another storage environment');
          if(link.role==='student'&&asset.audience==='teacher')throw fail(422,'TEACHER_ASSET_PROTECTED','A teacher annotation cannot be linked as a student figure');
          if(asset.width_px&&asset.height_px&&Math.abs(link.printWidthMm/link.printHeightMm-asset.width_px/asset.height_px)>0.005)throw fail(422,'ASSET_PRINT_RATIO_INVALID','Print dimensions must preserve the verified image aspect ratio');
        }
        const [row]=await tx`INSERT INTO public.curriculum_question_revisions(question_id,revision,document,checksum,actor_internal_user_id)
          VALUES(${id},${(latest?.revision||0)+1},${tx.json(parsed)},${checksum},${actor.internalUserId}) RETURNING question_id,revision,checksum`;
        for(const link of parsed.assets||[])await tx`INSERT INTO public.curriculum_question_asset_links(question_id,question_revision,asset_id,asset_revision,asset_checksum,role,placement,sequence,alt_text,print_width_mm,print_height_mm,association)
          VALUES(${id},${row.revision},${link.assetId},${link.revision},${link.checksum},${link.role},${link.placement},${link.order},${link.alt},${link.printWidthMm},${link.printHeightMm},${tx.json({optionId:link.optionId,subpartId:link.subpartId,panel:link.panel,pairId:link.pairId})})`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_QUESTION_SAVED',entityType:'QUESTION',entityId:id,afterState:row,requestId});return receipt.finish(row);
      });
    },
    async loadQuestion(questionId,revision){const [row]=revision?await sql`SELECT question_id,revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=${questionId} AND revision=${revision}`:
      await sql`SELECT question_id,revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=${questionId} ORDER BY revision DESC LIMIT 1`;
      if(!row)throw fail(404,'QUESTION_NOT_FOUND','Question revision not found');return row;},
    async listQuestions({offset=0}={}){const start=Number(offset);if(!Number.isSafeInteger(start)||start<0||start>10000)throw fail(400,'INVALID_PAGE','Invalid question page');
      const rows=await sql`SELECT q.id,r.revision,r.checksum,r.document->>'title' AS title,r.document->>'type' AS type FROM public.curriculum_questions q
        JOIN LATERAL(SELECT revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=q.id ORDER BY revision DESC LIMIT 1) r ON true WHERE q.archived_at IS NULL ORDER BY q.created_at DESC,q.id LIMIT 51 OFFSET ${start}`;
      return {items:rows.slice(0,50),next_offset:rows.length>50?start+50:null};},
  };
}
