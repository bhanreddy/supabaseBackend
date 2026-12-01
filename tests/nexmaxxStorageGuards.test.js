import test from 'node:test';
import assert from 'node:assert/strict';
import ContentStorageService from '../services/content/contentStorageService.js';
test('production cannot silently save curriculum assets on disposable container disk',async()=>{
  const previous=process.env.NODE_ENV;
  process.env.NODE_ENV='production';
  try {
    await assert.rejects(ContentStorageService.putObject({ storageKey:'assets/id/v1/original/a.png',data:Buffer.from('test') }),error=>error.code==='CONTENT_STORAGE_NOT_DURABLE');
    assert.throws(()=>ContentStorageService.generateUploadAuthorization({ assetId:'id',filename:'a.png',contentType:'image/png' }),error=>error.code==='CONTENT_STORAGE_NOT_DURABLE');
  } finally { if (previous===undefined) delete process.env.NODE_ENV;else process.env.NODE_ENV=previous; }
});
test('content signing has no default secret and local object paths cannot escape their bucket',()=>{
  const previous=process.env.CONTENT_SIGNING_SECRET;
  delete process.env.CONTENT_SIGNING_SECRET;
  try { assert.throws(()=>ContentStorageService.SIGNING_SECRET,error=>error.code==='CONTENT_SIGNING_UNCONFIGURED'); }
  finally { if (previous!==undefined) process.env.CONTENT_SIGNING_SECRET=previous; }
  assert.throws(()=>ContentStorageService.localPath(ContentStorageService.BUCKETS.PRIVATE,'../../secret'),error=>error.code==='INVALID_STORAGE_KEY');
  assert.throws(()=>ContentStorageService.localPath('../../outside','file'),error=>error.code==='INVALID_STORAGE_KEY');
});
