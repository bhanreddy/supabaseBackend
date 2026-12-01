import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { avatarConfiguration, avatarProvider, createAvatarObjectStore, supabaseAvatarPath } from '../services/avatarObjectStore.js';
import worker from '../cloudflare/avatar-worker.js';

const person = '11111111-1111-4111-8111-111111111111';
const version = '22222222-2222-4222-8222-222222222222';
const env = { NEXMAXX_ENVIRONMENT: 'production', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'sims', R2_PREFIX: 'production/nexmaxx', R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture', R2_AVATAR_PUBLIC_BASE_URL: 'https://avatars.example.com' };
const config = avatarConfiguration(env);

test('avatar configuration fails closed for wrong environments and API delivery endpoints', () => {
  assert.equal(avatarProvider({}), 'supabase');
  assert.throws(() => avatarProvider({ AVATAR_STORAGE_PROVIDER: 'typo' }));
  assert.throws(() => avatarConfiguration({ ...env, R2_PREFIX: 'staging/nexmaxx' }));
  assert.throws(() => avatarConfiguration({ ...env, R2_AVATAR_PUBLIC_BASE_URL: 'https://abc.r2.cloudflarestorage.com' }));
  assert.throws(() => avatarConfiguration({ ...env, R2_AVATAR_PUBLIC_BASE_URL: '' }));
});

test('migration accepts only exact tenant/person avatars from the trusted Supabase project', () => {
  const trusted = 'https://school.supabase.co';
  assert.equal(supabaseAvatarPath(`${trusted}/storage/v1/object/public/avatars/12/${person}.jpg?v=1`, 12, person, trusted), `12/${person}.jpg`);
  assert.equal(supabaseAvatarPath(`avatars/12/${person}.jpg`, 12, person, trusted), `12/${person}.jpg`);
  for (const url of [`https://evil.example/storage/v1/object/public/avatars/12/${person}.jpg`, `${trusted}/storage/v1/object/public/avatars/13/${person}.jpg`, `${trusted}/storage/v1/object/public/avatars/school-assets/12/principal-signature.jpg`]) {
    assert.equal(supabaseAvatarPath(url, 12, person, trusted), null);
  }
});

test('R2 puts use isolated versioned keys and validate size before any storage call', async () => {
  const calls = [];
  const store = createAvatarObjectStore(config, { async send(command) { calls.push(command); return {}; } });
  const bytes = Buffer.from('jpeg fixture');
  const result = await store.put(12, person, bytes, { version });
  assert.equal(result.url, `https://avatars.example.com/12/${person}/${version}.jpg`);
  assert.equal(calls[0].input.Key, `production/nexmaxx/avatars/12/${person}/${version}.jpg`);
  assert.equal(calls[0].input.IfNoneMatch, '*');
  assert.equal(calls[0].input.ContentType, 'image/jpeg');
  assert.equal(calls[0].input.Metadata.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  await assert.rejects(() => store.put(12, person, Buffer.alloc(102401), { version }));
  assert.equal(calls.length, 1);
});

test('avatar deletion cannot delete another tenant, signatures or curriculum assets', async () => {
  const calls = [];
  const store = createAvatarObjectStore(config, { async send(command) { calls.push(command); return {}; } });
  await store.remove(store.url(12, person, version), 12, person);
  for (const url of [store.url(13, person, version), 'https://avatars.example.com/production/nexmaxx/published/file.jpg', 'https://avatars.example.com/school-assets/12/principal-signature.jpg', `${store.url(12,person,version)}?x=1`]) await assert.rejects(() => store.remove(url, 12, person));
  assert.equal(calls.length, 1);
});

test('immutable migration retries verify actual existing bytes and detect conflicts', async () => {
  let existing = Buffer.from('same');
  const client = { async send(command) {
    if(command.constructor.name === 'PutObjectCommand') throw Object.assign(new Error('exists'), { $metadata: { httpStatusCode: 412 } });
    return { Body: Readable.from([existing]), ContentLength: existing.length };
  } };
  const store = createAvatarObjectStore(config, client);
  await store.put(12, person, Buffer.from('same'), { version });
  existing = Buffer.from('evil');
  await assert.rejects(() => store.put(12, person, Buffer.from('same'), { version }), { code: 'AVATAR_OBJECT_CONFLICT' });
});

test('R2 reads enforce streaming byte limits even without a Content-Length', async () => {
  const store = createAvatarObjectStore(config, { async send() { return { Body: Readable.from([Buffer.alloc(6), Buffer.alloc(6)]) }; } });
  await assert.rejects(() => store.read(store.url(12, person, version), 12, person, 10), { code: 'AVATAR_TOO_LARGE' });
});

test('delivery Worker exposes only avatar keys and supports web, HEAD, and conditional reads', async () => {
  const calls = [];
  const bindings = { AVATAR_PREFIX: 'production/nexmaxx/avatars', AVATARS: { async get(key) { calls.push(key); return { size: 3, httpEtag: '"abc"', body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1,2,3])); c.close(); } }) }; } } };
  const url = `https://avatars.example.com/12/${person}/${version}.jpg`;
  const response = await worker.fetch(new Request(url), bindings);
  assert.equal(response.status, 200); assert.equal((await response.arrayBuffer()).byteLength, 3);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(calls[0], `production/nexmaxx/avatars/12/${person}/${version}.jpg`);
  assert.equal((await worker.fetch(new Request(url, { method: 'HEAD' }), bindings)).body, null);
  assert.equal((await worker.fetch(new Request(url, { headers: { 'If-None-Match': '"abc"' } }), bindings)).status, 304);
  assert.equal((await worker.fetch(new Request(url, { method: 'OPTIONS' }), bindings)).status, 204);
  const count = calls.length;
  for (const suffix of ['/','/production/nexmaxx/published/file.jpg','/school-assets/12/principal-signature.jpg','/12/../../secret','/12/'+person+'/%2e%2e.jpg']) assert.equal((await worker.fetch(new Request('https://avatars.example.com'+suffix), bindings)).status,404);
  assert.equal((await worker.fetch(new Request(url, { method: 'PUT' }), bindings)).status,405);
  assert.equal(calls.length, count);
});

test('delivery does not cache missing objects or infrastructure failures', async () => {
  const url = `https://avatars.example.com/12/${person}/${version}.jpg`;
  for (const env of [{}, { AVATAR_PREFIX: 'production/nexmaxx/avatars', AVATARS: { async get() { return null; } } }, { AVATAR_PREFIX: 'production/nexmaxx/avatars', AVATARS: { async get() { throw new Error('unreachable'); } } }]) {
    const response = await worker.fetch(new Request(url),env);
    assert.ok([404,503].includes(response.status));
    assert.equal(response.headers.get('Cache-Control'),'no-store');
  }
});
