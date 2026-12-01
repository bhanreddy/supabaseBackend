import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { imageProvider, imageConfiguration, imageHash, imageKey, imageDeliveryUrl, parseImageDeliveryUrl, detectImageType } from '../services/images/imagePolicy.js';
import { createImageObjectStore } from '../services/images/imageObjectStore.js';
import { createImageRegistry } from '../services/images/imageRegistry.js';
import { createImageStorageService } from '../services/images/imageStorageService.js';
import { createReferenceRewriter, referenceCatalog, referenceRows, changeReference, rollbackReferences, migrateImageReferences } from '../services/images/imageReferences.js';
import { classifySource, sourceReader, sourceUrl, verifyCutover, verifyDelivery, copyImage } from '../services/images/imageMigration.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyImageSchema, checkImageSchema } from '../services/images/imageSchema.js';
import { isSchoolDiaryImageUrl, diaryStoragePathFromUrl } from '../utils/diaryStoragePath.js';
import worker from '../cloudflare/avatar-worker.js';

const env={NEXMAXX_ENVIRONMENT:'staging',R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET:'sims',R2_PREFIX:'staging/nexmaxx',
  R2_ACCESS_KEY_ID:'test',R2_SECRET_ACCESS_KEY:'test',R2_IMAGE_PUBLIC_BASE_URL:'https://images.example'};
const config=imageConfiguration(env);
const jpeg=Buffer.from([255,216,255,224,1,2,3,4]);
const uuid='11111111-1111-4111-8111-111111111111';
const meta={bucket:'diary-attachments',path:`12/photos/${uuid}.jpg`,schoolId:12,visibility:'public',checksum:imageHash(jpeg),mimeType:'image/jpeg',size:jpeg.length};

async function fixture(t) {
  const pg=new PGlite();t.after(()=>pg.close());
  await pg.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
    CREATE TABLE schools(id integer PRIMARY KEY);INSERT INTO schools VALUES(12),(13);
    CREATE TABLE schema_migrations(filename text PRIMARY KEY);`);
  const adapt=value=>value?.__imageJsonValue ?? (Array.isArray(value)?'{'+value.map(v=>'"'+String(v).replaceAll('\\','\\\\').replaceAll('"','\\"')+'"').join(',')+'}':value);
  // PGlite omits session locks; serialization behavior is separately exercised
  // through compare-and-set failures using the real registry SQL.
  const unsafe=async(text,values=[])=>{
    if(text.includes('pg_advisory_xact_lock'))return[];
    if(!values.length && text.includes(';'))return (await pg.exec(text)).at(-1)?.rows || [];
    // postgres.js JSON-encodes inferred JSONB parameters. Simulate that here so
    // passing an already-stringified document fails just as it does on the wire.
    const jsonPositions=new Set([...text.matchAll(/\$(\d+)::jsonb/g)].map(match=>Number(match[1])-1));
    const parameters=values.map((value,i)=>value?.__imageJsonValue!==undefined?adapt(value):jsonPositions.has(i)?JSON.stringify(value):adapt(value));
    return (await pg.query(text,parameters)).rows;
  };
  const db=(strings,...values)=>unsafe(strings.reduce((s,p,i)=>s+p+(i<values.length?`$${i+1}`:''),''),values);
  db.json=value=>({__imageJsonValue:JSON.stringify(value)});
  db.unsafe=unsafe;db.begin=async fn=>{await pg.exec('BEGIN');try{const result=await fn(db);await pg.exec('COMMIT');return result;}catch(e){await pg.exec('ROLLBACK');throw e;}};
  await applyImageSchema(db);
  return {pg,db,registry:createImageRegistry(db)};
}

test('image policy fails closed and keys separate schools, public/private and environments',()=>{
  assert.equal(imageProvider({}),'supabase');assert.throws(()=>imageProvider({IMAGE_STORAGE_PROVIDER:'typo'}));
  for(const url of ['http://images.example','https://x.r2.dev','https://x.r2.cloudflarestorage.com','https://images.example/path'])assert.throws(()=>imageConfiguration({...env,R2_IMAGE_PUBLIC_BASE_URL:url}));
  assert.throws(()=>imageConfiguration({...env,NEXMAXX_ENVIRONMENT:'restore'}));
  const key=imageKey(config,meta);assert.ok(key.startsWith('staging/nexmaxx/images/public/12/diary-attachments/'));
  assert.throws(()=>imageKey(config,{...meta,schoolId:13}),{code:'IMAGE_TENANT_MISMATCH'});
  assert.throws(()=>imageKey(config,{...meta,path:'12/../13/x.jpg'}));
  assert.throws(()=>imageKey(config,{...meta,schoolId:null}));
  assert.ok(imageKey(config,{...meta,schoolId:null,visibility:'private'}).includes('/private/unassigned/'));
});

test('R2 diary URLs round-trip logical paths and reject spoofed origins, schools and path hashes',t=>{
  const old=process.env.R2_IMAGE_PUBLIC_BASE_URL;process.env.R2_IMAGE_PUBLIC_BASE_URL=env.R2_IMAGE_PUBLIC_BASE_URL;
  t.after(()=>{if(old===undefined)delete process.env.R2_IMAGE_PUBLIC_BASE_URL;else process.env.R2_IMAGE_PUBLIC_BASE_URL=old;});
  const url=imageDeliveryUrl(config,imageKey(config,meta),meta.path);
  assert.deepEqual(parseImageDeliveryUrl(url,meta.bucket,12,env),{path:meta.path,schoolId:12});
  assert.equal(isSchoolDiaryImageUrl(url,12,'https://school.supabase.co'),true);
  assert.equal(diaryStoragePathFromUrl(url),meta.path);
  for(const bad of [url.replace('images.example','evil.example'),url.replace('/public/12/','/public/13/'),url.replace('path=12','path=13')])assert.equal(isSchoolDiaryImageUrl(bad,12,'https://school.supabase.co'),false);
});

test('image detection and classification retain unknown-owner images privately',()=>{
  assert.equal(detectImageType(jpeg),'image/jpeg');assert.equal(detectImageType(Buffer.from('<html>fake image</html>')),null);
  assert.equal(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),'image/svg+xml');
  const object={id:uuid,bucket_id:'avatars',name:'school-assets/12/principal-signature.jpg',public:true,source_version:'version'};
  assert.equal(classifySource(object,'image/jpeg',new Set([12])).visibility,'public');
  assert.equal(classifySource({...object,bucket_id:'admission-documents',name:'12/app/file.jpg'},'image/jpeg',new Set([12])).visibility,'private');
  assert.equal(classifySource({...object,name:'unknown/file.jpg'},'image/jpeg',new Set([12])).classification,'private-review');
  assert.equal(classifySource({...object,bucket_id:'unregistered'},'image/jpeg',new Set([12])).visibility,'private');
});

test('immutable R2 writes verify bytes, preserve source IDs and refuse overwrite conflicts',async()=>{
  let existing=jpeg;const calls=[];
  const client={async send(command){calls.push(command);if(command.constructor.name==='PutObjectCommand')throw Object.assign(new Error('exists'),{$metadata:{httpStatusCode:412}});return{ContentLength:existing.length,Body:Readable.from([existing])};}};
  const store=createImageObjectStore(config,client);
  await store.put({...meta,sourceObjectId:uuid},jpeg);
  assert.equal(calls[0].input.IfNoneMatch,'*');assert.equal(calls[0].input.Metadata['supabase-object-id'],uuid);
  existing=Buffer.alloc(jpeg.length,1);await assert.rejects(()=>store.put(meta,jpeg),{code:'IMAGE_CHECKSUM_MISMATCH'});
  await assert.rejects(()=>store.checksum('production/nexmaxx/images/private/secret',3),{code:'IMAGE_KEY_INVALID'});
});

test('private signing requires an active same-school private object',async()=>{
  const store=createImageObjectStore(config,{send:async()=>({})});
  const privateMeta={...meta,bucket:'anecdote-evidence',visibility:'private'};
  const row={school_id:12,status:'active',visibility:'private',r2_key:imageKey(config,privateMeta),mime_type:'image/jpeg'};
  for(const [changed,school,ttl] of [[row,13,900],[{...row,status:'removed'},12,900],[{...row,visibility:'public'},12,900],[row,12,7200]])await assert.rejects(()=>store.sign(changed,school,ttl),{code:'IMAGE_ACCESS_DENIED'});
  const complete={...row,logical_bucket:privateMeta.bucket,logical_path:privateMeta.path,checksum:privateMeta.checksum,r2_bucket:config.bucket};
  const real=createImageObjectStore(config);
  const signed=new URL(await real.sign(complete,12,900));
  assert.equal(signed.hostname,`${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);assert.equal(signed.searchParams.get('X-Amz-Expires'),'900');
  await assert.rejects(()=>real.sign({...complete,r2_key:complete.r2_key.replace('/private/12/','/private/13/')},12,900),{code:'IMAGE_ACCESS_DENIED'});
});

test('registry is additive, protected, resumable and rejects a stale pointer activation',async t=>{
  const f=await fixture(t);await applyImageSchema(f.db);await checkImageSchema(f.db);
  const store=createImageObjectStore(config,{send:async()=>({})});
  const row=await f.registry.intent(meta,store.plan(meta),config);await f.registry.verified(row.id);
  await f.db.begin(tx=>f.registry.activate(tx,row,null));
  assert.equal((await f.registry.current(meta.bucket,meta.path,12)).id,row.id);
  const newer={...meta,checksum:imageHash(Buffer.from('new'))};
  const next=await f.registry.intent(newer,store.plan(newer),config);await f.registry.verified(next.id);
  await assert.rejects(()=>f.db.begin(tx=>f.registry.activate(tx,next,null)),{code:'IMAGE_CHANGED'});
  await f.db.begin(tx=>f.registry.activate(tx,next,row.id));
  assert.equal((await f.registry.current(meta.bucket,meta.path,12)).id,next.id);
  await f.registry.remove(meta.bucket,meta.path,12);assert.equal(await f.registry.current(meta.bucket,meta.path,12),null);
  assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM image_storage_objects")).rows[0].n,2);
  assert.equal((await f.pg.query("SELECT has_table_privilege('authenticated','image_storage_objects','SELECT') AS allowed")).rows[0].allowed,false);
});

test('image uploads use R2; non-images stay in Supabase; failed writes leave a durable intent',async t=>{
  const f=await fixture(t);const calls=[];let fail=false;
  const store={config,plan:m=>({key:imageKey(config,m),url:imageDeliveryUrl(config,imageKey(config,m),m.path)}),async put(){if(fail)throw new Error('offline');}};
  const service=createImageStorageService({db:f.db,registry:f.registry,provider:()=> 'r2',getStore:()=>store,storage:{from:()=>({async upload(){calls.push('supabase');return{};},getPublicUrl:()=>({data:{publicUrl:'https://source/audio.mp3'}})})}});
  const uploaded=await service.upload({bucket:meta.bucket,path:meta.path,schoolId:12,bytes:jpeg,mimeType:'image/jpeg'});
  assert.ok(uploaded.url.startsWith('https://images.example/'));assert.deepEqual(calls,[]);
  const untyped=await service.upload({bucket:meta.bucket,path:'12/photos/untyped.jpg',schoolId:12,bytes:jpeg,mimeType:'application/octet-stream'});
  assert.ok(untyped.url.startsWith('https://images.example/'));assert.deepEqual(calls,[]);
  await service.upload({bucket:meta.bucket,path:'12/audio/test.mp3',schoolId:12,bytes:Buffer.from('audio'),mimeType:'audio/mpeg'});assert.deepEqual(calls,['supabase']);
  fail=true;await assert.rejects(()=>service.upload({bucket:meta.bucket,path:'12/photos/fail.jpg',schoolId:12,bytes:jpeg,mimeType:'image/jpeg'}));
  assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM image_storage_objects WHERE status='pending'")).rows[0].n,1);
  await assert.rejects(()=>service.upload({bucket:meta.bucket,path:'12/photos/bad.jpg',schoolId:12,bytes:Buffer.from('<html>'),mimeType:'image/jpeg'}),{code:'IMAGE_TYPE_MISMATCH'});
  assert.deepEqual(await service.remove({bucket:meta.bucket,paths:[meta.path],schoolId:12}),{removed:0,retained:1});
});

test('reference rewriting handles exact URLs, rich content, JSON and relative URLs without changing logical paths',()=>{
  const row={id:uuid,school_id:12,logical_bucket:meta.bucket,logical_path:meta.path,visibility:'public',public_url:'https://images.example/new.jpg'};
  const source=`https://school.supabase.co/storage/v1/object/public/${meta.bucket}/${meta.path}?v=1`;
  const rewriter=createReferenceRewriter([row],'https://school.supabase.co');
  assert.equal(rewriter.rewrite(source,12).value,row.public_url);
  assert.equal(rewriter.rewrite(`${meta.bucket}/${meta.path}`,12).value,row.public_url);
  assert.deepEqual(rewriter.rewrite({attachments:[source]},12).value,{attachments:[row.public_url]});
  assert.equal(rewriter.rewrite(`<img src="${source}">`,12).value,`<img src="${row.public_url}">`);
  assert.equal(rewriter.rewrite(meta.path,12,{column:'storage_path'}).value,meta.path);
  assert.equal(rewriter.rewrite({storage_path:`${meta.bucket}/${meta.path}`},12,{column:'snapshot'}).changed,false);
  const unsafeJson=`{"sequence":9007199254740993,"url":"${source}"}`;
  assert.equal(rewriter.rewrite(unsafeJson,12).value,`{"sequence":9007199254740993,"url":"${row.public_url}"}`);
  assert.throws(()=>rewriter.rewrite(source,13),{code:'IMAGE_REFERENCE_TENANT_MISMATCH'});
  assert.equal(rewriter.rewrite('https://evil.example/file.jpg',12).changed,false);
  rewriter.rewrite('https://school.supabase.co/storage/v1/object/public/diary-attachments/12/missing.jpg',12);
  assert.equal(rewriter.unresolved.size,1);
  const privateRow={...row,visibility:'private',public_url:null};
  assert.equal(createReferenceRewriter([privateRow],'https://school.supabase.co').rewrite(source,12,{column:'file_url'}).value,meta.path);
  assert.deepEqual(createReferenceRewriter([privateRow],'https://school.supabase.co').rewrite({file_url:source},12,{column:'snapshot'}).value,{file_url:meta.path});
  const staged={...row,status:'verified',public_url:'https://images.example/staged.jpg'};
  const active={...row,status:'active'};
  assert.equal(createReferenceRewriter([active,staged],'https://school.supabase.co').rewrite(source,12).value,active.public_url);
  assert.equal(createReferenceRewriter([row],'https://school.supabase.co',{scopeBucket:'avatars'}).rewrite(`${meta.bucket}/${meta.path}`,12).changed,false);
});

test('real reference SQL preserves types, uses school/old-value guards, and rollback preserves later edits',async t=>{
  const f=await fixture(t);
  await f.pg.exec(`CREATE TABLE image_fixture(id integer PRIMARY KEY,school_id integer,photo_url text,data jsonb,paths text[],updated_at timestamptz DEFAULT '2000-01-01');
    INSERT INTO image_fixture(id,school_id,photo_url,data,paths) VALUES(1,12,'old','{"url":"old"}',ARRAY['old']);`);
  const table=(await referenceCatalog(f.db)).find(t=>t.name==='image_fixture');
  const rows=[];for await(const row of referenceRows(f.db,table,12))rows.push(row);
  for(const [column,next] of [['photo_url','new'],['data',{url:'new'}],['paths',['new']]])await f.db.begin(tx=>changeReference(tx,{table,column,row:rows[0],next,objectIds:[uuid],runId:uuid}));
  assert.deepEqual((await f.pg.query('SELECT data,paths FROM image_fixture')).rows[0],{data:{url:'new'},paths:['new']});
  assert.equal((await f.pg.query("SELECT updated_at>'2000-01-02' AS refreshed FROM image_fixture")).rows[0].refreshed,true);
  await assert.rejects(()=>f.db.begin(tx=>changeReference(tx,{table,column:'photo_url',row:rows[0],next:'stale',objectIds:[uuid],runId:uuid})),{code:'IMAGE_REFERENCE_CHANGED'});
  await f.pg.exec("UPDATE image_fixture SET photo_url='later-upload'");
  assert.deepEqual(await rollbackReferences(f.db,uuid,[table]),{restored:2,conflicted:1});
  assert.equal((await f.pg.query('SELECT photo_url FROM image_fixture')).rows[0].photo_url,'later-upload');
});

test('source URL encoding, signature reads, bounded streaming and source changes are verified',async()=>{
  const object={bucket_id:'avatars',name:'12/a #?.jpg',metadata:{size:jpeg.length}};
  assert.equal(sourceUrl('https://school.supabase.co',object),'https://school.supabase.co/storage/v1/object/avatars/12/a%20%23%3F.jpg');
  const reader=sourceReader({supabaseUrl:'https://school.supabase.co',serviceRoleKey:'fixture',fetchImpl:async()=>new Response(jpeg)});
  assert.equal(await reader.inspect(object),'image/jpeg');
  const copied=await reader.download(object,'image/jpeg');assert.equal(copied.checksum,imageHash(jpeg));await copied.dispose();assert.equal(fs.existsSync(copied.file),false);
  const bad=sourceReader({supabaseUrl:'https://school.supabase.co',serviceRoleKey:'fixture',fetchImpl:async()=>new Response(Buffer.concat([jpeg,jpeg]))});
  await assert.rejects(()=>bad.download(object,'image/jpeg'),{code:'SOURCE_SIZE_CHANGED'});
  await verifyDelivery('https://images.example/file',imageHash(jpeg),jpeg.length,async()=>new Response(jpeg));
  await assert.rejects(()=>verifyDelivery('https://images.example/file',imageHash(jpeg),jpeg.length-1,async()=>new Response(jpeg)),{code:'IMAGE_DELIVERY_SIZE'});
});

test('cutover requires deployed readiness and public Worker never serves private or unrelated objects',async()=>{
  const health={ok:true,image_storage:'r2',avatar_storage:'r2',image_delivery:config.publicBase};
  await verifyCutover('https://api.example/readyz',config,async()=>Response.json(health));
  await assert.rejects(()=>verifyCutover('https://api.example/readyz',config,async()=>Response.json({...health,avatar_storage:'supabase'})),{code:'IMAGE_CUTOVER_NOT_READY'});
  const calls=[];const binding={IMAGE_PREFIX:config.imagePrefix,AVATARS:{async get(key){calls.push(key);return{size:jpeg.length,httpEtag:'"test"',body:Readable.toWeb(Readable.from(jpeg))};}}};
  const url=imageDeliveryUrl(config,imageKey(config,meta),meta.path);
  const response=await worker.fetch(new Request(url),binding);assert.equal(response.status,200);assert.equal(response.headers.get('Content-Type'),'image/jpeg');
  assert.equal(calls[0],imageKey(config,meta));assert.deepEqual(Buffer.from(await response.arrayBuffer()),jpeg);
  const count=calls.length;
  for(const bad of [url.replace('/public/','/private/'),url.replace('/public/12/','/public/unassigned/'),'https://images.example/images/','https://images.example/production/backup/file.jpg'])assert.equal((await worker.fetch(new Request(bad),binding)).status,404);
  assert.equal(calls.length,count);
});

test('copy-only is resumable, apply rechecks source bytes, and later R2 writes are never overwritten',async t=>{
  const f=await fixture(t);let source=jpeg;let downloads=0;const uploaded=new Map();
  const reader={async download(){downloads++;const directory=await mkdtemp(path.join(tmpdir(),'image-copy-test-'));const file=path.join(directory,'image');await writeFile(file,source);return{file,size:source.length,checksum:imageHash(source),dispose:()=>rm(directory,{recursive:true,force:true})};}};
  const store={config,plan:m=>({key:imageKey(config,m),url:imageDeliveryUrl(config,imageKey(config,m),m.path)}),async put(m,file){uploaded.set(this.plan(m).key,fs.readFileSync(file));}};
  const object={id:uuid,bucket_id:meta.bucket,name:meta.path,source_version:'v1'};
  const m={...meta,sourceObjectId:uuid,sourceVersion:'v1',classification:'classified'};
  const dependencies={object,meta:m,reader,store,registry:f.registry,db:f.db,runId:uuid,delivery:async()=>{}};
  const staged=await copyImage(dependencies);assert.equal(staged.status,'verified');assert.equal(await f.registry.current(meta.bucket,meta.path,12),null);
  const active=await copyImage({...dependencies,apply:true});assert.equal(active.id,staged.id);assert.equal(downloads,3);
  assert.equal((await f.registry.current(meta.bucket,meta.path,12)).status,'active');assert.equal(uploaded.size,1);
  const newer={...m,checksum:imageHash(Buffer.from('later-upload')),sourceObjectId:null};
  const row=await f.registry.intent(newer,store.plan(newer),config);await f.registry.verified(row.id);
  await f.db.begin(tx=>f.registry.activate(tx,row,active.id));
  await assert.rejects(()=>copyImage({...dependencies,apply:true}),{code:'IMAGE_NEWER_VERSION'});
  assert.equal((await f.registry.current(meta.bucket,meta.path,12)).id,row.id);
});

test('migration commits profile and linked contexts together and rollback does not restore a later removal',async t=>{
  const f=await fixture(t);
  const source=`https://school.supabase.co/storage/v1/object/public/avatars/12/${uuid}.jpg`;
  await f.pg.exec(`CREATE TABLE persons(id uuid PRIMARY KEY,school_id integer,photo_url text);
    CREATE TABLE users(id uuid PRIMARY KEY,school_id integer,person_id uuid);
    CREATE TABLE students(id uuid PRIMARY KEY,school_id integer,person_id uuid);
    CREATE TABLE user_access_contexts(id integer PRIMARY KEY,school_id integer,user_id uuid,student_id uuid,photo_url text);
    INSERT INTO persons VALUES('${uuid}',12,'${source}');
    INSERT INTO users VALUES('${uuid}',12,'${uuid}');INSERT INTO students VALUES('${uuid}',12,'${uuid}');
    INSERT INTO user_access_contexts VALUES(1,12,'${uuid}',NULL,'${source}'),(2,12,NULL,'${uuid}','${source}'),(3,13,'${uuid}',NULL,'other-school');`);
  const object={id:uuid,school_id:12,logical_bucket:'avatars',logical_path:`12/${uuid}.jpg`,visibility:'public',public_url:'https://images.example/version.jpg',status:'active'};
  const catalog=await referenceCatalog(f.db);
  const counts={references:0};
  await migrateImageReferences({db:f.db,catalog,rewriter:createReferenceRewriter([object],'https://school.supabase.co'),schoolId:12,apply:true,runId:uuid,counts});
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,object.public_url);
  const rows=(await f.pg.query('SELECT photo_url FROM user_access_contexts ORDER BY id')).rows;
  assert.deepEqual(rows.map(row=>row.photo_url),[object.public_url,object.public_url,'other-school']);
  assert.equal((await f.pg.query('SELECT count(*)::int AS n FROM image_migration_changes')).rows[0].n,3);
  await f.pg.exec('UPDATE persons SET photo_url=NULL;UPDATE user_access_contexts SET photo_url=NULL WHERE school_id=12');
  assert.deepEqual(await rollbackReferences(f.db,uuid,catalog,12),{restored:0,conflicted:3});
});

test('a stale legacy portal context adopts the current R2 profile rather than an older migration copy',async t=>{
  const f=await fixture(t);
  const source=`https://school.supabase.co/storage/v1/object/public/avatars/12/${uuid}.jpg`;
  const current='https://images.example/newer-current-profile.jpg';
  await f.pg.exec(`CREATE TABLE persons(id uuid PRIMARY KEY,school_id integer,photo_url text);
    CREATE TABLE users(id uuid PRIMARY KEY,school_id integer,person_id uuid);
    CREATE TABLE students(id uuid PRIMARY KEY,school_id integer,person_id uuid);
    CREATE TABLE user_access_contexts(id integer PRIMARY KEY,school_id integer,user_id uuid,student_id uuid,photo_url text);
    INSERT INTO persons VALUES('${uuid}',12,'${current}');INSERT INTO users VALUES('${uuid}',12,'${uuid}');
    INSERT INTO user_access_contexts VALUES(1,12,'${uuid}',NULL,'${source}');`);
  const object={id:uuid,school_id:12,logical_bucket:'avatars',logical_path:`12/${uuid}.jpg`,visibility:'public',public_url:'https://images.example/copied-old-profile.jpg',status:'active'};
  const catalog=await referenceCatalog(f.db);const counts={references:0};
  await migrateImageReferences({db:f.db,catalog,rewriter:createReferenceRewriter([object],'https://school.supabase.co'),schoolId:12,apply:true,runId:uuid,counts});
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,current);
  assert.equal((await f.pg.query('SELECT photo_url FROM user_access_contexts')).rows[0].photo_url,current);
});

test('append-only audit evidence is inventoried without rewriting its historical URLs',async t=>{
  const f=await fixture(t);const source=`https://school.supabase.co/storage/v1/object/public/diary-attachments/${meta.path}`;
  await f.pg.exec(`CREATE TABLE audit_logs(id integer PRIMARY KEY,school_id integer,payload jsonb);
    INSERT INTO audit_logs VALUES(1,12,'{"url":"${source}"}');`);
  const row={id:uuid,school_id:12,logical_bucket:meta.bucket,logical_path:meta.path,visibility:'public',public_url:'https://images.example/new.jpg'};
  const counts={references:0};const catalog=await referenceCatalog(f.db);
  await migrateImageReferences({db:f.db,catalog,rewriter:createReferenceRewriter([row],'https://school.supabase.co'),apply:true,runId:uuid,counts});
  assert.equal((await f.pg.query('SELECT payload FROM audit_logs')).rows[0].payload.url,source);
  assert.equal(counts.auditReferences,1);assert.equal(counts.references,0);
});
