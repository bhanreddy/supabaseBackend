import https from 'node:https';
import { S3Client } from '@aws-sdk/client-s3';
import { createR2ObjectStore,r2Configuration } from '../content/r2ObjectStore.js';
// The configured R2 endpoint advertises IPv6 that times out on this network.
// Retain TLS/signing and the shared environment guards; bound connection time.
export function createPaperForgeObjectStore(){
 const config=r2Configuration();
 const client=new S3Client({region:'auto',endpoint:config.endpoint,credentials:config.credentials,maxAttempts:3,
   requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',
   requestHandler:{httpsAgent:new https.Agent({family:4,keepAlive:true}),connectionTimeout:5000,requestTimeout:15000}});
 return createR2ObjectStore(config,client);
}
