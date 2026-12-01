import { checksumOf } from './chapterFrameworkSchema.js';
export function authoringError(statusCode,code,message,current){return Object.assign(new Error(message),{statusCode,code,...(current?{current}:{})});}
export async function reserveReceipt(tx,actorId,operation,key,input){
  if(typeof key!=='string'||!/^[A-Za-z0-9._:-]{8,128}$/.test(key))throw authoringError(400,'INVALID_IDEMPOTENCY_KEY','Provide a stable idempotency key for this operation');
  const hash=checksumOf(input);
  await tx`INSERT INTO public.curriculum_authoring_requests(actor_internal_user_id,operation,request_key,request_hash,response)
    VALUES(${actorId},${operation},${key},${hash},'{}'::jsonb) ON CONFLICT DO NOTHING`;
  const [receipt]=await tx`SELECT request_hash,response FROM public.curriculum_authoring_requests
    WHERE actor_internal_user_id=${actorId} AND operation=${operation} AND request_key=${key} FOR UPDATE`;
  if(receipt.request_hash!==hash)throw authoringError(409,'IDEMPOTENCY_KEY_REUSED','This request key identifies a different operation payload');
  return {
    replay:Object.keys(receipt.response).length?receipt.response:null,
    finish:async response=>{const wire=JSON.parse(JSON.stringify(response));await tx`UPDATE public.curriculum_authoring_requests SET response=${tx.json(wire)}
      WHERE actor_internal_user_id=${actorId} AND operation=${operation} AND request_key=${key}`;return wire;},
  };
}
export function requireBase(base,current,code){
  if(!base)throw authoringError(428,`${code}_PRECONDITION_REQUIRED`,'Reload the central revision before saving',current);
  if(base.revision!==current.revision||base.checksum!==current.checksum)throw authoringError(409,`${code}_CONFLICT`,'Another author changed this revision. Preserve local edits and reload or compare.',current);
}
