import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createProfilePhotoService } from '../services/profilePhotoService.js';

const person = '11111111-1111-4111-8111-111111111111';
const user = '22222222-2222-4222-8222-222222222222';
const student = '33333333-3333-4333-8333-333333333333';

async function fixture(t) {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE schools(id integer PRIMARY KEY); INSERT INTO schools VALUES (12),(13);
    CREATE TABLE persons(id uuid PRIMARY KEY, school_id integer, photo_url text, updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
    CREATE TABLE users(id uuid PRIMARY KEY, school_id integer, person_id uuid);
    CREATE TABLE students(id uuid PRIMARY KEY, school_id integer, person_id uuid);
    CREATE TABLE user_access_contexts(id integer PRIMARY KEY, school_id integer, user_id uuid, student_id uuid, photo_url text, updated_at timestamptz);
    CREATE TABLE school_stories(school_id integer, author_photo_url text, expires_at timestamptz);
    INSERT INTO persons(id,school_id,photo_url) VALUES('${person}',12,'https://old.example/photo.jpg');
    INSERT INTO users VALUES('${user}',12,'${person}');
    INSERT INTO students VALUES('${student}',12,'${person}');
    INSERT INTO user_access_contexts(id,school_id,user_id,student_id,photo_url) VALUES
      (1,12,'${user}',NULL,'old'), (2,12,NULL,'${student}','old'), (3,13,'${user}',NULL,'other-school');`);
  await pg.exec(fs.readFileSync(new URL('../migrations/20260930_avatar_r2_cleanup.sql', import.meta.url),'utf8'));
  const db = (strings, ...values) => {
    const text = strings.reduce((s,part,i) => s+part+(i<values.length ? `$${i+1}` : ''),'');
    return pg.query(text,values).then(result=>result.rows);
  };
  db.begin = async callback => { await pg.exec('BEGIN'); try { const result=await callback(db); await pg.exec('COMMIT'); return result; } catch(error) { await pg.exec('ROLLBACK'); throw error; } };
  const objects = new Map();
  const store = {
    url: (school,id,version) => `https://avatars.example/${school}/${id}/${version}.jpg`,
    keyForUrl: (url,school,id) => url?.startsWith(`https://avatars.example/${school}/${id}/`) ? url : null,
    async put(school,id,bytes,{version}) { objects.set(this.url(school,id,version),bytes); },
    async remove(url) { objects.delete(url); },
  };
  const service = createProfilePhotoService({ db, provider:()=> 'r2', getStore:()=>store, log:{warn(){}} });
  return { pg, db, store, objects, service };
}

test('R2 photo updates atomically reach own portals and linked-child contexts, not other schools', async t => {
  const f=await fixture(t); const url=await f.service.replace(12,person,Buffer.from('jpeg'));
  const rows=await f.pg.query('SELECT * FROM user_access_contexts ORDER BY id');
  assert.equal(rows.rows[0].photo_url,url); assert.equal(rows.rows[1].photo_url,url); assert.equal(rows.rows[2].photo_url,'other-school');
  assert.equal((await f.pg.query('SELECT * FROM avatar_object_cleanup')).rows.length,0);
  assert.equal(f.objects.size,1);
  await assert.rejects(()=>f.service.replace(13,person,Buffer.from('bad')),{statusCode:404});
  assert.equal(f.objects.size,1);
});

test('failed storage writes preserve the old reference and a durable retry/cleanup intent', async t => {
  const f=await fixture(t); f.store.put=async()=>{throw new Error('storage down');};
  await assert.rejects(()=>f.service.replace(12,person,Buffer.from('jpeg')));
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,'https://old.example/photo.jpg');
  assert.equal((await f.pg.query('SELECT * FROM avatar_object_cleanup')).rows.length,1);
});

test('a concurrent replacement cannot be overwritten by an older upload', async t => {
  const f=await fixture(t);
  const originalPut=f.store.put.bind(f.store);
  f.store.put=async(...args)=>{await originalPut(...args); await f.db`UPDATE persons SET photo_url = 'newer-photo', updated_at = clock_timestamp() WHERE id=${person}`;};
  await assert.rejects(()=>f.service.replace(12,person,Buffer.from('jpeg')),{code:'PHOTO_CHANGED'});
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,'newer-photo');
  assert.equal((await f.pg.query('SELECT * FROM avatar_object_cleanup')).rows.length,1);
});

test('remove wins against an already-started upload and clears linked portal references', async t => {
  const f=await fixture(t); const originalPut=f.store.put.bind(f.store);
  f.store.put=async(...args)=>{await originalPut(...args); await f.service.remove(12,person);};
  await assert.rejects(()=>f.service.replace(12,person,Buffer.from('jpeg')),{code:'PHOTO_CHANGED'});
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,null);
  assert.equal((await f.pg.query('SELECT photo_url FROM user_access_contexts WHERE school_id=12')).rows.every(row=>row.photo_url===null),true);
});

test('database failure rolls back the photo and contexts while the uploaded orphan remains tracked', async t => {
  const f=await fixture(t); await f.pg.exec('DROP TABLE user_access_contexts');
  await assert.rejects(()=>f.service.replace(12,person,Buffer.from('jpeg')));
  assert.equal((await f.pg.query('SELECT photo_url FROM persons')).rows[0].photo_url,'https://old.example/photo.jpg');
  assert.equal((await f.pg.query('SELECT * FROM avatar_object_cleanup')).rows.length,1);
});

test('replacement retention, removal, and retryable cleanup preserve referenced objects', async t => {
  const f=await fixture(t);
  const first=await f.service.replace(12,person,Buffer.from('first'));
  const second=await f.service.replace(12,person,Buffer.from('second'));
  assert.equal((await f.pg.query('SELECT reason FROM avatar_object_cleanup')).rows[0].reason,'replaced');
  await f.service.remove(12,person);
  f.store.remove=async()=>{throw new Error('offline');};
  assert.equal((await f.service.cleanup()).failed,1);
  assert.equal(f.objects.size,2);
  await f.db`UPDATE avatar_object_cleanup SET due_at=now() - interval '1 second'`;
  await f.db`INSERT INTO school_stories VALUES(12,${first},now()+interval '1 day')`;
  f.store.remove=async url=>{f.objects.delete(url);};
  assert.deepEqual(await f.service.cleanup(),{removed:1,failed:0});
  assert.equal(f.objects.has(second),false); assert.equal(f.objects.has(first),true);
});
