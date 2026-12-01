import {z} from 'zod';
import {createAssetRecoveryService} from './assetRecoveryService.js';
import {resolvePlatformActor,writeAudit} from './curriculumAuthoringService.js';
import {authoringError as fail} from './authoringReceipt.js';
import {registerQuestionBankJobs} from '../questionBank/importService.js';
const CONSUMER='curriculum-delivery-index-v1',MAX_ATTEMPTS=8;
const PublishedEvent=z.object({event_id:z.uuid(),curriculum_version_id:z.uuid(),chapter_id:z.uuid(),content_document_id:z.uuid(),revision:z.number().int().positive(),checksum:z.string().regex(/^[a-f0-9]{64}$/),publication_id:z.uuid().optional()}).passthrough();

export function createCurriculumOutboxWorker(sql,{log=()=>{}}={}){
  async function apply(tx,row){
    if(row.event_name!=='curriculum.chapter.published'||row.event_version!==1)throw fail(422,'UNSUPPORTED_CURRICULUM_EVENT','Unsupported curriculum event schema');
    const event=PublishedEvent.parse(row.event_data);
    if(row.event_id!==event.event_id)throw fail(422,'EVENT_ID_MISMATCH','Event envelope identity mismatch');
    const [receipt]=await tx`SELECT event_id FROM public.curriculum_event_receipts WHERE event_id=${row.event_id} AND consumer_name=${CONSUMER}`;
    if(!receipt){
      const [publication]=await tx`SELECT p.id FROM public.content_document_publications p WHERE (${event.publication_id||null}::uuid IS NULL OR p.id=${event.publication_id||null})
        AND p.curriculum_version_id=${event.curriculum_version_id} AND p.master_chapter_id=${event.chapter_id} AND p.content_document_id=${event.content_document_id}
        AND p.revision=${event.revision} AND p.checksum=${event.checksum}`;
      if(!publication)throw fail(422,'EVENT_PUBLICATION_INVALID','Event does not identify an exact committed publication');
      await tx`INSERT INTO public.curriculum_delivery_index(curriculum_version_id,master_chapter_id,content_document_id,publication_id,revision,checksum,event_id)
        VALUES(${event.curriculum_version_id},${event.chapter_id},${event.content_document_id},${publication.id},${event.revision},${event.checksum},${event.event_id})
        ON CONFLICT(curriculum_version_id,master_chapter_id) DO UPDATE SET content_document_id=EXCLUDED.content_document_id,publication_id=EXCLUDED.publication_id,revision=EXCLUDED.revision,checksum=EXCLUDED.checksum,event_id=EXCLUDED.event_id,indexed_at=now()
        WHERE curriculum_delivery_index.revision<EXCLUDED.revision`;
      await tx`INSERT INTO public.curriculum_event_receipts(event_id,consumer_name) VALUES(${row.event_id},${CONSUMER})`;
    }
    await tx`UPDATE public.curriculum_platform_outbox SET status='PROCESSED',processed_at=COALESCE(processed_at,now()),last_error=NULL WHERE id=${row.id}`;
    return {event_id:row.event_id,consumer:CONSUMER,duplicate:!!receipt};
  }
  return {
    async consume(eventId){return sql.begin(async tx=>{const [row]=await tx`SELECT * FROM public.curriculum_platform_outbox WHERE event_id=${eventId} FOR UPDATE`;if(!row)throw fail(404,'EVENT_NOT_FOUND','Event not found');return apply(tx,row);});},
    async drain({limit=30}={}){
      if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('Invalid outbox batch size');let processed=0,failed=0;
      for(let index=0;index<limit;index++){
        let claimed;
        try{
          const result=await sql.begin(async tx=>{
            const [row]=await tx`SELECT * FROM public.curriculum_platform_outbox WHERE status='PENDING' AND next_retry_at<=now() ORDER BY next_retry_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
            if(!row)return null;claimed=row;return apply(tx,row);
          });
          if(!result)break;processed++;log({event:'curriculum.outbox.processed',...result});
        }catch(error){
          if(!claimed)throw error;
          const code=error instanceof z.ZodError?'INVALID_EVENT_SCHEMA':String(error.code||'WORKER_FAILURE').slice(0,100);
          const attempts=claimed.attempts+1,delay=Math.min(300,2**attempts);
          await sql`UPDATE public.curriculum_platform_outbox SET attempts=attempts+1,status=CASE WHEN attempts+1>=${MAX_ATTEMPTS} THEN 'FAILED' ELSE 'PENDING' END,
            last_error=${code},next_retry_at=now()+(${delay}*interval '1 second') WHERE id=${claimed.id} AND status='PENDING' AND attempts=${claimed.attempts}`;
          failed++;log({event:'curriculum.outbox.failed',event_id:claimed.event_id,code,attempt:attempts,poison:attempts>=MAX_ATTEMPTS});
        }
      }
      return {processed,failed};
    },
    async replay({eventId,actorId,reason,requestId}){
      if(typeof reason!=='string'||!reason.trim())throw fail(422,'REPLAY_REASON_REQUIRED','Record why this poison event can be retried');
      const actor=await resolvePlatformActor(sql,actorId);
      return sql.begin(async tx=>{
        const [row]=await tx`SELECT * FROM public.curriculum_platform_outbox WHERE event_id=${eventId} FOR UPDATE`;
        if(!row)throw fail(404,'EVENT_NOT_FOUND','Event not found');if(row.status!=='FAILED')throw fail(409,'EVENT_NOT_POISONED','Only failed poison events need operator replay');
        await tx`UPDATE public.curriculum_platform_outbox SET status='PENDING',attempts=0,last_error=NULL,next_retry_at=now() WHERE id=${row.id}`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_OUTBOX_REPLAYED',entityType:'OUTBOX_EVENT',entityId:eventId,reason,requestId,afterState:{consumer:CONSUMER}});
        return {event_id:eventId,status:'PENDING'};
      });
    },
    async health(){const [row]=await sql`SELECT count(*) FILTER(WHERE status='PENDING')::int AS outbox_pending,
      COALESCE(EXTRACT(epoch FROM now()-min(created_at) FILTER(WHERE status='PENDING')),0)::float AS outbox_oldest_age,
      count(*) FILTER(WHERE status='FAILED')::int AS worker_failures FROM public.curriculum_platform_outbox`;return row;},
  };
}

export async function registerCurriculumJobs(boss,sql,logger){
  await registerQuestionBankJobs(boss,sql,logger);
  if(process.env.NEXMAXX_ASSET_RECOVERY_ENABLED==='true'){
    const recovery=createAssetRecoveryService(sql);
    await boss.work('curriculum-asset-recovery',async()=>{
      const replicated=await recovery.replicate(),cleanup=await recovery.cleanQuarantine(),health=await recovery.health();
      logger[health.asset_backup_oldest_age>900?'error':'info']({event:'curriculum.asset_recovery.health',...replicated,...cleanup,...health,rpo_threshold_seconds:900},'Curriculum asset recovery metrics');
    });
    await boss.schedule('curriculum-asset-recovery','* * * * *',{}, {singletonKey:'curriculum-asset-recovery',retryLimit:3,retryDelay:10});
  }
  if(process.env.NEXMAXX_OUTBOX_ENABLED!=='true')return;
  const worker=createCurriculumOutboxWorker(sql,{log:fields=>logger[fields.poison?'error':'info'](fields,'Curriculum outbox consumer')});
  await boss.work('curriculum-outbox-drain',async()=>{
    for(let batch=0;batch<10;batch++){const result=await worker.drain();if(result.processed+result.failed<30)break;}
    logger.info({event:'curriculum.outbox.health',...await worker.health()},'Curriculum worker metrics');
  });
  await boss.schedule('curriculum-outbox-drain','* * * * *',{}, {singletonKey:'curriculum-outbox',retryLimit:3,retryDelay:5});
  logger.info({event:'curriculum.outbox.ready',consumer:CONSUMER},'Curriculum worker registered');
}
