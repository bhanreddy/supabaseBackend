import { S3Client,PutObjectCommand,GetObjectCommand,HeadObjectCommand,DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'node:crypto';
const fail=(statusCode,code,message)=>Object.assign(new Error(message),{statusCode,code});
import { r2Configuration } from '../../config/r2.js';
export { r2Configuration } from '../../config/r2.js';
export function createR2ObjectStore(config=r2Configuration(),client){
  client ||= new S3Client({region:'auto',endpoint:config.endpoint,credentials:config.credentials,maxAttempts:3,
    requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});
  const logicalPrefix=config.logicalPrefix||config.prefix;
  const assertKey=key=>{if(typeof key!=='string'||!key.startsWith(logicalPrefix+'/')||!/^[-a-zA-Z0-9_/.]+$/.test(key)||key.split('/').some(p=>!p||p==='.'||p==='..'))throw fail(400,'INVALID_STORAGE_KEY','Object key is outside this environment');};
  const physicalKey=key=>{assertKey(key);return config.prefix+key.slice(logicalPrefix.length);};
  const send=(command)=>client.send(command,{abortSignal:AbortSignal.timeout(20000)});
  const read=async(key,maxBytes)=>{
    assertKey(key);const object=await send(new GetObjectCommand({Bucket:config.bucket,Key:physicalKey(key)}));
    if(object.ContentLength>maxBytes){object.Body?.destroy?.();throw fail(413,'ASSET_TOO_LARGE','Object exceeds its authorized size');}
    const chunks=[];let total=0;
    try{for await(const chunk of object.Body){total+=chunk.length;if(total>maxBytes)throw fail(413,'ASSET_TOO_LARGE','Object exceeds its authorized size');chunks.push(chunk);}}
    finally{object.Body?.destroy?.();}
    return Buffer.concat(chunks);
  };
  return {
    bucket:config.logicalBucket||config.bucket,prefix:logicalPrefix,physicalBucket:config.bucket,physicalPrefix:config.prefix,endpoint:config.endpoint,
    async uploadUrl(key,mime,size,expiresIn=900){assertKey(key);if(!key.includes('/quarantine/'))throw fail(400,'UPLOAD_LOCATION_INVALID','Only quarantine objects may receive upload credentials');
      return getSignedUrl(client,new PutObjectCommand({Bucket:config.bucket,Key:physicalKey(key),ContentType:mime,ContentLength:size}),{expiresIn});},
    read,
    async putQuarantine(key,bytes,mime){assertKey(key);if(!key.startsWith(logicalPrefix+'/quarantine/'))throw fail(400,'UPLOAD_LOCATION_INVALID','Only quarantine objects may be staged');
      await send(new PutObjectCommand({Bucket:config.bucket,Key:physicalKey(key),Body:bytes,ContentType:mime,CacheControl:'private, no-store',ContentMD5:crypto.createHash('md5').update(bytes).digest('base64')}));},
    async head(key){assertKey(key);return send(new HeadObjectCommand({Bucket:config.bucket,Key:physicalKey(key)}));},
    async putImmutable(key,bytes,mime){assertKey(key);const checksum=crypto.createHash('sha256').update(bytes).digest('hex');
      try{await send(new PutObjectCommand({Bucket:config.bucket,Key:physicalKey(key),Body:bytes,ContentType:mime,CacheControl:'private, no-store',ContentDisposition:mime==='application/pdf'?'attachment':undefined,IfNoneMatch:'*',Metadata:{sha256:checksum},ContentMD5:crypto.createHash('md5').update(bytes).digest('base64')}));}
      catch(error){if(error.$metadata?.httpStatusCode!==412)throw error;const existing=await read(key,bytes.length);if(crypto.createHash('sha256').update(existing).digest('hex')!==checksum)throw fail(409,'IMMUTABLE_OBJECT_CONFLICT','An immutable object already exists with different bytes');}
      return {checksum,size:bytes.length};},
    async downloadUrl(key,mime,expiresIn=300){assertKey(key);return getSignedUrl(client,new GetObjectCommand({Bucket:config.bucket,Key:physicalKey(key),ResponseContentType:mime,ResponseCacheControl:'private, no-store',ResponseContentDisposition:mime==='application/pdf'?'attachment':undefined}),{expiresIn});},
    async deleteQuarantine(key){assertKey(key);if(!key.startsWith(logicalPrefix+'/quarantine/'))throw fail(409,'IMMUTABLE_OBJECT_PROTECTED','Published and historical asset objects cannot be deleted through the upload cleanup path');await send(new DeleteObjectCommand({Bucket:config.bucket,Key:physicalKey(key)}));},
    // Internal janitor only. Caller must prove an expired/rejected upload and
    // absence of its immutable database revision before invoking this method.
    async deleteUncommittedAsset(key){assertKey(key);if(!key.startsWith(logicalPrefix+'/assets/'))throw fail(409,'INVALID_ORPHAN_KEY','Only an uncommitted asset key may be reclaimed');await send(new DeleteObjectCommand({Bucket:config.bucket,Key:physicalKey(key)}));},
  };
}
