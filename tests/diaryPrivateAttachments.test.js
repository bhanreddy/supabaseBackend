import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const origin = 'https://fixture.supabase.example';
const actor = '00000000-0000-4000-8000-000000000321';
const path = '42/photos/00000000-0000-4000-8000-000000000123.jpg';
const legacy = origin + '/storage/v1/object/public/diary-attachments/' + path;
const signed = origin + '/storage/v1/object/sign/diary-attachments/' + path + '?token=synthetic';
const req = { schoolId: '42', user: { internal_id: actor } };
const issued = [];
let bucketPublic = true;
let registered = true;
const sql = (parts, ...values) => {
  const query = parts.join('');
  if (query.includes('SELECT storage_path FROM public.diary_attachment_uploads')) {
    assert.deepEqual(values, ['42', actor, [path]]);
    return Promise.resolve(registered ? [{ storage_path: path }] : []);
  }
  return Promise.resolve([]);
};
const bucket = {
  async createSignedUrls(paths, ttl) {
    issued.push({ paths, ttl });
    return { data: paths.map(path => ({ path, signedUrl: signed })) };
  },
};
mock.module('../db.js', {
  defaultExport: sql,
  namedExports: {
    supabaseAdmin: {
      storage: {
        async getBucket() {
          return { data: { public: bucketPublic } };
        },
        from: name => {
          assert.equal(name, 'diary-attachments');
          return bucket;
        },
      },
    },
  },
});
mock.module('../config/env.js', { defaultExport: { supabase: { url: origin } } });
const { ownedDiaryAttachments, sendDiarySuccess } = await import('../utils/diaryAttachmentStorage.js');

function response() {
  return {
    headers: {},
    set(name, value) { this.headers[name] = value; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

test('legacy links are refreshed inside the existing envelope only on private delivery', async t => {
  delete process.env.DIARY_PRIVATE_ATTACHMENTS;
  t.after(() => delete process.env.DIARY_PRIVATE_ATTACHMENTS);
  const payload = { recent: [{ id: 'fake-diary', attachments: [legacy], image_url: legacy, source_image_url: legacy }] };
  assert.deepEqual((await sendDiarySuccess(req, response(), payload)).body.data, payload);
  assert.deepEqual(issued, []);

  process.env.DIARY_PRIVATE_ATTACHMENTS = 'true';
  await assert.rejects(sendDiarySuccess(req, response(), payload), /private Supabase bucket/);
  assert.deepEqual(issued, []);
  bucketPublic = false;

  const result = await sendDiarySuccess(req, response(), payload, 201);
  assert.deepEqual(result.body, {
    success: true, school_id: '42',
    data: { recent: [{ id: 'fake-diary', attachments: [signed], image_url: signed, source_image_url: signed }] },
  });
  assert.equal(result.statusCode, 201);
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(issued, [{ paths: [path], ttl: 900 }]);

  // Queued writes retain the same field values and resolve the stored object independently of token expiry.
  assert.deepEqual(await ownedDiaryAttachments(req, [signed]), [legacy]);
  registered = false;
  assert.equal(await ownedDiaryAttachments(req, [signed]), null);
});
