// Shared R2 environment and restore isolation guards. No credentials are logged.
const fail=(statusCode,code,message)=>Object.assign(new Error(message),{statusCode,code});
export function r2Configuration(env=process.env){
  const environment=env.NEXMAXX_ENVIRONMENT;
  if(!['staging','production','restore'].includes(environment)||!env.R2_ACCOUNT_ID||!env.R2_ACCESS_KEY_ID||!env.R2_SECRET_ACCESS_KEY||!env.R2_BUCKET||!env.R2_PREFIX)
    throw fail(503,'R2_UNCONFIGURED','Configure isolated R2 credentials, bucket, environment and prefix before enabling R2 storage');
  if(!/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID)||!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.R2_BUCKET)||!env.R2_PREFIX.startsWith(`${environment}/`)
    ||!/^[-a-zA-Z0-9_/]+$/.test(env.R2_PREFIX)||env.R2_PREFIX.includes('//'))throw fail(503,'R2_ENVIRONMENT_MISMATCH','R2 location must match the application environment');
  const restore=environment==='restore';
  if(restore&&(!env.R2_RESTORE_LOGICAL_BUCKET||!env.R2_RESTORE_LOGICAL_PREFIX||!env.R2_RESTORE_LOGICAL_PREFIX.match(/^(staging|production)\/[a-zA-Z0-9_/-]+$/)||env.NEXMAXX_RESTORE_DISPOSABLE_ACK!=='RESTORE_TO_DISPOSABLE_DATABASE'||(env.R2_BUCKET===env.R2_RESTORE_LOGICAL_BUCKET&&env.R2_PREFIX===env.R2_RESTORE_LOGICAL_PREFIX)))throw fail(503,'R2_RESTORE_MAPPING_INVALID','Restored assets require an explicit disposable acknowledgement and isolated physical storage mapping');
  return {environment,bucket:env.R2_BUCKET,prefix:env.R2_PREFIX.replace(/\/$/,''),...(restore?{logicalBucket:env.R2_RESTORE_LOGICAL_BUCKET,logicalPrefix:env.R2_RESTORE_LOGICAL_PREFIX.replace(/\/$/,'')}:{}),endpoint:`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY}};
}
