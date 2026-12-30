import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import postgres from 'postgres';
import XLSX from 'xlsx';
import QRCode from 'qrcode';
import {
  createFixture,
  createSql,
  authorId,
  secondAuthorId,
  legacySchoolUserId,
} from './support/authoringFixture.js';
import { verifyAuthoringCatalog } from '../scripts/nexmaxx/migrationPipeline.js';
const key = () => crypto.randomUUID();
const user = {
  internal_id: legacySchoolUserId,
  person_id: key(),
  schoolId: 1,
  learnerId: key(),
  classId: key(),
  roles: ['student'],
  authHash: 'a'.repeat(64),
};
const real = process.env.SMARTQR_TEST_SOCKET;
if (real && !/^\/tmp\/sims2qa[A-Za-z0-9-]*$/.test(real)) throw Error('Disposable local socket required');
async function setup(t, database = 'smartqr_test', legacy = false) {
  if (real && database !== 'smartqr_test')
    execFileSync('createdb', [database], {
      env: {
        PATH: process.env.PATH,
        PGHOST: real,
        PGPORT: '55793',
        PGUSER: 'sims_test',
      },
    });
  const sql0 =
    real &&
    postgres({
      path: real + '/.s.PGSQL.55793',
      database,
      user: 'sims_test',
      ssl: false,
      onnotice: () => {},
      prepare: false,
    });
  const db = await createFixture(real ? { exec: (q) => sql0.unsafe(q) } : undefined);
  t.after(() => (real ? sql0.end() : db.close()));
  const sql = sql0 || createSql(db);
  await db.exec(fs.readFileSync(new URL('./support/supabasePlatform.sql', import.meta.url), 'utf8'));
  await db.exec(`CREATE TABLE curriculum_resources(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),title varchar(250),description text,resource_type text,storage_provider text,language_code text);
    CREATE TABLE curriculum_lesson_resources(lesson_id uuid,resource_id uuid REFERENCES curriculum_resources(id),PRIMARY KEY(lesson_id,resource_id));
    CREATE TABLE students(status_id int default 1,id uuid PRIMARY KEY,person_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE parents(id uuid PRIMARY KEY,person_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE student_parents(student_id uuid,parent_id uuid,school_id int,deleted_at timestamptz,valid_from date,valid_to date);
    CREATE TABLE classes(id uuid PRIMARY KEY,code text,school_id int,deleted_at timestamptz);
    CREATE TABLE class_sections(id uuid PRIMARY KEY,class_id uuid,school_id int,deleted_at timestamptz);
    CREATE TABLE student_enrollments(student_id uuid,class_section_id uuid,academic_year_id uuid,school_id int,deleted_at timestamptz,status text,start_date date,end_date date);
`);
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261001_nexmaxx_secure_media_qr.sql', import.meta.url), 'utf8'),
  );

  await db.exec(`
          CREATE TABLE persons(id uuid PRIMARY KEY,display_name text);
          CREATE TABLE staff(id uuid PRIMARY KEY,school_id int,person_id uuid);
          ALTER TABLE classes ADD name text;
          CREATE TABLE lms_courses(id uuid PRIMARY KEY, title text,class_id uuid,school_id integer,instructor_id uuid,is_published boolean,deleted_at timestamptz);
          CREATE TABLE lms_materials(id uuid PRIMARY KEY,title text,course_id uuid,school_id integer,material_type text,is_published boolean,deleted_at timestamptz,content_url text,view_count integer DEFAULT 0);
          INSERT INTO classes VALUES ('${user.classId}','GRADE_5',1,NULL,'Grade 4');
          INSERT INTO students (id,person_id,school_id,deleted_at) VALUES ('${user.learnerId}','${user.person_id}',1,NULL);
          INSERT INTO class_sections VALUES (gen_random_uuid(),'${user.classId}',1,NULL);
          INSERT INTO student_enrollments SELECT '${user.learnerId}',id,gen_random_uuid(),1,NULL,'active',CURRENT_DATE,NULL FROM class_sections;
        `);
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261221_nexmaxx_smartqr.sql', import.meta.url), 'utf8'),
  );

  if (legacy) {
    const id = key(),
      identity = sourceIdentity({ provider: 'youtube', videoId: 'AbCdEfGhI_1' });
    await sql`INSERT INTO lms_materials(id,school_id,content_url) VALUES(${id},1,'https://youtu.be/AbCdEfGhI_1'),(${key()},2,'https://www.youtube.com/watch?v=AbCdEfGhI_1')`;
    await sql`INSERT INTO smartqr_placements(code,placement_key,edition,book,school_id,class_code,subject,chapter,page,topic,language,origin,svg,checksum,editor_id,draft)
 VALUES('NX-T-ABCDEFGH23','old-1','v1','School book',1,'GRADE_5','sci','Plants','1','Leaves','en','https://old.invalid','original',${printHash('original')},${authorId},${sql.json({ kind: 'lms', identity, id })})`;
  }
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261222_smartqr_scanner_only.sql', import.meta.url), 'utf8'),
  );
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261223_smartqr_video_links.sql', import.meta.url), 'utf8'),
  );
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261224_smartqr_excel.sql', import.meta.url), 'utf8'),
  );
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261225_nexy_read_aloud.sql', import.meta.url), 'utf8'),
  );
  await db.exec(
    fs.readFileSync(new URL('../migrations/20261226_smartqr_lessons.sql', import.meta.url), 'utf8'),
  );
  await db.exec(fs.readFileSync('migrations/20261227_smartqr_subjects.sql', 'utf8'));
  await db.exec(fs.readFileSync('migrations/20261228_smartqr_expand.sql', 'utf8'));
  assert.equal((await verifyAuthoringCatalog(sql)).catalogVerified, true);
  return { db, sql };
}
import { createSmartQrService } from '../services/media/smartQrService.js';
import { persistProgress, createMediaService } from '../services/media/mediaService.js';
import { printHash, checkManifest, validPayload } from '../services/media/smartQrPrint.js';
import { checkPlay } from '../services/media/smartQrIntegrity.js';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import proof from '../docs/smartqr/contract/proof.json' with { type: 'json' };
import { decodeArtifact } from '../services/media/qrArtifact.js';
const env = { SMARTQR_ENV: 'proof', SMARTQR_ISSUANCE: 'enabled', SMARTQR_PLAYBACK: 'enabled' };
const demo = proof.assignments[0];
const item = (i, book_id = demo.book_id) => ({
  placement_id: 'anchor-' + i,
  book_id,
  chapter_id: demo.chapter_id,
  title: 'Test ' + i,
  page: null,
});
const create = { grade: '5', subject: 'sci', edition: 'v1', capacity: 50 };
const actor = (actorId = authorId) => ({ actorId, key: key() });
const registration = { book_id: demo.book_id, chapter_id: demo.chapter_id };
const local = async (sql, deps = {}) => {
  const service = createSmartQrService(sql, { env, persistProgress, ...deps });
  const { id } = await service.run('create', null, create, actor());
  const run = (op, b, a = actor()) => service.run(op, id, b, a);
  const read = () => service.list(actor(), id);
  const change = async (op, b) => run(op, { ...b, revision: (await read()).pool.revision });
  await change('register', registration);
  return { id, run, read, change, service };
};
async function simultaneous(jobs) {
  if (real) return Promise.all(jobs.map((fn) => fn()));
  const result = [];
  for (const fn of jobs) result.push(await fn());
  return result;
}
test('opaque 39-byte payloads, strict environments, independent H proof decode', async () => {
  const t = demo.payload,
    p = t.replace('1T', '1P');
  assert.equal(Buffer.byteLength(t), 39);
  assert.ok(validPayload(p, 'production'));
  for (const value of [
    t,
    t.replace('1T', '1S'),
    p + '\n',
    p + ' ',
    p + '\0',
    ' ' + p,
    p.toLowerCase(),
    p.replace('S', 'Ｓ'),
    p.replace('1', '2'),
    p.slice(0, -1),
    'https://example.test/q/' + p,
  ])
    assert.equal(validPayload(value, 'production'), false);
  assert.equal(await decodeArtifact(fs.readFileSync('docs/smartqr/contract/proof.svg', 'utf8'), 520), t);
  checkManifest(proof);
  assert.throws(() => checkManifest({ ...proof, environment: 'production' }));
  assert.throws(() => checkManifest({ ...proof, url: 'https://example.com' }));
});
test('every starter validates and invalid geometry and ambiguous answers are rejected', async () => {
  const { subjectStarters } = await import('../services/media/subjectActivities.js');
  const { lessonSchema } = await import('../services/media/lessonSchema.js');
  const validate = (elements) =>
    lessonSchema.safeParse({
      schema: 1,
      title: 'Practice',
      instruction: '',
      layout: 'cards',
      first: null,
      accent: 'ink',
      background: 'sky',
      typography: 'large',
      print: { style: 'illustrated', caption: 'Practice', cue: 'Scan Book' },
      elements,
    }).success;
  const subjects = ['eng', 'math', 'evs', 'sci', 'soc', 'tel', 'hin', 'art', 'comp', 'pe'];
  for (const subject of subjects) {
    const elements = subjectStarters(subject);
    assert.equal(elements.length, subject === 'math' ? 5 : 3);
    assert.ok(validate(elements), subject);
  }
  const [, , , fraction, volume] = subjectStarters('math');
  const [match, sequence] = subjectStarters('evs');
  for (const bad of [
    { ...fraction, a: 5, b: 4 },
    { ...fraction, a: 1, b: 1 },
    { ...volume, a: 8, b: 8, c: 2 },
    { ...match, answers: ['a', 'b'] },
    { ...match, answers: ['A', 'a', 'C'] },
    { ...sequence, steps: ['Start', 'End', 'Start'] },
  ])
    assert.equal(validate([bad]), false);
});

test('primary edition reserves 8,000 unique slots once and exports one exact workbook per pool', async (t) => {
  const { sql } = await setup(t, 'primary_' + Date.now());
  const service = createSmartQrService(sql, { env: { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) } });
  const request = { edition: 'V1' };
  const run = (body = request, a = actor()) => service.run('provision', null, body, a);
  const plan = await run();
  assert.deepEqual(
    plan.catalog.grades.map((g) => g.code),
    ['NURSERY', 'LKG', 'UKG', '1', '2', '3', '4', '5'],
  );
  assert.equal(plan.catalog.subjects.length, 10);
  assert.equal(plan.pools, 80);
  assert.equal(plan.added, 8000);
  assert.equal(plan.created, 80);
  assert.equal((await service.list(actor())).pools.length, 0);
  await assert.rejects(run({ ...request, target: 200 }));
  await assert.rejects(run({ ...request, snapshot: '0'.repeat(64) }), { code: 'STALE_REVISION' });
  await assert.rejects(service.run('workbooks', null, { ...request, snapshot: plan.snapshot }, actor()), {
    code: 'ISSUANCE_BLOCKED',
  });
  const body = { ...request, snapshot: plan.snapshot };
  const same = actor();
  // Force a failure at the last write, after every slot chunk was inserted.
  await sql`ALTER TABLE smartqr_audit ADD CONSTRAINT fail_provision CHECK(action <> 'provision')`;
  await assert.rejects(run(body, same), { code: '23514' });
  await sql`ALTER TABLE smartqr_audit DROP CONSTRAINT fail_provision`;
  assert.equal((await service.list(actor())).pools.length, 0);
  assert.equal((await sql`SELECT 1 FROM smartqr_slots LIMIT 1`).length, 0);
  const [first, second] = await simultaneous([() => run(body, same), () => run(body, same)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, plan);
  await assert.rejects(run(body), { code: 'STALE_REVISION' });
  await assert.rejects(run({ ...body, edition: 'v2' }, same), { code: 'IDEMPOTENCY_KEY_REUSED' });
  const index = await service.list(actor());
  assert.equal(index.pools.length, 80);
  assert.deepEqual(index.catalog, plan.catalog);
  assert.equal(index.pools.filter((p) => p.subject === 'math').length, 8);
  assert.ok(index.pools.every((p) => p.capacity === 100 && !p.used && !p.excel_through && p.revision === 1));
  const slots = await sql`SELECT payload,ordinal,pool_id FROM smartqr_slots`;
  assert.equal(slots.length, 8000);
  const byPayload = new Map(slots.map((s) => [s.payload, s]));
  assert.equal(byPayload.size, 8000);
  const complete = await run();
  assert.equal(complete.added, 0);
  assert.equal(complete.unchanged, 80);
  const ready = { ...request, snapshot: complete.snapshot };
  await run(ready);
  const sender = actor();
  const batch = await service.run('workbooks', null, ready, sender);
  assert.equal(batch.files, 80);
  assert.deepEqual(await service.run('workbooks', null, ready, sender), batch);
  await assert.rejects(service.run('workbooks', null, ready, actor()), { code: 'STALE_REVISION' });
  const files = XLSX.CFB.read(Buffer.from(batch.archive, 'base64'), { type: 'buffer' }).FileIndex.filter(
    (f) => f.name.endsWith('.xlsx'),
  );
  assert.equal(files.length, 80);
  let nurseryMaths;
  const owners = new Map(index.pools.map((p) => [p.id, p]));
  for (const file of files) {
    const book = XLSX.read(file.content, { type: 'buffer' });
    const sheet = book.Sheets['QR values'];
    assert.equal(sheet.F1.v, 'Video URL');
    const rows = XLSX.utils.sheet_to_json(sheet);
    assert.equal(rows.length, 100);
    if (rows[0].Class === 'NURSERY' && rows[0].Subject === 'Maths')
      nurseryMaths = Buffer.from(file.content).toString('base64');
    for (const [i, row] of rows.entries()) {
      const payload = row['QR value'];
      assert.ok(validPayload(payload, 'proof'));
      const slot = byPayload.get(payload);
      assert.equal(slot.ordinal, i + 1);
      assert.equal(row.Subject, owners.get(slot.pool_id).subjectLabel);
      assert.equal(row.Class, owners.get(slot.pool_id).grade);
      assert.equal(row.Edition, 'v1');
      byPayload.delete(payload);
    }
  }
  assert.equal(byPayload.size, 0);
  if (real && process.env.SMARTQR_TEST_WORKBOOKS)
    fs.writeFileSync(process.env.SMARTQR_TEST_WORKBOOKS, Buffer.from(batch.archive, 'base64'), {
      flag: 'wx',
      mode: 0o600,
    });
  assert.equal((await run()).newExcelHolds, 0);
  assert.ok((await service.list(actor())).pools.every((p) => p.revision === 2 && p.excel_through === 100));
  const log = await sql`SELECT action,count(*)::int AS n FROM smartqr_audit GROUP BY action ORDER BY action`;
  assert.deepEqual(
    log.map((r) => [r.action, r.n]),
    [
      ['provision', 80],
      ['workbooks', 80],
    ],
  );
  const primary = index.pools.find((p) => p.grade === '5' && p.subject === 'math');
  const book = { book_id: 'MATH-5', chapter_id: 'SHAPES' };
  const bind = (first, last, revision) =>
    service.run('lessonBind', primary.id, { ...book, first, last, revision }, actor());
  await service.run('register', primary.id, { ...book, revision: 2 }, actor());
  assert.equal((await bind(100, 100, 3)).count, 1);
  await assert.rejects(bind(1, 100, 4), { code: 'SLOT_ASSIGNED' });
  const details = () => service.list(actor(), primary.id);
  assert.equal((await details()).assignments.length, 1);
  assert.equal((await bind(1, 99, 4)).count, 99);
  const { assignments: bound } = await details();
  assert.equal(bound.length, 100);
  const originals = new Map(slots.filter((r) => r.pool_id === primary.id).map((r) => [r.ordinal, r.payload]));
  assert.ok(bound.every((r) => r.destination === 'LEARNING_ACTIVITY' && originals.get(r.slot) === r.payload));
  const nursery = index.pools.find((p) => p.grade === 'NURSERY' && p.subject === 'math');
  const nurseryOp = (op, b) => service.run(op, nursery.id, b, actor());
  await nurseryOp('register', { revision: 2, book_id: 'MATH-NURSERY', chapter_id: 'COUNT' });
  const workbook = fillExcel(nurseryMaths, (sheet) => {
    const content = Array.from({ length: 100 }, (_, i) => [
      'Count ' + (i + 1),
      i + 1,
      'Designer',
      i % 2 ? 'https://youtu.be/M7lc1UVf-VE' : 'https://cdn.example.test/' + i + '/learn.mp4',
    ]);
    XLSX.utils.sheet_add_aoa(sheet, content, { origin: 'C2' });
  });
  const upload = { revision: 3, workbook };
  const preview = await nurseryOp('importExcel', upload);
  assert.equal(preview.drafts, 100);
  const saved = await nurseryOp('importExcel', { ...upload, snapshot: preview.snapshot });
  assert.equal(saved.drafts, 100);
  assert.equal(saved.created, 100);
  const { assignments } = await service.list(actor(), nursery.id);
  assert.ok(
    assignments.every(
      (r, i) =>
        r.slot === i + 1 &&
        r.media_state === 'pending' &&
        r.draft.provider === (i % 2 ? 'youtube' : 'direct_url'),
    ),
  );
  await nurseryOp('capacity', { revision: saved.revision, capacity: 100, frozen: true });
  await assert.rejects(service.run('workbooks', null, ready, sender), { code: 'ISSUANCE_BLOCKED' });
  await sql`UPDATE internal_users SET role='EDITOR' WHERE id=${authorId}`;
  await assert.rejects(run(body, same), { code: 'NO_ACCESS' });
  await assert.rejects(service.run('workbooks', null, ready, sender), { code: 'NO_ACCESS' });
});

test('primary catalog merges curriculum aliases and safely tops up old editions, including nursery', async (t) => {
  const { sql } = await setup(t, 'primary_growth_' + Date.now());
  const { id, service, read, change } = await local(sql);
  const run = (snapshot) => service.run('provision', null, { edition: 'v1', snapshot }, actor());
  await change('capacity', { capacity: 60, frozen: true });
  await assert.rejects(run(), { code: 'ISSUANCE_BLOCKED' });
  await change('capacity', { capacity: 60, frozen: false });
  await change('workbook', { first: 1 });
  const before = await sql`SELECT ordinal,payload FROM smartqr_slots WHERE pool_id=${id} ORDER BY ordinal`;
  const old = await run();
  const math = await service.run(
    'create',
    null,
    { ...create, grade: 'Nursery', subject: 'Mathematics', capacity: 125 },
    actor(),
  );
  assert.equal(math.subject, 'math');
  await assert.rejects(
    service.run('create', null, { ...create, grade: 'NURSERY', subject: 'maths' }, actor()),
    { code: 'POOL_EXISTS' },
  );
  await assert.rejects(
    service.run('create', null, { ...create, grade: 'Class 5', subject: 'Science' }, actor()),
    { code: 'POOL_EXISTS' },
  );
  await assert.rejects(service.run('create', null, { ...create, subject: 'mathss' }, actor()), {
    code: 'UNKNOWN_SUBJECT',
  });
  await assert.rejects(run(old.snapshot), { code: 'STALE_REVISION' });
  const preCatalog = await run();
  const product = key(),
    version = key(),
    retired = key(),
    offering = key();
  await sql`INSERT INTO curriculum_products(id,code,status) VALUES(${product},'PRIMARY','ACTIVE')`;
  await sql`INSERT INTO curriculum_versions(id,curriculum_product_id,status) VALUES(${version},${product},'DRAFT'),(${retired},${product},'WITHDRAWN')`;
  await sql`INSERT INTO curriculum_offerings(id,curriculum_version_id,standard_grade_level,canonical_subject_code,canonical_subject_name)
    VALUES(${offering},${version},'NURSERY','MATHS','Maths'),(${key()},${version},'GRADE_5','GK','General Knowledge'),
    (${key()},${version},'GRADE_1','gk','General Knowledge'),(${key()},${version},'GRADE_6','SENIOR','Senior'),
    (${key()},${retired},'GRADE_4','OLD','Retired')`;
  await assert.rejects(run(preCatalog.snapshot), { code: 'STALE_REVISION' });
  const preview = await run();
  assert.equal(preview.pools, 88);
  assert.equal(preview.added, 8640);
  assert.equal(preview.total, 8825);
  assert.deepEqual(preview.extensions, [{ label: 'Class 5 / Science', previous: 60, added: 40 }]);
  const attempts = await simultaneous(
    [1, 2].map(
      () => () =>
        run(preview.snapshot).then(
          (r) => r.added,
          (e) => e.code,
        ),
    ),
  );
  assert.deepEqual(attempts.sort(), [8640, 'STALE_REVISION']);
  const inventory = await service.list(actor());
  assert.equal(inventory.pools.filter((p) => p.subject === 'gk').length, 8);
  assert.equal(inventory.pools.find((p) => p.id === math.id).capacity, 125);
  const after = (await read()).pool;
  assert.equal(after.capacity, 100);
  assert.equal(after.excel_through, 60);
  const kept =
    await sql`SELECT ordinal,payload FROM smartqr_slots WHERE pool_id=${id} AND ordinal<=60 ORDER BY ordinal`;
  assert.deepEqual([...kept], [...before]);
  const wrongEnv = createSmartQrService(sql, { env: { ...env, SMARTQR_ENV: 'staging' } });
  await assert.rejects(wrongEnv.run('provision', null, { edition: 'v1' }, actor()), {
    code: 'POOL_CONFLICT',
  });
  const book_id = key(),
    chapter_id = key(),
    unit = key(),
    classId = key();
  await sql.begin(async (tx) => {
    await tx`INSERT INTO curriculum_master_units(id,offering_id) VALUES(${unit},${offering})`;
    await tx`INSERT INTO curriculum_master_chapters(id,unit_id) VALUES(${chapter_id},${unit})`;
    await tx`INSERT INTO curriculum_books(id,curriculum_version_id,offering_id,title,language,book_type,edition,revision,checksum,document,created_by_internal_user_id)
      VALUES(${book_id},${version},${offering},'Counting','en','TEXTBOOK','V1',1,repeat('0',64),'{}',${authorId})`;
    await tx`INSERT INTO curriculum_book_revisions(book_id,revision,document,checksum,actor_internal_user_id)
      VALUES(${book_id},1,'{}',repeat('0',64),${authorId})`;
    await tx`INSERT INTO curriculum_book_chapters(book_id,master_chapter_id,sequence) VALUES(${book_id},${chapter_id},1)`;
  });
  await assert.rejects(change('register', { book_id, chapter_id }), { code: 'NO_ACCESS' });
  await service.run('register', math.id, { book_id, chapter_id, revision: 1 }, actor());
  await sql`INSERT INTO classes(id,code,school_id) VALUES(${classId},'nursery',1)`;
  const entitlement = { book_id, enabled: true, revision: 2, school_id: 1, class_id: classId };
  await assert.rejects(
    service.run('entitlement', math.id, { ...entitlement, class_id: user.classId }, actor()),
    { code: 'NO_ACCESS' },
  );
  await service.run('entitlement', math.id, entitlement, actor());
});

test('five contributors, retries, stale revisions, atomic exhaustion, shared demand, restore and grants', async (t) => {
  const { sql } = await setup(t);
  const { id, run, service, read, change } = await local(sql);
  for (const config of [
    { ...env, SMARTQR_ISSUANCE: 'disabled' },
    { ...env, SMARTQR_ENV: 'production' },
  ]) {
    const blocked = createSmartQrService(sql, { env: config });
    await assert.rejects(blocked.run('create', null, { ...create, edition: 'blocked' }, actor()), {
      code: 'ISSUANCE_BLOCKED',
    });
  }
  const people = Array.from({ length: 5 }, () => actor(key()));
  for (const a of people) {
    await sql`INSERT INTO internal_users(id,status,role) VALUES(${a.actorId},'ACTIVE','EDITOR')`;
    await change('grant', { book_id: demo.book_id, actor_id: a.actorId, enabled: true });
  }
  const requests = people.map((_, i) => ({
    placements: Array.from({ length: 10 }, (_, j) => item(10 * i + j)),
  }));
  const first = await simultaneous(people.map((a, i) => () => run('claim', requests[i], a)));
  const all = first.flatMap((r) => r.assignments);
  assert.equal(new Set(all.map((a) => a.payload)).size, 50);
  assert.equal(new Set(all.map((a) => a.slot)).size, 50);
  assert.deepEqual(await run('claim', requests[0], people[0]), first[0]);
  await assert.rejects(run('claim', requests[1], people[0]), { code: 'IDEMPOTENCY_KEY_REUSED' });
  await assert.rejects(
    run('claim', { placements: [item(0), item(51)] }),
    (e) =>
      e.code === 'CAPACITY' &&
      e.counts.requested === 1 &&
      e.counts.available === 0 &&
      e.counts.additional === 1,
  );
  await assert.rejects(run('claim', { placements: [item(0), item(0)] }), { code: 'DUPLICATE_ANCHOR' });
  await assert.rejects(run('claim', { placements: [{ ...item(0), concept_id: 'different' }] }), {
    code: 'ANCHOR_CONFLICT',
  });
  await assert.rejects(run('claim', { placements: [item(0, 'other')] }), { code: 'NO_ACCESS' });
  assert.equal((await read()).assignments.length, 50);
  await change('capacity', { capacity: 70, frozen: false });
  await assert.rejects(change('capacity', { capacity: 50, frozen: false }), { code: 'CANNOT_SHRINK' });
  const shared = await simultaneous(
    people.map((a) => () => run('claim', { placements: [item(51)] }, actor(a.actorId))),
  );
  assert.equal(new Set(shared.map((r) => r.assignments[0].id)).size, 1);
  assert.equal(shared[0].assignments[0].slot, 51);
  const meta = { id: all[0].id, revision: 1, title: '=TEST()', page: 33 };
  const csv =
    'placement_id,book_id,chapter_id,concept_id,title,page\nextra,' +
    demo.book_id +
    ',' +
    demo.chapter_id +
    ',concept,"A, B",12';
  const dry = await run('csv', { csv });
  await run('metadata', meta);
  await assert.rejects(run('metadata', meta), { code: 'STALE_REVISION' });
  await assert.rejects(run('csv', { csv, snapshot: dry.snapshot }), { code: 'STALE_REVISION' });
  await run('csv', { csv, snapshot: (await run('csv', { csv })).snapshot });
  const next = await run('claim', requests[0]);
  assert.equal(next.assignments[0].page, 33);
  assert.equal(next.assignments[0].payload, all[0].payload);
  const result = await read();
  assert.match(result.csv, /"'=TEST\(\)"/);
  assert.equal(result.pool.capacity, 70);
  for (const a of all) assert.equal(result.assignments.find((x) => x.id === a.id).payload, a.payload);
  await assert.rejects(service.list(people[0], id), { code: 'NO_ACCESS' });
  await assert.rejects(
    run('capacity', { capacity: 100, frozen: false, revision: result.pool.revision }, people[0]),
    { code: 'NO_ACCESS' },
  );
  await change('grant', { book_id: demo.book_id, actor_id: people[0].actorId, enabled: false });
  await assert.rejects(run('claim', requests[0], people[0]), { code: 'NO_ACCESS' });
  await change('capacity', { capacity: 70, frozen: true });
  await assert.rejects(run('claim', { placements: [item(80)] }), { code: 'ISSUANCE_BLOCKED' });
  assert.equal((await run('claim', requests[1])).assignments[0].id, first[1].assignments[0].id);
  await assert.rejects(sql`DELETE FROM smartqr_slots WHERE pool_id=${id}`);
  await assert.rejects(sql`DELETE FROM smartqr_placements WHERE id=${all[0].id}`);
  await assert.rejects(sql`DELETE FROM smartqr_audit WHERE pool_id=${id}`);
  if (real && process.env.SMARTQR_TEST_EXPORT) {
    const { archive, ...hashes } = await change('export', { book_id: demo.book_id });
    const result = await run('reconcile', hashes);
    assert.equal(result.matches, true);
    assert.equal(result.approved, false);
    fs.writeFileSync(process.env.SMARTQR_TEST_EXPORT, Buffer.from(archive, 'base64'), {
      flag: 'wx',
      mode: 0o600,
    });
    console.log('Proof only', hashes, result);
  }
  if (real) {
    const opt = {
      env: {
        PATH: process.env.PATH,
        PGHOST: real,
        PGPORT: '55793',
        PGUSER: 'sims_test',
      },
    };
    const dump = join(real, key() + '.dump');
    t.after(() => fs.rmSync(dump, { force: true }));
    execFileSync('pg_dump', ['-Fc', '-f', dump, 'smartqr_test'], opt);
    const restored = 'restore_' + Date.now();
    execFileSync('createdb', [restored], opt);
    execFileSync('pg_restore', ['--exit-on-error', '-d', restored, dump], opt);
    const snapshot = (db) =>
      execFileSync(
        'psql',
        [
          '-XAt',
          '-d',
          db,
          '-c',
          'SELECT ordinal,payload,id,anchor,page FROM smartqr_slots s LEFT JOIN smartqr_placements p ON p.code=s.payload ORDER BY ordinal',
        ],
        opt,
      ).toString();
    assert.equal(snapshot(restored), snapshot('smartqr_test'));
    assert.equal(snapshot(restored).trim().split('\n').length, 70);
    const releaseSnapshot = (db) =>
      execFileSync(
        'psql',
        [
          '-XAt',
          '-d',
          db,
          '-c',
          "SELECT id,manifest_hash,pdf_hash,encode(sha256(convert_to(manifest,'UTF8')),'hex') FROM smartqr_releases ORDER BY id",
        ],
        opt,
      ).toString();
    assert.equal(releaseSnapshot(restored), releaseSnapshot('smartqr_test'));
  }
});
test('Excel handoff before registration, exact plain-text QR round trip, re-download, growth and mapping', async (t) => {
  const { sql } = await setup(t, 'excel_' + Date.now());
  const service = createSmartQrService(sql, { env });
  const { id } = await service.run('create', null, create, actor());
  const run = (op, b, a = actor()) => service.run(op, id, b, a);
  const read = () => service.list(actor(), id);
  const change = async (op, b = {}) => run(op, { ...b, revision: (await read()).pool.revision });
  function unpack(download) {
    const wb = XLSX.read(download.workbook, { type: 'base64' });
    assert.deepEqual(wb.SheetNames, ['QR values', 'Instructions']);
    const sheet = wb.Sheets['QR values'];
    assert.equal(sheet.B2.t, 's');
    assert.ok(sheet['!autofilter']);
    assert.ok(Object.values(sheet).every((c) => !c.f && !c.l));
    return XLSX.utils.sheet_to_json(sheet);
  }
  const request = actor();
  const first = await run('workbook', { revision: 1 }, request);
  assert.deepEqual(await run('workbook', { revision: 1 }, request), first);
  assert.equal(first.revision, 2);
  await assert.rejects(run('workbook', { revision: 1 }), { code: 'STALE_REVISION' });
  await assert.rejects(run('workbook', { revision: 1, first: 8 }, request), {
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  await assert.rejects(sql`UPDATE smartqr_pools SET excel_through=0 WHERE id=${id}`);
  assert.equal((await read()).assignments.length, 0);
  const data = unpack(first);
  assert.equal(data.length, 50);
  assert.equal(new Set(data.map((r) => r['QR value'])).size, 50);
  const registered =
    await sql`SELECT ordinal,payload FROM smartqr_slots WHERE pool_id=${id} ORDER BY ordinal`;
  for (const [i, r] of data.entries()) {
    assert.equal(r.Slot, String(i + 1).padStart(3, '0'));
    assert.equal(r['QR value'], registered[i].payload);
    assert.equal(r.Status, 'Reserved');
    assert.equal(r.Use, 'Proof only');
    assert.equal(r.Subject, 'Science');
    assert.ok(validPayload(r['QR value'], 'proof'));
  }
  for (const i of [0, 49]) {
    const svg = await QRCode.toString(data[i]['QR value'], {
      type: 'svg',
      errorCorrectionLevel: 'H',
      margin: 4,
    });
    assert.equal(await decodeArtifact(svg, 520), registered[i].payload);
  }
  assert.deepEqual(unpack(await change('workbook')), data);
  assert.equal((await read()).pool.revision, 2);
  await change('capacity', { capacity: 60, frozen: false });
  await assert.rejects(change('workbook', { first: 52 }), { code: 'EXCEL_RANGE' });
  const extra = unpack(await change('workbook', { first: 51 }));
  assert.equal(extra.length, 10);
  assert.equal(extra[0].Slot, '051');
  const grown = await change('workbook');
  const all = unpack(grown);
  assert.match(grown.filename, /PROOF-Class5-sci-v1-001-060.*\.xlsx$/);
  assert.deepEqual(all.slice(0, 50), data);
  assert.deepEqual(all.slice(50), extra);
  assert.equal(new Set(all.map((r) => r['QR value'])).size, 60);
  if (real && process.env.SMARTQR_TEST_WORKBOOK)
    fs.writeFileSync(process.env.SMARTQR_TEST_WORKBOOK, Buffer.from(grown.workbook, 'base64'), {
      flag: 'wx',
      mode: 0o600,
    });
  await change('register', registration);
  const editor = actor(key());
  await sql`INSERT INTO internal_users(id,status,role) VALUES(${editor.actorId},'ACTIVE','EDITOR')`;
  await change('grant', { book_id: registration.book_id, actor_id: editor.actorId, enabled: true });
  await assert.rejects(run('workbook', { revision: 1 }, editor), { code: 'NO_ACCESS' });
  await assert.rejects(
    run('claim', { placements: [item(1)] }, editor),
    (e) => e.code === 'CAPACITY' && e.counts.available === 0,
  );
  await assert.rejects(
    run('csv', {
      csv:
        'placement_id,book_id,chapter_id,concept_id,title,page\nnew,' +
        registration.book_id +
        ',' +
        registration.chapter_id +
        ',new,Seeds,8',
    }),
    { code: 'CAPACITY' },
  );
  await assert.rejects(
    sql`INSERT INTO smartqr_placements(pool_id,slot,anchor) VALUES(${id},1,'old-allocator')`,
    /Slot reserved for Excel/,
  );
  const row = (n) => ({ slot: n, payload: all[n - 1]['QR value'], title: 'Topic ' + n, page: n + 2 });
  const map = (...rows) => change('assignExcel', { ...registration, rows });
  await assert.rejects(run('assignExcel', { revision: 1, ...registration, rows: [row(1)] }, editor), {
    code: 'NO_ACCESS',
  });
  await assert.rejects(map(row(1), row(1)), { code: 'DUPLICATE_SLOT' });
  await assert.rejects(map(row(1), { ...row(3), slot: 2 }), { code: 'EXCEL_MISMATCH' });
  await assert.rejects(map({ ...row(3), payload: row(3).payload.replace('1T', '1P') }), {
    code: 'EXCEL_MISMATCH',
  });
  assert.equal((await read()).assignments.length, 0);
  const mapped = await map(row(60), row(2));
  assert.deepEqual(
    mapped.assignments.map((r) => [r.slot, r.payload]),
    [
      [60, row(60).payload],
      [2, row(2).payload],
    ],
  );
  assert.deepEqual(await map(row(60), row(2)), mapped);
  await assert.rejects(map(row(1), { ...row(2), title: 'Other lesson' }), { code: 'SLOT_ASSIGNED' });
  assert.equal((await read()).assignments.length, 2);
  await run('disable', { id: mapped.assignments[1].id, revision: 1, reason: 'Retired' });
  await assert.rejects(map(row(2)), { code: 'SLOT_ASSIGNED' });
  await change('capacity', { capacity: 62, frozen: false });
  const auto = await run('claim', { placements: [item(1)] }, actor(editor.actorId));
  assert.equal(auto.assignments[0].slot, 61);
  const refreshed = unpack(await change('workbook'));
  assert.equal(refreshed[59].Status, 'Assigned');
  assert.equal(refreshed[60].Status, 'Assigned');
  assert.equal(refreshed[0].Status, 'Reserved');
  assert.equal(refreshed[1].Status, 'Blocked');
  assert.equal(refreshed[1]['QR value'], row(2).payload);
  await assert.rejects(map({ slot: 61, payload: refreshed[60]['QR value'], title: 'Replacement', page: 1 }), {
    code: 'SLOT_ASSIGNED',
  });
  assert.doesNotMatch(JSON.stringify((await read()).history), /SIMS1|workbook":/);
  await change('capacity', { capacity: 62, frozen: true });
  await assert.rejects(run('workbook', { revision: 1 }, request), { code: 'ISSUANCE_BLOCKED' });
  await assert.rejects(map(row(1)), { code: 'ISSUANCE_BLOCKED' });
});
function fillExcel(encoded, fill) {
  const file = XLSX.read(encoded, { type: 'base64' });
  const sheet = file.Sheets['QR values'];
  assert.equal(sheet.F1.v, 'Video URL');
  fill(sheet);
  return XLSX.write(file, { type: 'base64', bookType: 'xlsx', compression: true });
}
test('Excel upload previews and atomically maps 60 mixed video links across chapters, with safe retries', async (t) => {
  const { sql } = await setup(t, 'bulk_excel_' + Date.now());
  const config = { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) };
  const { run, read, change } = await local(sql, { env: config });
  await change('capacity', { capacity: 60, frozen: false });
  await change('register', { book_id: registration.book_id, chapter_id: 'WATER' });
  const file = await change('workbook');
  const revision = file.revision;
  const url = (n) =>
    n % 2
      ? 'https://youtu.be/M7lc1UVf-VE?si=shared'
      : `https://example-cdn.test/${n}/video.m3u8?sig=x%2By&expires=123`;
  const workbook = fillExcel(file.workbook, (sheet) => {
    for (let n = 1; n <= 60; n++) {
      XLSX.utils.sheet_add_aoa(
        sheet,
        [[`Lesson ${n}`, n + 5, 'Designer', url(n), n <= 30 ? registration.chapter_id : 'WATER']],
        { origin: 'C' + (n + 1) },
      );
    }
    // Excel may auto-link a cell. Only its literal displayed value is imported.
    sheet.F2.l = { Target: url(1) };
    for (const column of 'ABCDEFGHIJKLM') {
      [sheet[column + '2'], sheet[column + '61']] = [sheet[column + '61'], sheet[column + '2']];
    }
  });
  const preview = (data, overrides = {}) => run('importExcel', { revision, workbook: data, ...overrides });
  const editor = actor(key());
  await sql`INSERT INTO internal_users(id,status,role) VALUES(${editor.actorId},'ACTIVE','EDITOR')`;
  await change('grant', { book_id: registration.book_id, actor_id: editor.actorId, enabled: true });
  await assert.rejects(run('importExcel', { revision, workbook }, editor), { code: 'NO_ACCESS' });
  await assert.rejects(preview(workbook), { code: 'STALE_REVISION' });
  const rev = (await read()).pool.revision;
  const attempt = (data, overrides = {}) => preview(data, { revision: rev, ...overrides });
  // Earlier exports are usable by adding Video URL to the end. Pick a default
  // chapter in the UI when the sheet has no book or chapter columns.
  const earlier = fillExcel(file.workbook, (s) => {
    for (let n = 1; n <= 61; n++) {
      for (const [i, col] of Array.from('FGHIJ').entries()) s[col + n] = s['IJKLM'[i] + n];
      for (const col of 'KLM') delete s[col + n];
    }
    s['!ref'] = 'A1:K61';
    s['!autofilter'] = { ref: s['!ref'] };
    s.K1 = { t: 's', v: 'Video URL' };
    s.K2 = { t: 's', v: url(1) };
    s.C2 = { t: 's', v: 'Plants' };
  });
  await assert.rejects(attempt(earlier), /registered chapter/);
  const single = await attempt(earlier, registration);
  assert.equal(single.rows[0].chapter_id, registration.chapter_id);
  assert.equal(single.skipped, 59);
  await assert.rejects(attempt('UEs='), { code: 'INVALID_WORKBOOK' });
  await assert.rejects(attempt(file.workbook), { code: 'INVALID_WORKBOOK' });
  const bad = fillExcel(workbook, (s) => {
    s.F60.v = 'https://youtube.com/watch?v=bad';
    s.F61.v = 'javascript:bad';
    s.B5.v = s.B6.v;
    s.G18.v = 'unregistered';
  });
  await assert.rejects(
    attempt(bad),
    (e) =>
      e.code === 'INVALID_VIDEO_ROWS' &&
      /Row 60/.test(e.message) &&
      /Row 61/.test(e.message) &&
      /Row 5/.test(e.message) &&
      /Row 18/.test(e.message) &&
      !e.message.includes('javascript'),
  );
  await assert.rejects(
    attempt(
      fillExcel(workbook, (s) => {
        s.F3.f = '1+1';
      }),
    ),
    { code: 'INVALID_WORKBOOK' },
  );
  await assert.rejects(
    attempt(
      fillExcel(workbook, (s) => {
        s.A3.v = s.A4.v;
        s.B3.v = s.B4.v;
      }),
    ),
    /more than once/,
  );
  const plan = await attempt(workbook);
  assert.equal(plan.drafts, 60);
  assert.equal(plan.created, 60);
  assert.equal(plan.rows[0].slot, 60);
  assert.equal(plan.rows[0].chapter_id, 'WATER');
  assert.equal(plan.rows[0].format, 'hls');
  assert.equal(plan.rows[59].provider, 'youtube');
  assert.equal((await read()).assignments.length, 0);
  assert.equal((await sql`SELECT * FROM smartqr_versions`).length, 0);
  const altered = fillExcel(workbook, (s) => {
    s.F61.v = 'https://example.test/different.mp4';
  });
  await assert.rejects(attempt(altered, { snapshot: plan.snapshot }), { code: 'STALE_REVISION' });
  const request = { revision: rev, workbook, snapshot: plan.snapshot };
  // A failure at the last table must also undo the earlier assignment and media writes.
  await sql`ALTER TABLE smartqr_versions ADD CONSTRAINT test_fail_excel CHECK (reason <> 'Excel video import')`;
  await assert.rejects(run('importExcel', request), { code: '23514' });
  await sql`ALTER TABLE smartqr_versions DROP CONSTRAINT test_fail_excel`;
  assert.equal((await read()).assignments.length, 0);
  assert.equal((await sql`SELECT * FROM media_sources`).length, 0);
  const caller = actor();
  const applied = await run('importExcel', request, caller);
  assert.deepEqual(applied, { revision: rev + 1, drafts: 60, created: 60, unchanged: 0, skipped: 0 });
  assert.deepEqual(await run('importExcel', request, caller), applied);
  await assert.rejects(run('importExcel', { ...request, workbook: altered }, caller), {
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  const details = await read();
  assert.equal(details.assignments.length, 60);
  assert.ok(details.assignments.every((x) => x.media_state === 'pending' && x.draft && !x.version));
  const sources = await sql`SELECT p.slot,p.topic,p.chapter_id,s.encrypted_source_reference
    FROM smartqr_placements p JOIN smartqr_versions v ON v.placement_id=p.id
    JOIN media_sources s ON s.id=v.source_id ORDER BY p.slot`;
  assert.equal(sources.length, 60);
  for (const [index, r] of sources.entries()) {
    assert.equal(r.slot, index + 1);
    assert.equal(r.topic, 'Lesson ' + r.slot);
    assert.deepEqual(decryptSource(r.encrypted_source_reference, config), smartVideoLink(url(r.slot)));
  }
  for (const output of [
    plan,
    applied,
    details,
    await sql`SELECT * FROM curriculum_authoring_requests`,
    await sql`SELECT * FROM smartqr_versions`,
  ]) {
    assert.doesNotMatch(JSON.stringify(output), /example-cdn|M7lc1UVf-VE|sig=x/);
    assert.ok(!JSON.stringify(output).includes(workbook));
  }
  const repeat = await attempt(workbook, { revision: rev + 1 });
  assert.equal(repeat.drafts, 0);
  const downloaded = await change('workbook');
  assert.equal(XLSX.read(downloaded.workbook, { type: 'base64' }).Sheets['QR values'].F2, undefined);
  assert.equal((await attempt(workbook, { revision: rev + 1, snapshot: repeat.snapshot })).unchanged, 60);
  assert.equal((await sql`SELECT * FROM smartqr_versions`).length, 60);
  const different = await attempt(altered, { revision: rev + 1 });
  assert.equal(different.drafts, 1);
  assert.equal(different.rows[59].action, 'replace_draft');
  const first = details.assignments[0];
  await assert.rejects(run('publish', { id: first.id, revision: first.revision, reason: 'test' }), {
    code: 'REVIEW_REQUIRED',
  });
  await run('disable', { id: first.id, revision: first.revision, reason: 'disabled' });
  await assert.rejects(change('importExcel', { workbook }), /blocked/);
});
test('proof archive is server-bound and goes stale after a page move', async (t) => {
  const { sql } = await setup(t, 'printing_' + Date.now());
  const { run, change } = await local(sql);
  const [p] = (await run('claim', { placements: [item(1)] })).assignments;
  await assert.rejects(change('approveMap', { book_id: demo.book_id, reason: 'MAP-1' }), {
    code: 'MAP_INCOMPLETE',
  });
  const { archive, ...hashes } = await change('export', { book_id: demo.book_id });
  const path = fs.mkdtempSync(join(tmpdir(), 'smartqr-'));
  t.after(() => fs.rmSync(path, { recursive: true, force: true }));
  fs.writeFileSync(path + '/bundle.zip', Buffer.from(archive, 'base64'));
  execFileSync('unzip', ['-q', path + '/bundle.zip', '-d', path]);
  const m = fs.readFileSync(path + '/manifest.json');
  assert.equal(checkManifest(JSON.parse(m)).assignments[0].payload, p.payload);
  assert.equal(printHash(m), hashes.manifest_hash);
  assert.equal(printHash(fs.readFileSync(path + '/symbols.pdf')), hashes.pdf_hash);
  assert.deepEqual(await run('reconcile', hashes), { matches: true, approved: false, print_date: undefined });
  await assert.rejects(run('reconcile', { ...hashes, final_pdf_hash: 'f'.repeat(64) }), {
    code: 'PRINT_BLOCKED',
  });
  await assert.rejects(run('reconcile', { ...hashes, pdf_hash: 'f'.repeat(64) }), { code: 'PRINT_BLOCKED' });
  await run('metadata', { id: p.id, revision: 1, title: p.title, page: 12 });
  await assert.rejects(run('reconcile', hashes), { code: 'PRINT_BLOCKED' });
  await change('approveMap', { book_id: demo.book_id, reason: 'MAP-2' });
});
test('Play verdict checks reject sideloads, older versions, wrong cert, stale or altered requests', () => {
  const cfg = { package: 'com.example', versions: ['2'], certificates: ['cert'] };
  const payload = {
    requestDetails: { requestHash: 'ok', timestampMillis: Date.now(), requestPackageName: cfg.package },
    appIntegrity: {
      appRecognitionVerdict: 'PLAY_RECOGNIZED',
      packageName: cfg.package,
      versionCode: '2',
      certificateSha256Digest: ['cert'],
    },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    accountDetails: { appLicensingVerdict: 'LICENSED' },
  };
  checkPlay(payload, cfg, 'ok', Date.now());
  for (const [k, v] of [
    ['appIntegrity', { versionCode: '1' }],
    ['requestDetails', { requestHash: 'bad' }],
    ['appIntegrity', { certificateSha256Digest: ['x'] }],
    ['appIntegrity', { packageName: 'other' }],
    ['requestDetails', { timestampMillis: 0 }],
    ['deviceIntegrity', { deviceRecognitionVerdict: [] }],
    ['accountDetails', { appLicensingVerdict: 'UNLICENSED' }],
  ])
    assert.throws(() => checkPlay({ ...payload, [k]: { ...payload[k], ...v } }, cfg, 'ok', Date.now()));
});
test('simulated proofs and CDM: entitlement, review audience, single spend, A B rollback, expiry and late events', async (t) => {
  const { sql } = await setup(t, 'play_' + Date.now());
  const deps = {
    testVerify: async (tx, c, body, e) => {
      if (e.test !== printHash(body)) throw Error('bad test proof');
    },
    drm: {
      async issue(b) {
        assert.equal(b.persistent, false);
        return Buffer.from('opaque-test-only');
      },
    },
  };
  const { run, change, service, id } = await local(sql, deps);
  const [page] = (await run('claim', { placements: [item(1)] })).assignments;
  const payload = page.payload;
  const device = { installation: 'a'.repeat(64), platform: 'android' };
  const reviewer = { internal_id: key(), schoolId: 1, authHash: 'b'.repeat(64), roles: ['teacher'] };
  await sql`INSERT INTO users(id) VALUES(${reviewer.internal_id})`;
  await sql`INSERT INTO smartqr_reviewers VALUES(${reviewer.internal_id},1)`;
  async function request(action, u = user, fields = { payload }, sessionId, dev = device) {
    const c = await service.challenge({ ...dev, action }, u);
    const b = { challenge_id: c.id, request_id: key(), ...fields };
    const input =
      b.payload ??
      (b.drm ? JSON.stringify([b.drm.context, b.drm.challenge]) : b.event ? JSON.stringify(b.event) : '');
    const test = printHash(
      JSON.stringify([
        'SIMS1',
        action,
        c.id,
        c.context,
        dev.platform,
        dev.installation,
        b.request_id,
        sessionId || '',
        printHash(input),
      ]),
    );
    return {
      send: (who = u, extra = {}) =>
        service.act(action, { ...b, evidence: { test }, ...extra }, who, sessionId),
      cid: c.id,
    };
  }
  async function post(...args) {
    return (await request(...args)).send();
  }
  const scan = () => post('scan');
  const ent = (enabled) =>
    change('entitlement', { book_id: demo.book_id, school_id: 1, class_id: user.classId, enabled });
  await assert.rejects(scan());
  await ent(true);
  const initial = await request('scan');
  for (const who of [
    { ...user, schoolId: 2 },
    { ...user, authHash: 'c'.repeat(64) },
    reviewer,
    { ...user, learnerId: key() },
  ])
    await assert.rejects(initial.send(who));
  await assert.rejects(initial.send(user, { evidence: { test: 'fake' } }));
  assert.deepEqual(await initial.send(), { state: 'pending' });
  await assert.rejects(initial.send());
  const expired = await request('scan');
  await sql`UPDATE smartqr_challenges SET expires_at=now() WHERE id=${expired.cid}`;
  await assert.rejects(expired.send());
  await assert.rejects(post('scan', user, { payload: demo.payload }));
  await assert.rejects(post('scan', user, { payload: 'https://example.invalid/q/NX-T-ABCDEFGH23' }));
  const realService = createSmartQrService(sql, { env });
  await assert.rejects(realService.challenge({ ...device, action: 'scan' }, user), {
    code: 'DEVICE_UNSUPPORTED',
  });
  let revision = 1;
  const propose = (source_id) =>
    run('propose', {
      revision,
      id: page.id,
      source_id,
      start: 0,
      language: 'en',
      evidence_hash: 'a'.repeat(64),
    });
  const decision = () => ({ id: page.id, revision, reason: 'QA-1' });
  const media = createMediaService(sql, { env });
  async function insert(drm = true) {
    const resource = key(),
      source = key();
    await sql`INSERT INTO curriculum_resources(id,title) VALUES(${resource},'Test')`;
    await sql`INSERT INTO media_resources(resource_id,internal_name,created_by_internal_user_id,access_policy) VALUES(${resource},'test',${authorId},'schoolims_scanner_only')`;
    await sql`INSERT INTO media_sources(id,resource_id,version,provider,playback_mode,source_identity,duration_seconds,encrypted_source_reference,reason,created_by_internal_user_id)
 VALUES(${source},${resource},1,${drm ? 'private_drm' : 'youtube'},${drm ? 'drm' : 'youtube'},${printHash(source)},10,'opaque','test',${authorId})`;
    await sql`INSERT INTO smartqr_assets VALUES(${source},${key()},'schoolims_scanner_only',${'b'.repeat(64)},now()+interval '1 day','ready',true,true,true,false,${id},${demo.book_id},1)`;
    await assert.rejects(media.detail(resource), { code: 'RESOURCE_NOT_FOUND' });
    return source;
  }
  for (const bad of [
    'M7lc1UVf-VE',
    'https://youtu.be/M7lc1UVf-VE',
    'https://x.test/video.mp4',
    key(),
    await insert(false),
  ])
    await assert.rejects(propose(bad));
  const A = await insert(),
    B = await insert();
  const licence = { drm: { context: 'c'.repeat(64), challenge: 'YWJj' } };
  const license = (s, u = user) => post('licence', u, licence, s.sessionId);
  const progress = (s, u, event, watchedSeconds) =>
    post(
      'progress',
      u,
      { event: { eventId: key(), event, positionSeconds: watchedSeconds, watchedSeconds } },
      s.sessionId,
    );
  async function publish(source, restore) {
    const v = restore ? await run('restore', { ...decision(), version: restore }) : await propose(source);
    revision = v.revision;
    await assert.rejects(run('publish', decision()), { code: 'REVIEW_REQUIRED' });
    await assert.rejects(realService.run('publish', id, decision(), actor()), { code: 'DRM_UNAVAILABLE' });
    const { token } = await run('review', {
      id: page.id,
      revision,
      reviewer: reviewer.internal_id,
      school_id: 1,
    });
    await assert.rejects(post('scan', user, { payload: token }));
    await sql`UPDATE smartqr_reviewers SET enabled=false WHERE user_id=${reviewer.internal_id}`;
    await assert.rejects(post('scan', reviewer, { payload: token }));
    await sql`UPDATE smartqr_reviewers SET enabled=true WHERE user_id=${reviewer.internal_id}`;
    const s = await post('scan', reviewer, { payload: token });
    await assert.rejects(post('scan', reviewer, { payload: token }));
    await license(s, reviewer);
    await assert.rejects(post('review', reviewer, {}, s.sessionId));
    await progress(s, reviewer, 'playback_started', 0);
    await sql`UPDATE media_playback_sessions SET last_seen_at=now()-interval '10 seconds' WHERE id=${s.sessionId}`;
    await progress(s, reviewer, 'playback_completed', 9.5);
    await post('review', reviewer, {}, s.sessionId);
    const response = await run('publish', decision());
    revision++;
    return response.version;
  }
  const version = await publish(A);
  const once = await request('scan');
  const responses = await simultaneous([0, 1].map(() => () => once.send().catch(() => null)));
  assert.equal(responses.filter(Boolean).length, 1);
  const s = responses.find(Boolean);
  assert.equal(s.source, A);
  assert.doesNotMatch(JSON.stringify(s), /https?:|mp4|licen[cs]e|youtube|opaque/);
  await assert.rejects(media.playback(user, s.sessionId));
  await assert.rejects(
    post('licence', user, licence, s.sessionId, { ...device, installation: 'b'.repeat(64) }),
  );
  await license(s);
  await progress(s, user, 'playback_started', 0);
  await ent(false);
  await assert.rejects(post('renew', user, licence, s.sessionId));
  await ent(true);
  await post('renew', user, licence, s.sessionId);
  await publish(B);
  await assert.rejects(progress(s, user, 'playback_completed', 10));
  const b = await scan();
  assert.equal(b.source, B);
  assert.equal(b.watched, 0);
  await license(b);
  await sql`UPDATE media_playback_sessions SET licensed_until=now() WHERE id=${b.sessionId}`;
  await assert.rejects(post('renew', user, licence, b.sessionId));
  await sql`UPDATE smartqr_assets SET state='processing',sequence=2 WHERE source_id=${A}`;
  await assert.rejects(run('restore', { ...decision(), version }), { code: 'INELIGIBLE_ASSET' });
  await sql`UPDATE smartqr_assets SET state='ready',sequence=3 WHERE source_id=${A}`;
  await publish(A, version);
  const again = await scan();
  assert.equal(again.source, A);
  assert.notEqual(again.version, version);
  await service.close(again.sessionId, user);
  await assert.rejects(license(again));
  const disabled = await scan();
  await run('disable', decision());
  await assert.rejects(license(disabled));
  await assert.rejects(scan());
  const outstanding = await request('scan');
  await sql`INSERT INTO smartqr_signouts(auth_hash,user_id) VALUES(${user.authHash},${user.internal_id})`;
  await assert.rejects(outstanding.send(), { code: 'SCAN_DENIED' });
  await assert.rejects(scan(), { code: 'SCAN_DENIED' });
});
import { generateKeyPairSync, sign } from 'node:crypto';
import { sourceIdentity, decryptSource } from '../services/media/providers.js';
import { completeLesson } from '../services/media/legacyVideo.js';
test('private inventory requires independent evidence and cannot be downgraded through ordinary media', async (t) => {
  const { sql } = await setup(t, 'intake_' + Date.now());
  const keys = generateKeyPairSync('ed25519');
  const { run, id } = await local(sql, {
    env: { ...env, SMARTQR_INTAKE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }) },
  });
  const data = {
    environment: 'proof',
    provider: 'private_drm',
    pool_id: id,
    asset_id: key(),
    book_id: demo.book_id,
    title: 'Master',
    state: 'ready',
    sequence: 1,
    duration: 60,
    private_origin: true,
    public_copy: false,
    widevine: true,
    fairplay: true,
    rights_evidence: 'b'.repeat(64),
    rights_until: new Date(Date.now() + 86400000).toISOString(),
    expires_at: new Date(Date.now() + 300000).toISOString(),
  };
  function envelope(extra = {}) {
    const record = JSON.stringify({ ...data, ...extra });
    return { record, signature: sign(null, Buffer.from(record), keys.privateKey).toString('base64') };
  }
  for (const patch of [
    { pool_id: key() },
    { private_origin: false },
    { widevine: false },
    { public_copy: true },
    { provider: 'youtube' },
    { url: 'https://x.test/master.mp4' },
    { environment: 'production' },
  ])
    await assert.rejects(run('ingest', envelope(patch)), { code: 'INVALID_INTAKE' });
  const e = envelope();
  await assert.rejects(run('ingest', { ...e, record: e.record + ' ' }), { code: 'INVALID_INTAKE' });
  const ready = await run('ingest', e);
  const p = (await run('claim', { placements: [item(1)] })).assignments[0];
  const proposal = {
    id: p.id,
    source_id: ready.source_id,
    evidence_hash: printHash(e.record),
    revision: 1,
    language: 'en',
  };
  await run('propose', proposal);
  await run('ingest', envelope({ state: 'revoked', sequence: 2 }));
  await assert.rejects(run('propose', { ...proposal, revision: 2 }), { code: 'INELIGIBLE_ASSET' });
  await assert.rejects(run('ingest', envelope({ sequence: 3 })), { code: 'STALE_INTAKE' });
});
test('legacy aliases retain identity and quarantine prior links across accounts and copies', async (t) => {
  const { sql } = await setup(t, 'old_' + Date.now(), true);
  const { service, run, change } = await local(sql, {
    env: { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'd'.repeat(64) },
    testVerify: async () => {},
  });
  const [old] = (await service.list(actor())).legacy;
  const [p] = await sql`SELECT * FROM smartqr_placements WHERE id=${old.id}`;
  assert.equal((await sql`SELECT * FROM lms_materials WHERE access_policy IS NOT NULL`).length, 2);
  await assert.rejects(
    sql`INSERT INTO lms_materials(id,content_url) VALUES(${key()},'https://youtu.be/AbCdEfGhI_1')`,
  );
  assert.equal(
    await completeLesson(sql, {
      id: p.draft.id,
      schoolId: 1,
      classId: user.classId,
      learnerId: user.learnerId,
      videoId: 'AbCdEfGhI_1',
    }),
    null,
  );
  await run('adopt', { ...registration, concept_id: 'legacy', id: old.id, revision: 1 });
  await change('entitlement', { book_id: demo.book_id, school_id: 1, class_id: user.classId, enabled: true });
  assert.equal((await sql`SELECT code FROM smartqr_placements WHERE id=${old.id}`)[0].code, p.code);
  const scan = async (payload) => {
    const c = await service.challenge(
      { action: 'scan', platform: 'android', installation: 'a'.repeat(64) },
      user,
    );
    return service.act('scan', { payload, challenge_id: c.id, request_id: key(), evidence: {} }, user);
  };
  for (const text of [
    p.code,
    p.origin + '/q/' + p.code,
    p.origin + '/q/' + p.code + '?',
    'https://wrong.invalid/q/' + p.code,
  ])
    await assert.rejects(scan(text), { code: 'SCAN_DENIED' });
  await run('propose', { id: old.id, revision: 2, url: 'https://www.youtube.com/watch?v=AbCdEfGhI_1' });
  await assert.rejects(scan(p.origin + '/q/' + p.code), { code: 'SCAN_DENIED' });
  await assert.rejects(
    sql`INSERT INTO lms_materials(id,content_url) VALUES(${key()},'https://youtu.be/AbCdEfGhI_1')`,
  );
});
import { bookAgent } from '../docs/smartqr/contract/book-agent.mjs';
test('agent client pins requests, preserves durable key and returns shortage counts', async () => {
  const pool = key(),
    durable = key(),
    requests = [];
  const client = bookAgent({
    pool,
    origin: 'https://dev.invalid',
    token: 'dev-only',
    book: demo.book_id,
    fetcher: async (url, options) => {
      requests.push({ url, options });
      return Response.json(
        { code: 'CAPACITY', counts: { requested: 1, available: 0, additional: 1 } },
        { status: 409 },
      );
    },
  });
  for (let i = 0; i < 2; i++)
    await assert.rejects(client.claim([item(7)], durable), (e) => e.counts.additional === 1);
  assert.equal(
    requests[0].url,
    'https://dev.invalid/api/v1/curriculum/authoring/media/smartqr/v2/pools/' + pool + '/claim',
  );
  assert.equal(requests[0].options.headers['Idempotency-Key'], durable);
  assert.equal(requests[1].options.body, requests[0].options.body);
  assert.equal(requests[0].options.redirect, 'error');
  const row = { id: key(), revision: 3 };
  await assert.rejects(client.proposeLink(row, 'https://cdn.test/play', key(), { format: 'hls' }));
  assert.deepEqual(JSON.parse(requests[2].options.body), {
    ...row,
    url: 'https://cdn.test/play',
    language: 'en',
    start: 0,
    format: 'hls',
  });
  assert(requests[2].url.endsWith('/propose'));
});

import { smartVideoLink } from '../services/media/sourceLinks.js';
test('SmartQR accepts YouTube and third-party HTTPS video links, preserving signed query bytes', () => {
  const videoId = 'M7lc1UVf-VE';
  for (const url of [
    'https://youtu.be/' + videoId + '?si=share',
    'https://www.youtube.com/watch?v=' + videoId + '&t=10s',
    'https://m.youtube.com/shorts/' + videoId,
    'https://www.youtube-nocookie.com/embed/' + videoId,
    'https://www.youtube.com/live/' + videoId,
  ])
    assert.deepEqual(smartVideoLink(url), { provider: 'youtube', videoId });
  for (const [url, format, playbackMode] of [
    ['https://cdn.example.net/foo.mp4?sig=a+b%2Fc%3D', 'auto', 'mp4'],
    ['https://cdn.example.org/folder/INDEX.m3u8?token=abc', 'auto', 'hls'],
    ['https://edge.example.net/play?file=456', 'hls', 'hls'],
    ['https://edge.example.org/manifest.mpd', 'auto', 'dash'],
    ['https://example.org:8443/id/4', 'auto', 'mp4'],
  ])
    assert.deepEqual(smartVideoLink(url, format), { provider: 'direct_url', url, playbackMode });
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'http://cdn.example.org/insecure.mp4',
    'https://a:b@cdn.test/1.mp4',
    'https://localhost/file',
    'https://127.1/file',
    'https://cdn.test/page.html',
    'https://youtube.com/watch?v=bad',
    'https://youtube.com.evil.net/test',
    'https://youtu.be/invalid',
    'https://www.youtube.com/playlist?list=1',
  ])
    assert.throws(() => smartVideoLink(url));
});

test('one Excel QR works with URL lessons through review, replace, rollback and revocation', async (t) => {
  const { sql } = await setup(t, 'links_' + Date.now());
  const config = { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) };
  const deps = { env: config, testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)) };
  const { service, run, read, id, change } = await local(sql, deps);
  assert.equal((await service.list(actor())).linksReady, true);
  assert.equal((await service.list(actor())).drmReady, false);
  const download = await change('workbook');
  const sheet = XLSX.read(download.workbook, { type: 'base64' }).Sheets['QR values'];
  const payload = sheet.B8.v;
  const [p] = (
    await change('assignExcel', {
      ...registration,
      rows: [{ slot: Number(sheet.A8.v), payload, title: 'How leaves make food', page: 12 }],
    })
  ).assignments;
  assert.equal(p.slot, 7);
  assert.equal(p.payload, payload);
  const reviewer = { internal_id: key(), schoolId: 1, authHash: 'e'.repeat(64), roles: ['teacher'] };
  await sql`INSERT INTO users(id) VALUES(${reviewer.internal_id})`;
  await sql`INSERT INTO smartqr_reviewers VALUES(${reviewer.internal_id},1)`;
  const installation = 'a'.repeat(64);
  async function send(action, who, fields, sid, platform = 'android') {
    const c = await service.challenge({ action, installation, platform }, who);
    const request_id = key();
    const value =
      fields.payload ??
      (fields.event
        ? JSON.stringify(fields.event)
        : fields.drm
          ? JSON.stringify([fields.drm.context, fields.drm.challenge])
          : '');
    const test = printHash(
      JSON.stringify([
        'SIMS1',
        action,
        c.id,
        c.context,
        platform,
        installation,
        request_id,
        sid || '',
        printHash(value),
      ]),
    );
    return service.act(action, { ...fields, request_id, challenge_id: c.id, evidence: { test } }, who, sid);
  }
  const scan = (platform = 'android') => send('scan', user, { payload }, undefined, platform);
  const progress = (s, who, event, positionSeconds, watchedSeconds, durationSeconds = 10) =>
    send(
      'progress',
      who,
      { event: { eventId: key(), event, positionSeconds, watchedSeconds, durationSeconds } },
      s.sessionId,
    );
  const yt = 'https://youtu.be/M7lc1UVf-VE?si=private',
    cdn = 'https://my-cdn.example.net/play/master.m3u8?sig=z%2B%2f&expires=123';
  let revision = 1;
  const ref = () => ({ id: p.id, revision });
  const decision = () => ({ ...ref(), reason: 'QA-URL' });
  const agent = actor(key());
  await sql`INSERT INTO internal_users(id,status,role) VALUES(${agent.actorId},'ACTIVE','EDITOR')`;
  await assert.rejects(run('propose', { ...ref(), url: yt }, agent), { code: 'NO_ACCESS' });
  await change('grant', { book_id: demo.book_id, actor_id: agent.actorId, enabled: true });
  await assert.rejects(run('propose', { ...ref(), url: 'file:///tmp/foo' }), { code: 'INVALID_VIDEO_URL' });
  await assert.rejects(run('propose', { ...ref(), url: yt, source_id: key() }));
  const original = { ...ref(), url: yt };
  const draft = await run('propose', original, agent);
  assert.deepEqual(await run('propose', original, agent), draft);
  assert.equal((await sql`SELECT count(*)::int AS n FROM smartqr_assets`)[0].n, 1);
  await assert.rejects(run('propose', original), { code: 'STALE_REVISION' });
  revision = draft.revision;
  await assert.rejects(scan(), { code: 'SCAN_DENIED' });
  await change('entitlement', { book_id: demo.book_id, school_id: 1, class_id: user.classId, enabled: true });
  assert.deepEqual(await scan(), { state: 'pending' });
  const view = async (s, who) => {
    await progress(s, who, 'playback_started', s.position, s.watched);
    await sql`UPDATE media_playback_sessions SET last_seen_at=now()-interval '15 seconds' WHERE id=${s.sessionId}`;
    await assert.rejects(progress(s, who, 'playback_completed', 10, 10, 5));
    const saved = await progress(s, who, 'playback_completed', 10, 10 - s.start);
    assert.equal(saved.completionPercentage, 100);
  };
  async function publish(expected) {
    await assert.rejects(run('publish', decision()), { code: 'REVIEW_REQUIRED' });
    const { token } = await run('review', { ...ref(), reviewer: reviewer.internal_id, school_id: 1 });
    await assert.rejects(send('scan', user, { payload: token }));
    let s = await send('scan', reviewer, { payload: token });
    assert.deepEqual(s.link, expected);
    if (expected.provider === 'direct_url') {
      await progress(s, reviewer, 'playback_started', s.start, 0);
      await sql`UPDATE media_playback_sessions SET last_seen_at=now()-interval '10 seconds' WHERE id=${s.sessionId}`;
      await progress(s, reviewer, 'progress', 5, 3);
      await service.close(s.sessionId, reviewer);
      const fresh = await run('review', { ...ref(), reviewer: reviewer.internal_id, school_id: 1 });
      s = await send('scan', reviewer, { payload: fresh.token });
      assert.equal(s.position, 5);
      assert.equal(s.watched, 3);
    }
    await assert.rejects(send('review', reviewer, {}, s.sessionId));
    await view(s, reviewer);
    await send('review', reviewer, {}, s.sessionId);
    await run('publish', decision());
    revision++;
  }
  await publish(smartVideoLink(yt));
  const ios = await scan('ios');
  await assert.rejects(progress(ios, user, 'playback_started', 0, 0), { code: 'SCAN_DENIED' });
  const first = await scan();
  assert.deepEqual(first.link, { provider: 'youtube', videoId: 'M7lc1UVf-VE' });
  await assert.rejects(
    send('licence', user, { drm: { context: 'c'.repeat(64), challenge: 'YWJj' } }, first.sessionId),
  );
  await view(first, user);
  const generic = createMediaService(sql, { env: config });
  await assert.rejects(generic.playback(user, first.sessionId));
  const replacement = fillExcel(download.workbook, (s) => {
    s.F8 = { t: 's', v: cdn };
  });
  const plan = await change('importExcel', { workbook: replacement });
  assert.equal(plan.rows[0].action, 'new_version');
  assert.equal(plan.skipped, 49);
  await change('importExcel', { workbook: replacement, snapshot: plan.snapshot });
  revision = (await read()).assignments[0].revision;
  assert.equal((await scan()).source, first.source);
  revision = (await run('propose', { ...ref(), url: cdn, start: 2 })).revision;
  assert.equal((await scan()).source, first.source);
  await publish(smartVideoLink(cdn));
  const second = await scan();
  assert.equal(second.link.url, cdn);
  assert.equal(second.position, 2);
  assert.equal(second.watched, 0);
  await assert.rejects(progress(first, user, 'progress', 9, 9));
  const details = await read();
  const stored = await sql`SELECT * FROM media_sources`;
  for (const v of [
    stored,
    details,
    await sql`SELECT * FROM smartqr_versions`,
    await sql`SELECT * FROM curriculum_authoring_requests`,
  ]) {
    assert(!JSON.stringify(v).includes('M7lc1UVf-VE'));
    assert(!JSON.stringify(v).includes('my-cdn.example.net'));
  }
  for (const row of stored) await assert.rejects(generic.detail(row.resource_id));
  const bundle = await change('export', { book_id: demo.book_id });
  const [release] = await sql`SELECT manifest FROM smartqr_releases WHERE id=${bundle.release_id}`;
  assert.equal(JSON.parse(release.manifest).assignments[0].payload, p.payload);
  assert(!release.manifest.includes('my-cdn.example.net'));
  revision = (await run('restore', { ...decision(), version: first.version })).revision;
  await publish(smartVideoLink(yt));
  const again = await scan();
  assert.equal(again.source, first.source);
  assert.notEqual(again.version, first.version);
  config.SMARTQR_PLAYBACK = 'disabled';
  await assert.rejects(scan(), { code: 'VIDEO_UNAVAILABLE' });
  config.SMARTQR_PLAYBACK = 'enabled';
  await run('disable', decision());
  await assert.rejects(scan());
  await assert.rejects(progress(again, user, 'progress', 5, 5));
});

import { canonical } from '../services/media/smartQrPlayback.js';
import { expireFluencyBodies } from '../services/fluency/retention.js';
import { createFluencyService } from '../services/fluency/service.js';
import { buildReading, readingChoices } from '../services/fluency/readingContent.js';
import readingSources from '../services/fluency/readingSources.json' with { type: 'json' };

test('Read with Nexy: reviewed workbook → parent scan → offline attempts → scoped idempotent history', async (t) => {
  const { db, sql } = await setup(t, 'reading_' + Date.now());
  const parent = await enableReading(db);
  const service = createSmartQrService(sql, {
    env,
    testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)),
  });
  const pool = await service.run('create', null, { ...create, grade: '1', subject: 'eng' }, actor());
  const { book_id, chapter_id, placement_id } = readingSources[0];
  const run = (op, b, who = authorId) => service.run(op, pool.id, b, actor(who));
  const read = () => service.list(actor(), pool.id);
  await run('register', { book_id, chapter_id, revision: 1 });
  await run('entitlement', { book_id, school_id: 1, class_id: user.classId, enabled: true, revision: 2 });
  await run('claim', {
    placements: [{ book_id, chapter_id, placement_id, title: 'The New Red Bicycle', page: 8 }],
  });
  const [page] = (await read()).assignments;
  const {
    id,
    payload,
    readingSources: [source],
  } = page;
  const selection = {
    anchor: source.anchor,
    sourceHash: source.sourceHash,
    from: 0,
    to: 3,
    excerpt: source.text,
    reviewed: true,
  };
  const send = async (action, fields, who = parent, sid, installation = 'a'.repeat(64)) => {
    const c = await service.challenge({ action, installation, platform: 'android' }, who);
    const body = { ...fields, challenge_id: c.id, request_id: key() };
    const signature = printHash(canonical({ ...c, action, installation, platform: 'android' }, body, sid));
    return () => service.act(action, { ...body, evidence: { test: signature } }, who, sid);
  };
  const scan = { payload, reader: { version: 1, child: user.learnerId } };
  const open = async (fields = scan, who = parent) => (await send('scan', fields, who))();
  const draft = { id, revision: 1, selection };
  await assert.rejects(
    run('readingDraft', { ...draft, selection: { ...selection, excerpt: source.text.slice(0, -1) } }),
    { code: 'READING_DRIFT' },
  );
  await assert.rejects(
    run('readingDraft', { ...draft, selection: { ...selection, sourceHash: '0'.repeat(64) } }),
    { code: 'READING_DRIFT' },
  );
  await run('readingDraft', draft);
  assert.deepEqual(await open(), { state: 'pending' });
  const decision = { id, revision: 2, reason: 'proof' };
  await assert.rejects(run('readingPublish', decision), { code: 'REVIEW_REQUIRED' });
  await assert.rejects(run('readingApprove', decision), { code: 'SECOND_REVIEW' });
  await run('readingApprove', decision, secondAuthorId);
  await run('readingPublish', decision);
  await assert.rejects(run('propose', { id, revision: 3, url: 'https://example.test/test.mp4' }), {
    code: 'NO_ACCESS',
  });
  await assert.rejects(open({ payload }), { code: 'UPDATE_REQUIRED' });
  await assert.rejects(open({ ...scan, reader: { version: 1, child: key() } }));
  await assert.rejects(open(scan, { ...parent, schoolId: 2 }));
  await assert.rejects(open(scan, { ...parent, learnerId: key() }));
  await sql`UPDATE school_feature_flags SET enabled=false`;
  await assert.rejects(open(), { code: 'FEATURE_DISABLED' });
  await sql`UPDATE school_feature_flags SET enabled=true`;
  await sql`UPDATE student_parents SET valid_to=CURRENT_DATE-1`;
  await assert.rejects(open(), { code: 'CHILD_ACCESS_DENIED' });
  await sql`UPDATE student_parents SET valid_to=NULL`;
  const release = await run('export', { book_id, revision: (await read()).pool.revision, plain: true });
  const archive = XLSX.CFB.read(Buffer.from(release.archive, 'base64'), { type: 'buffer' });
  const files = archive.FileIndex;
  const manifest = JSON.parse(files.find((f) => f.name === 'manifest.json').content.toString());
  const companion = JSON.parse(files.find((f) => f.name === 'destinations.v1.json').content.toString());
  checkManifest(manifest);
  assert.equal(companion.manifest_id, manifest.manifest_id);
  assert.equal(companion.placements[placement_id].kind, 'ENGLISH_FLUENCY');
  assert.equal(manifest.assignments[0].payload, payload);
  const once = await send('scan', scan);
  const session = await once();
  assert.equal(session.kind, 'ENGLISH_FLUENCY');
  assert.equal(session.units.map((u) => u.text).join(''), source.text);
  assert.equal(session.version, 2);
  assert.ok(!('link' in session));
  await assert.rejects(once(), { code: 'SCAN_DENIED' });
  const summary = {
    attempt: key(),
    version: 2,
    reached: 3,
    practice: true,
    durationMs: 200,
    endedAt: new Date().toISOString(),
    rules: 'guided-1',
  };
  const sync = async (b = summary, installation) =>
    (await send('summary', { summary: b }, parent, session.sessionId, installation))();
  const second = { ...summary, attempt: key(), practice: false };
  await service.close(session.sessionId, parent);
  await assert.rejects(sync({ ...summary, transcript: 'prohibited' }));
  await assert.rejects(sync(summary, 'c'.repeat(64)));
  await assert.rejects(sync({ ...summary, version: 4 }));
  await sync();
  await sync();
  await sync(second);
  if (process.env.NEXY_MEASURE === '1')
    console.info(
      'Nexy storage sample',
      await sql`SELECT (SELECT max(pg_column_size(s)) FROM fluency_sessions s) AS summary, (SELECT max(pg_column_size(r)) FROM smartqr_readings r) AS receipt, (SELECT max(pg_column_size(c)) FROM smartqr_challenges c) AS ticket`,
    );
  await assert.rejects(sync({ ...summary, reached: 1 }), { code: 'IDEMPOTENCY_CONFLICT' });
  const history = createFluencyService(sql);
  const scope = { schoolId: 1, ownerId: parent.internal_id, studentId: parent.learnerId };
  const saved = await history.history(scope);
  assert.equal(saved.items.length, 2);
  assert.ok(!JSON.stringify(saved).includes('Aarav'));
  assert.equal(saved.items[0].result.metrics.parentProgress.value, 100);
  await sql`UPDATE student_parents SET valid_to=CURRENT_DATE-1`;
  await assert.rejects(history.history(scope), { code: 'CHILD_ACCESS_DENIED' });
  await sql`UPDATE student_parents SET valid_to=NULL`;
  await history.removeSession(scope, summary.attempt);
  await assert.rejects(sync(), { code: 'SESSION_DELETED' });
  await run('readingRestore', { ...decision, revision: 3, version: 2 });
  await assert.rejects(run('readingPublish', { ...decision, revision: 4 }), { code: 'REVIEW_REQUIRED' });
  await run('readingApprove', { ...decision, revision: 4 }, secondAuthorId);
  await run('readingPublish', { ...decision, revision: 4 });
  await assert.rejects(sync(second));
  const fresh = await open();
  assert.equal(fresh.version, 4);
  await sql`UPDATE smartqr_readings SET started_at=now()-interval '8 days' WHERE id=${session.sessionId}`;
  await expireFluencyBodies(sql);
  assert.deepEqual(
    (await sql`SELECT id FROM smartqr_readings`).map((r) => r.id),
    [fresh.sessionId],
  );
  if (process.env.NEXY_MOBILE_PROOF === '1') {
    const { mobileProof } = await import('./support/nexyMobileProof.js');
    await mobileProof({ service, parent, payload: manifest.assignments[0].payload, history, scope });
  }
  await run('disable', { ...decision, revision: 5 });
  await assert.rejects(open());
  await sql`INSERT INTO smartqr_signouts(auth_hash,user_id) VALUES(${parent.authHash},${parent.internal_id})`;
  await assert.rejects(open());
});

test('King proof is isolated by edition, anchor and environment. Directions are never read as a child turn', () => {
  const source = readingSources[0];
  const pool = { ...source, subject: 'eng' };
  const page = { ...source, anchor: source.placement_id, slot: 1 };
  assert.deepEqual(readingChoices({ ...pool, environment: 'production' }, page), []);
  assert.deepEqual(readingChoices(pool, { ...page, destination: 'VIDEO_LESSON' }), []);
  const units = [
    { text: 'A: ', turn: 'direction' },
    { text: 'Hello!\n', turn: 'partner' },
    { text: 'Hi.', turn: 'child' },
  ];
  const catalog = [{ ...source, mode: 'dialogue', units, text: 'A: Hello!\nHi.', focus: [] }];
  const [choice] = readingChoices(pool, page, catalog);
  const input = {
    anchor: choice.anchor,
    sourceHash: choice.sourceHash,
    from: 0,
    to: 3,
    excerpt: choice.text,
    reviewed: true,
  };
  assert.deepEqual(buildReading(pool, page, input, catalog).units, units);
  const narration = {
    sha256: 'a'.repeat(64),
    textDigest: printHash(choice.text),
    revision: choice.revision,
    licence: 'test-only',
    rightsUntil: '2099-01-01',
    durationMs: 300,
    cues: [
      [0, 80],
      [80, 200],
      [200, 300],
    ],
  };
  const withAudio = (changes) => {
    const edited = [{ ...catalog[0], narration: { ...narration, ...changes } }];
    const [{ sourceHash }] = readingChoices(pool, page, edited);
    return buildReading(pool, page, { ...input, sourceHash }, edited);
  };
  assert.deepEqual(withAudio({}).narration, narration);
  for (const changes of [
    { textDigest: 'a'.repeat(64) },
    { revision: 999 },
    { rightsUntil: '2000-01-01' },
    { durationMs: 299 },
    {
      cues: [
        [0, 80],
        [60, 200],
        [200, 300],
      ],
    },
  ])
    assert.throws(() => withAudio(changes), { code: 'READING_DRIFT' });
  assert.throws(() => buildReading(pool, page, { ...input, to: 2, excerpt: 'A: Hello!\n' }, catalog));
});

async function enableReading(db) {
  await db.exec(fs.readFileSync('migrations/20261115_fluency_improver.sql', 'utf8'));
  const parent = { ...user, roles: ['parent'], person_id: key() };
  await db.exec(`ALTER TABLE users ADD school_id int DEFAULT 1,ADD person_id uuid DEFAULT '${parent.person_id}', ADD deleted_at timestamptz;
    ALTER TABLE class_sections ADD academic_year_id uuid;
    UPDATE class_sections SET academic_year_id=(SELECT id FROM academic_years LIMIT 1);
    UPDATE student_enrollments SET academic_year_id=(SELECT id FROM academic_years LIMIT 1);
    UPDATE classes SET code='GRADE_1';
    INSERT INTO parents VALUES(gen_random_uuid(),'${parent.person_id}',1,NULL);
    INSERT INTO student_parents SELECT '${user.learnerId}', id,1,NULL,NULL,NULL FROM parents;
    CREATE TABLE school_feature_flags(school_id int,role text,feature_key text,enabled boolean);
    INSERT INTO school_feature_flags VALUES(1,'student','fluency_improver',true);`);

  return parent;
}
import { examples, initial } from './support/englishLessons.js';
test('English SmartQR · isolated 100 slots, scanner, library, revisions and progress', async (t) => {
  const database = 'english_' + Date.now();
  const { db, sql } = await setup(t, database);
  const parent = await enableReading(db);
  const service = createSmartQrService(sql, {
    env: { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) },
    persistProgress,
    testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)),
  });
  const pool = await service.run(
    'create',
    null,
    { ...create, grade: '1', subject: 'eng', capacity: 100 },
    actor(),
  );
  const book_id = 'class-1-english-dev',
    chapter_id = 'samples';
  const run = (op, b) => service.run(op, pool.id, b, actor());
  const read = () => service.list(actor(), pool.id);
  await run('register', { book_id, chapter_id, revision: 1 });
  await run('entitlement', { book_id, school_id: 1, class_id: user.classId, enabled: true, revision: 2 });
  const placements = Array.from({ length: 100 }, (_, i) => {
    const n = String(i + 1).padStart(3, '0');
    return {
      placement_id: 'english-dev-' + n,
      book_id,
      chapter_id,
      title: examples[i]?.title || 'English ' + n,
      page: null,
    };
  });
  await run('claim', { learning: true, placements });
  const pages = (await read()).assignments;
  assert.equal(new Set(pages.map((p) => p.payload)).size, 100);
  assert.ok(
    pages.every(
      (p, i) => p.destination === 'LEARNING_ACTIVITY' && p.slot === i + 1 && validPayload(p.payload, 'proof'),
    ),
  );
  const reviewer = { internal_id: key(), schoolId: 1, authHash: 'e'.repeat(64), roles: ['teacher'] };
  await sql`INSERT INTO users(id) VALUES(${reviewer.internal_id})`;
  await sql`INSERT INTO smartqr_reviewers VALUES(${reviewer.internal_id},1)`;
  const child = user.learnerId;
  const send = async (action, fields, who = parent, sid) => {
    const installation = 'a'.repeat(64),
      platform = 'android';
    const c = await service.challenge({ action, installation, platform }, who);
    const b = { ...fields, challenge_id: c.id, request_id: key() };
    const test = printHash(canonical({ ...c, action, installation, platform }, b, sid));
    return service.act(action, { ...b, evidence: { test } }, who, sid);
  };
  const cmd = (command, who) => send('lesson', { command }, who);
  const scan = (payload = pages[0].payload) =>
    send('scan', { payload, lesson: 1, reader: { version: 1, child } });
  const open = (i = 0) => cmd({ op: 'open', child, placement: pages[i].id });
  const select = (s, element) =>
    cmd({ op: 'select', sessionId: s.sessionId, element }, s.review ? reviewer : parent);
  const complete = (s, element, answer) =>
    cmd({ op: 'complete', sessionId: s.sessionId, element, answer }, s.review ? reviewer : parent);
  const play = async (s, who) => {
    const event = (event, n) =>
      send(
        'progress',
        { event: { eventId: key(), event, positionSeconds: n, watchedSeconds: n, durationSeconds: 10 } },
        who,
        s.sessionId,
      );
    await assert.rejects(event('playback_completed', 10));
    await event('playback_started', 0);
    await sql`UPDATE media_playback_sessions SET last_seen_at=now()-interval '12 seconds',playback_started_at=now()-interval '12 seconds' WHERE id=${s.sessionId}`;
    assert.equal((await event('playback_completed', 10)).completionPercentage, 100);
  };
  const ref = async (i) => {
    const { id, revision } = (await read()).assignments[i];
    return { id, revision };
  };
  const reason = 'dev-test';
  const draft = async (i, lesson) => run('lessonDraft', { ...(await ref(i)), reason, lesson });
  async function publish(i) {
    const r = await ref(i);
    await assert.rejects(run('lessonPublish', { ...r, reason }), { code: 'REVIEW_REQUIRED' });
    const { token } = await run('review', { ...r, reviewer: reviewer.internal_id, school_id: 1 });
    const s = await send('scan', { payload: token, lesson: 1 }, reviewer);
    assert.equal(s.review, true);
    await assert.rejects(send('scan', { payload: token, lesson: 1 }, reviewer));
    const approve = () => cmd({ op: 'approve', sessionId: s.sessionId }, reviewer);
    await assert.rejects(approve());
    for (const e of s.elements) {
      const a = await select(s, e.id);
      if (e.type === 'video') await play(a, reviewer);
      else {
        if (e.type === 'quiz') {
          assert.equal(a.data.answer, undefined);
          assert.equal(a.data.hints, undefined);
          assert.equal(a.data.explanation, undefined);
          const wrong = await complete(s, e.id, 0);
          assert.equal(wrong.correct, false);
          assert.equal(wrong.explanation, i === 3 ? 'Look at the sky. Is the ball that colour?' : undefined);
          if (i === 3) {
            assert.equal((await complete(s, e.id, 2)).explanation, 'Compare the ball with the grass.');
            assert.equal((await complete(s, e.id, [0, 1])).explanation, undefined);
          }
        }
        assert.equal((await complete(s, e.id, e.type === 'quiz' ? 1 : undefined)).correct, true);
      }
    }
    await approve();
    assert.ok(
      (await read()).history.some(
        (h) =>
          h.action === 'lessonApproved' &&
          h.change.id === r.id &&
          h.change.revision === r.revision &&
          h.change.enabled,
      ),
    );
    await run('lessonPublish', { ...r, reason });
  }
  assert.deepEqual(await scan(), { state: 'pending' });
  await draft(0, initial);
  await publish(0);
  const { brandedArtifact } = await import('../services/media/qrArtifact.js');
  const image = (
    await brandedArtifact(pages[0].payload, { variant: 'minimal', accent: 'graphite' }, true, true)
  ).svg;
  const scanOriginal = async () => scan(await decodeArtifact(image, 520));
  const original = await scanOriginal();
  assert.deepEqual(
    original.elements.map((e) => e.type),
    ['video'],
  );
  const v = await select(original, 'watch');
  await assert.rejects(complete(original, 'watch'));
  await play(v, parent);
  assert.equal((await open()).elements[0].done, true);
  const previous = (await read()).assignments[0].lesson;
  await draft(0, { ...examples[0], elements: [previous.elements[0], examples[0].elements[1]] });
  assert.equal((await scan()).version, original.version);
  await publish(0);
  assert.equal((await read()).assignments[0].payload, pages[0].payload);
  await assert.rejects(select(original, 'watch'));
  const current = await scanOriginal();
  assert.deepEqual(
    current.elements.map((e) => e.type),
    ['video', 'reading'],
  );
  const menu = ({ sessionId, expires_at, ...g }) => g;
  assert.deepEqual(menu(current), menu(await open()));
  assert.equal((await cmd({ op: 'list', child })).items[0].done, 0);
  await assert.rejects(cmd({ op: 'list', child: key() }));
  await assert.rejects(cmd({ op: 'open', child: key(), placement: pages[0].id }));
  await assert.rejects(send('scan', { payload: pages[0].payload, reader: { version: 1, child } }), {
    code: 'UPDATE_REQUIRED',
  });
  await sql`UPDATE student_parents SET valid_to=CURRENT_DATE-1`;
  await assert.rejects(open());
  await assert.rejects(select(current, 'read'));
  await sql`UPDATE student_parents SET valid_to=NULL`;
  await assert.rejects(cmd({ op: 'open', child, placement: current.placement }, { ...parent, schoolId: 2 }));
  const readGrant = await select(current, 'read');
  assert.equal(readGrant.state, 'reading');
  const summary = {
    attempt: key(),
    version: current.version,
    reached: 2,
    practice: false,
    durationMs: 1000,
    endedAt: new Date().toISOString(),
    rules: 'guided-1',
  };
  for (let n = 0; n < 2; n++) await send('summary', { summary }, parent, readGrant.sessionId);
  assert.equal((await open()).elements[1].done, true);
  await complete(current, 'read');
  await complete(current, 'read');
  assert.equal((await cmd({ op: 'list', child })).items[0].done, 1);
  await sql`UPDATE smartqr_lesson_sessions SET expires_at=now()-interval '1 second' WHERE id=${current.sessionId}`;
  await assert.rejects(select(current, 'watch'));
  await assert.rejects(draft(0, { ...examples[0], elements: [] }));
  assert.deepEqual(menu(await scan()), menu(await open()));
  for (let i = 1; i < examples.length; i++) {
    if (i === 3) {
      const withHints = (hints) => ({
        ...examples[i],
        elements: examples[i].elements.map((e) => (e.type === 'quiz' ? { ...e, hints } : e)),
      });
      await assert.rejects(draft(i, withHints(['Try', ''])));
      await assert.rejects(draft(i, withHints(['', 'No hint on the right answer', ''])));
      await assert.rejects(draft(i, withHints(['x'.repeat(301), '', ''])));
      await draft(
        i,
        withHints(['Look at the sky. Is the ball that colour?', '', 'Compare the ball with the grass.']),
      );
    } else await draft(i, examples[i]);
    await publish(i);
  }
  const guided = await open(4);
  await assert.rejects(select(guided, 'quiz'));
  await select(guided, 'story');
  await complete(guided, 'story');
  assert.equal((await select(guided, 'read')).state, 'reading');
  const last = await open(5);
  assert.equal(last.elements.length, 3);
  await assert.rejects(select(last, 'quiz'));
  await run('disable', { ...(await ref(5)), reason });
  await assert.rejects(open(5));
  await assert.rejects(select(last, 'learn'));
  await run('lessonRestore', { ...(await ref(5)), reason, version: last.version });
  await publish(5);
  assert.equal((await open(5)).title, last.title);
  await sql`UPDATE school_feature_flags SET enabled=false`;
  await assert.rejects(scan());
  await assert.rejects(open());
  assert.equal((await cmd({ op: 'list', child })).items.length, 2);
  await sql`UPDATE school_feature_flags SET enabled=true`;
  await run('lessonTemplate', { ...(await ref(5)), name: 'Word practice', reason });
  const detail = await read(),
    template = detail.templates[0].id,
    revision = detail.pool.revision;
  const ids = pages.slice(-2).map((p) => p.id);
  await assert.rejects(run('lessonApply', { template, revision, ids: [ids[0], key()], reason }));
  await run('lessonApply', { template, revision, ids, reason });
  assert.ok((await read()).assignments.slice(-2).every((p) => p.draft.elements.length === 4));
  assert.equal((await cmd({ op: 'list', child })).items.length, 6);
  if (process.env.NEXY_MOBILE_PROOF === '1') {
    const { mobileProof } = await import('./support/nexyMobileProof.js');
    await mobileProof({ service, parent, payload: pages[4].payload, learning: true });
    assert.ok((await open(4)).elements.every((e) => e.done));
  }
  if (!process.env.NEXMAXX_ENGLISH_EXPORT) {
    // Exercise a real decoded symbol, the scoped SuperAdmin response and both learner entry points.
    const inspect = () =>
      service.run(
        'lookup',
        null,
        { payload: pages[0].payload, editor: true },
        { ...actor(), canPublish: true },
      );
    const before = await inspect();
    assert.equal(before.editor.canPublish, true);
    assert.equal(before.editor.detail.hasBookAccess, true);
    assert.equal(before.editor.detail.assignments.length, 1);
    assert.equal(before.editor.detail.assignments[0].id, pages[0].id);
    assert.equal(before.editor.detail.csv, undefined);
    assert.ok(!JSON.stringify(before).includes(pages[0].payload));
    assert.ok(!JSON.stringify(before).includes(pages[1].id));
    const original = await scanOriginal();
    const lesson = {
      ...examples[5],
      title: 'Updated from the book',
      layout: 'steps',
      elements: [
        {
          id: 'count',
          title: 'Count',
          type: 'text',
          icon: 'book',
          text: 'Name three round objects.',
          hidden: false,
        },
      ],
    };
    const body = { ...(await ref(0)), lesson, previewed: true, reason: 'SCAN-01' };
    const save = (b, who = { ...actor(), canPublish: true }) =>
      service.run('lessonSavePublish', pool.id, b, who);
    await assert.rejects(save(body, actor()), { code: 'NO_ACCESS' });
    await assert.rejects(save({ ...body, previewed: false }));
    await assert.rejects(save({ ...body, lesson: { ...lesson, elements: [] } }));
    assert.equal((await scanOriginal()).version, original.version);
    const publisher = { ...actor(), canPublish: true };
    const result = await save(body, publisher);
    assert.deepEqual(await save(body, publisher), result);
    await assert.rejects(save(body), { code: 'STALE_REVISION' });
    const live = await scanOriginal();
    assert.equal(live.title, lesson.title);
    assert.equal(live.version, result.version);
    assert.equal(live.layout, 'steps');
    assert.equal((await select(live, 'count')).data.text, lesson.elements[0].text);
    assert.equal((await open()).version, result.version);
    assert.equal((await inspect()).published_version, result.version);
    assert.equal((await read()).assignments[0].payload, pages[0].payload);
    await assert.rejects(select(original, 'read'));
    await draft(0, { ...lesson, title: 'Private draft' });
    assert.equal((await scanOriginal()).version, result.version);
    await run('disable', { ...(await ref(0)), reason });
    await assert.rejects(save({ ...body, ...(await ref(0)) }));
    await assert.rejects(scanOriginal());
    const fresh = await save({ ...body, ...(await ref(7)) });
    assert.equal((await scan(pages[7].payload)).version, fresh.version);
  }
  const dest = process.env.NEXMAXX_ENGLISH_EXPORT;
  if (real && dest) {
    const release = await run('export', { book_id, revision: (await read()).pool.revision, plain: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(join(dest, 'Class1-English-TEST.zip'), Buffer.from(release.archive, 'base64'), {
      flag: 'wx',
    });
    execFileSync('pg_dump', ['-Fc', '-f', join(dest, 'proof-registry.dump'), database], {
      env: { PATH: process.env.PATH, PGHOST: real, PGPORT: '55793', PGUSER: 'sims_test' },
    });
  }
});

test('English book lessons bind the reviewed unit text and reject missing or changed production sources', async () => {
  const { lessonReading } = await import('../services/media/lessonSchema.js');
  const s = readingSources[0];
  const p = {
    ...s,
    subject: 'eng',
    slot: 1,
    class_code: s.grade,
    anchor: s.placement_id,
    destination: 'LEARNING_ACTIVITY',
  };
  const [choice] = readingChoices({ ...p, grade: s.grade }, p);
  const e = {
    ...s,
    printed: s.text,
    selection: {
      anchor: s.anchor,
      sourceHash: choice.sourceHash,
      from: 0,
      to: s.units.length,
      reviewed: true,
      excerpt: s.text,
    },
  };
  assert.equal((await lessonReading(e, p, env)).mode, s.mode);
  await assert.rejects(lessonReading({ ...e, printed: s.text + '!' }, p, env), { code: 'READING_DRIFT' });
  await assert.rejects(lessonReading({ ...e, selection: undefined }, p, { SMARTQR_ENV: 'production' }), {
    code: 'READING_SOURCE_REQUIRED',
  });
  await assert.rejects(lessonReading(e, p, { SMARTQR_ENV: 'production' }), { code: 'READING_DRIFT' });
});

// Replay a trusted, locally generated synthetic export inside the disposable
// PostgreSQL runner. Never point the test process at a deployed database.
if (real && process.env.NEXMAXX_ENGLISH_REPLAY)
  test('Restored proof registry resolves all 100 delivered PNGs and matches the workbook and library', async (t) => {
    const dir = process.env.NEXMAXX_ENGLISH_REPLAY;
    const archive = join(dir, 'Class1-English-TEST.zip');
    const database = 'replay_' + Date.now();
    const pg = { env: { PATH: process.env.PATH, PGHOST: real, PGPORT: '55793', PGUSER: 'sims_test' } };
    execFileSync('createdb', [database], pg);
    execFileSync('pg_restore', ['--exit-on-error', '-d', database, join(dir, 'proof-registry.dump')], pg);
    const sql = postgres({
      path: real + '/.s.PGSQL.55793',
      database,
      user: 'sims_test',
      ssl: false,
      prepare: false,
      onnotice: () => {},
    });
    t.after(() => sql.end());
    const file = (name) => execFileSync('unzip', ['-p', archive, name]);
    const manifest = checkManifest(JSON.parse(file('manifest.json')));
    assert.equal(manifest.environment, 'proof');
    assert.equal(manifest.assignments.length, 100);
    const [release] = await sql`SELECT manifest_hash FROM smartqr_releases WHERE id=${manifest.manifest_id}`;
    assert.equal(printHash(file('manifest.json')), release.manifest_hash);
    const sheet = XLSX.read(file('English-management.xlsx'), { type: 'buffer' }).Sheets.English;
    const [u] = await sql`SELECT sp.student_id,cs.class_id,person_id FROM student_parents sp
   JOIN student_enrollments en ON sp.student_id=en.student_id JOIN class_sections cs ON en.class_section_id=cs.id
   JOIN users u ON u.id=${legacySchoolUserId} WHERE sp.school_id=1`;
    const parent = {
      ...user,
      roles: ['parent'],
      learnerId: u.student_id,
      classId: u.class_id,
      person_id: u.person_id,
    };
    const service = createSmartQrService(sql, {
      env: { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) },
      persistProgress,
      testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)),
    });
    async function send(action, data) {
      const d = { action, installation: 'c'.repeat(64), platform: 'android' };
      const c = await service.challenge(d, parent),
        req = { challenge_id: c.id, request_id: key(), ...data };
      return service.act(
        action,
        { ...req, evidence: { test: printHash(canonical({ ...d, ...c }, req)) } },
        parent,
      );
    }
    const child = parent.learnerId;
    const { items } = await send('lesson', { command: { op: 'list', child } });
    const sharp = (await import('sharp')).default,
      decode = (await import('jsqr')).default;
    let ready = 0;
    for (const [i, a] of manifest.assignments.entries()) {
      const png = file('PNG/QR-' + String(a.slot).padStart(3, '0') + '.png');
      const { data, info } = await sharp(png)
        .resize(364)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const payload = decode(new Uint8ClampedArray(data), info.width, info.height)?.data;
      assert.ok(payload && payload === a.payload && payload === sheet['N' + (i + 2)].v);
      const g = await send('scan', { payload, lesson: 1, reader: { version: 1, child } });
      if (a.media_state === 'pending') {
        assert.equal(g.state, 'pending');
        continue;
      }
      ready++;
      const row = items.find((x) => x.placement === g.placement);
      assert.equal(row.title, g.title);
      const lib = await send('lesson', { command: { op: 'open', placement: g.placement, child } });
      assert.deepEqual(lib.elements, g.elements);
      assert.equal(lib.version, g.version);
    }
    assert.equal(ready, 6);
    assert.equal(items.length, ready);
    if (process.env.NEXMAXX_SUBJECT_PROOF === '1') {
      await sql.unsafe(fs.readFileSync('migrations/20261227_smartqr_subjects.sql', 'utf8'));
      const { subjectProof } = await import('./support/subjectProof.js');
      const saved = await subjectProof({
        sql,
        service,
        parent,
        actor,
        original: manifest,
        exportTo: process.env.NEXMAXX_SUBJECT_OUT,
        database,
        pg,
      });
      assert.equal(saved.length, 8000);
      console.info(
        'All 80 class and subject pools verified with 100 fixed values each. All 100 original English values preserved.',
      );
    }
  });

if (real && process.env.NEXMAXX_SUBJECT_REPLAY)
  test('Textbook agent inventory restores 8,000 issued values and opens Maths and EVS in SchoolIMS', async (t) => {
    const dir = process.env.NEXMAXX_SUBJECT_REPLAY;
    const database = 'subjects_' + Date.now(),
      pg = { env: { PATH: process.env.PATH, PGHOST: real, PGPORT: '55793', PGUSER: 'sims_test' } };
    execFileSync('createdb', [database], pg);
    execFileSync('pg_restore', ['--exit-on-error', '-d', database, join(dir, 'proof-registry.dump')], pg);
    const sql = postgres({
      path: real + '/.s.PGSQL.55793',
      database,
      user: 'sims_test',
      ssl: false,
      prepare: false,
      onnotice: () => {},
    });
    t.after(() => sql.end());
    // Upgrade a disposable copy of the issued proof before comparing all fixed values.
    const [schema] = await sql`SELECT 1 FROM information_schema.columns WHERE table_schema='public'
      AND table_name='smartqr_placements' AND column_name='scanner_origin'`;
    if (!schema) await sql.unsafe(fs.readFileSync('migrations/20261228_smartqr_expand.sql', 'utf8'));
    const { environment, edition, values } = JSON.parse(
      fs.readFileSync(join(dir, 'Textbook-agent', 'values.json'), 'utf8'),
    );
    assert.equal(environment, 'proof');
    const rows =
      await sql`SELECT p.grade,p.subject,s.ordinal,s.payload FROM smartqr_slots s JOIN smartqr_pools p ON s.pool_id=p.id WHERE p.edition=${edition} AND p.environment='proof'`;
    const issued = new Map(rows.map((r) => [[r.grade, r.subject, r.ordinal].join('/'), r.payload]));
    assert.equal(issued.size, 8000);
    for (const v of values) {
      const k = [v.class_code, v.subject_code, Number(v.slot)].join('/');
      assert.ok(issued.has(k) && issued.get(k) === v.payload);
      issued.delete(k);
    }
    assert.equal(issued.size, 0);
    const [scope] = await sql`SELECT en.student_id,cs.class_id,u.person_id FROM student_enrollments en
   JOIN class_sections cs ON en.class_section_id=cs.id JOIN users u ON u.id=${legacySchoolUserId} WHERE en.school_id=1`;
    const parent = {
      ...user,
      roles: ['parent'],
      learnerId: scope.student_id,
      classId: scope.class_id,
      person_id: scope.person_id,
    };
    const service = createSmartQrService(sql, {
      env: { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'a'.repeat(64) },
      persistProgress,
      testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)),
    });
    const row = values.find((v) => v.class_code === '1' && v.subject_code === 'math' && v.slot === '001');
    const image = await QRCode.toString(row.payload, { type: 'svg', margin: 4, errorCorrectionLevel: 'H' });
    const payload = await decodeArtifact(image, 410);
    assert.equal(payload, row.payload);
    const { mobileProof } = await import('./support/nexyMobileProof.js');
    await mobileProof({ service, parent, payload, learning: 'subjects' });
    const completed = await sql`SELECT p.subject,count(*)::int AS n FROM smartqr_lesson_progress l
 JOIN smartqr_placements p ON p.id=l.placement_id AND p.published_version=l.version
 WHERE p.subject IN ('math','evs') AND l.learner_id=${scope.student_id} GROUP BY p.subject ORDER BY p.subject`;
    assert.deepEqual(
      completed.map((r) => [r.subject, r.n]),
      [
        ['evs', 2],
        ['math', 1],
      ],
    );
  });

test('same printed QR expands from a standalone video or reading only after review, without changing access', async (t) => {
  const { db, sql } = await setup(t, 'expand_' + Date.now());
  const parent = await enableReading(db);
  const config = { ...env, MEDIA_SOURCE_ENCRYPTION_KEY: 'b'.repeat(64) };
  const service = createSmartQrService(sql, {
    env: config,
    persistProgress,
    testVerify: async (_tx, _c, body, e) => assert.equal(e.test, printHash(body)),
  });
  const reviewer = { internal_id: key(), schoolId: 1, authHash: 'f'.repeat(64), roles: ['teacher'] };
  await sql`INSERT INTO users(id) VALUES(${reviewer.internal_id})`;
  await sql`INSERT INTO smartqr_reviewers VALUES(${reviewer.internal_id},1)`;
  const send = async (action, fields, who = reviewer, sid) => {
    const device = { action, installation: 'c'.repeat(64), platform: 'android' };
    const c = await service.challenge(device, who);
    const b = { ...fields, challenge_id: c.id, request_id: key() };
    return service.act(
      action,
      { ...b, evidence: { test: printHash(canonical({ ...c, ...device }, b, sid)) } },
      who,
      sid,
    );
  };
  const play = async (v) => {
    const event = (event, n) =>
      send(
        'progress',
        { event: { eventId: key(), event, positionSeconds: n, watchedSeconds: n, durationSeconds: 10 } },
        reviewer,
        v.sessionId,
      );
    await event('playback_started', 0);
    await sql`UPDATE media_playback_sessions SET last_seen_at=now()-interval '15 seconds',playback_started_at=now()-interval '15 seconds' WHERE id=${v.sessionId}`;
    await event('playback_completed', 10);
  };
  const { id: pool } = await service.run('create', null, { ...create, subject: 'eng', grade: '1' }, actor());
  const run = (op, data, who = actor()) => service.run(op, pool, data, who);
  const { book_id, chapter_id, placement_id } = readingSources[0];
  await run('register', { book_id, chapter_id, revision: 1 });
  await run('entitlement', { book_id, school_id: 1, class_id: user.classId, enabled: true, revision: 2 });
  const lookup = (payload) => service.run('lookup', null, { payload }, actor());
  const [slot] = await sql`SELECT payload FROM smartqr_slots WHERE pool_id=${pool} AND ordinal=1`;
  config.SMARTQR_ISSUANCE = 'disabled';
  const found = await lookup(slot.payload);
  assert.equal(found.pool_id, pool);
  assert.equal(found.placement, null);
  const empty = await service.run('lookup', null, { payload: slot.payload, editor: true }, actor());
  assert.equal(empty.editor.canPublish, false);
  assert.equal(empty.editor.detail.hasBookAccess, false);
  assert.equal(empty.editor.detail.assignments.length, 0);
  assert.equal(empty.editor.detail.books.length, 1);
  assert.equal(empty.editor.issuanceEnabled, false);
  assert.equal(found.slot, 1);
  assert(!JSON.stringify(found).includes(slot.payload));
  await assert.rejects(lookup(slot.payload.replace('SIMS1T-', 'SIMS1P-')), { code: 'QR_NOT_FOUND' });
  await assert.rejects(lookup(slot.payload + ' '));
  config.SMARTQR_ISSUANCE = 'enabled';
  await run('claim', {
    placements: ['watch', placement_id, 'library'].map((anchor, i) => ({
      placement_id: anchor,
      book_id,
      chapter_id,
      title: 'Page ' + i,
      page: i + 1,
    })),
  });
  const read = () => service.list(actor(), pool);
  const row = async (i) => (await read()).assignments[i];
  const editor = actor(key());
  await sql`INSERT INTO internal_users(id,status,role) VALUES(${editor.actorId},'ACTIVE','EDITOR')`;
  await assert.rejects(service.run('lookup', null, slot, editor), { code: 'NO_ACCESS' });
  for (const i of [0, 1]) {
    const { id, payload, readingSources } = await row(i);
    const learner = i ? parent : user;
    const ref = async () => ({ id, revision: (await row(i)).revision });
    const decision = async () => ({ ...(await ref()), reason: 'EXPAND-1' });
    const review = async () =>
      run('review', { ...(await ref()), reviewer: reviewer.internal_id, school_id: 1 });
    const scan = (who = learner) =>
      send('scan', { payload, reader: { version: 1, child: user.learnerId }, lesson: 1 }, who);
    if (!i) {
      await run('propose', { ...(await ref()), url: 'https://youtu.be/M7lc1UVf-VE' });
      const draft = (await row(i)).draft;
      const pending = (await row(i)).expansion;
      assert.equal(pending.elements[0].media.source_id, draft.source_id);
      await run('lessonDraft', { ...(await decision()), expand: true, lesson: pending });
      await run('lessonCancelExpansion', await decision());
      assert.deepEqual((await row(i)).draft, draft);
      const v = await send('scan', { payload: (await review()).token });
      await play(v);
      await send('review', {}, reviewer, v.sessionId);
      await run('publish', await decision());
    } else {
      const [s] = readingSources;
      await run('readingDraft', {
        ...(await ref()),
        selection: {
          anchor: s.anchor,
          sourceHash: s.sourceHash,
          from: 0,
          to: s.units.length,
          excerpt: s.text,
          reviewed: true,
        },
      });
      await run('readingApprove', await decision(), actor(secondAuthorId));
      await run('readingPublish', await decision());
    }
    const original = await scan();
    const { expansion, version, destination } = await row(i);
    assert.equal(expansion.elements[0].type, i ? 'reading' : 'video');
    const lesson = {
      ...expansion,
      elements: [
        ...expansion.elements,
        { id: 'next', type: 'text', title: 'Explain', text: 'Tell a friend.', icon: 'book', hidden: false },
      ],
    };
    const body = { ...(await decision()), lesson };
    await assert.rejects(
      run('lessonSavePublish', { ...body, previewed: true }, { ...actor(), canPublish: true }),
      { code: 'LESSON_INVALID' },
    );
    await assert.rejects(run('lessonDraft', body), { code: 'LESSON_INVALID' });
    await assert.rejects(run('lessonDraft', { ...body, expand: true }, editor), { code: 'NO_ACCESS' });
    const caller = actor();
    const saved = await run('lessonDraft', { ...body, expand: true }, caller);
    assert.deepEqual(await run('lessonDraft', { ...body, expand: true }, caller), saved);
    await assert.rejects(run('lessonDraft', { ...body, expand: true }), { code: 'STALE_REVISION' });
    await assert.rejects(run('lessonPublish', await decision()), { code: 'REVIEW_REQUIRED' });
    await assert.rejects(run('lessonTemplate', { ...(await decision()), name: 'unsafe' }));
    await assert.rejects(run('publish', await decision()));
    await assert.rejects(sql`UPDATE smartqr_placements SET destination='LEARNING_ACTIVITY' WHERE id=${id}`);
    await assert.rejects(
      sql`UPDATE smartqr_placements SET published_version=(draft->>'version')::integer WHERE id=${id}`,
    );
    assert.equal((await scan()).version, version);
    assert.equal((await scan()).state, original.state);
    const stale = await review();
    await run('lessonCancelExpansion', await decision());
    assert.equal((await row(i)).draft, null);
    await assert.rejects(send('scan', { payload: stale.token, lesson: 1 }));
    await run('lessonDraft', { ...(await decision()), expand: true, lesson });
    await run('lessonDraft', { ...(await decision()), lesson: { ...lesson, layout: 'steps' } });
    const ticket = await review();
    const grant = await send('scan', { payload: ticket.token, lesson: 1 });
    const cmd = (op, element, who = reviewer, s = grant) =>
      send('lesson', { command: { op, sessionId: s.sessionId, ...(element ? { element } : {}) } }, who);
    await assert.rejects(cmd('approve'));
    await assert.rejects(cmd('select', 'next'));
    const a = await cmd('select', 'original');
    if (i) {
      assert.deepEqual(a.units, original.units);
      await cmd('complete', 'original');
    } else {
      assert.equal(a.source, original.source);
      await play(a);
    }
    await cmd('select', 'next');
    await cmd('complete', 'next');
    await cmd('approve');
    assert.ok((await read()).history.some((h) => h.action === 'lessonApproved' && h.change.id === id));
    await run('lessonPublish', await decision());
    assert.equal((await row(i)).scannerOrigin, destination);
    assert.equal((await row(i)).payload, payload);
    assert.equal((await lookup(payload)).placement, id);
    await assert.rejects(
      sql`UPDATE smartqr_placements SET access_policy='schoolims_scan_and_library',scanner_origin=NULL WHERE id=${id}`,
    );
    await assert.rejects(send('scan', { payload, reader: { version: 1, child: user.learnerId } }, learner), {
      code: 'UPDATE_REQUIRED',
    });
    const live = await scan();
    assert.equal(live.state, 'lesson');
    assert.deepEqual(
      live.elements.map((e) => e.id),
      ['original', 'next'],
    );
    assert.equal((await cmd('select', 'original', learner, live)).state, original.state);
    if (!i) {
      await assert.rejects(scan(parent));
      const other = await row(2);
      await assert.rejects(
        run('lessonDraft', { id: other.id, revision: other.revision, reason: 'COPY', lesson }),
        { code: 'LESSON_INVALID' },
      );
    }
    await assert.rejects(
      send('lesson', { command: { op: 'open', placement: id, child: user.learnerId } }, parent),
    );
    assert.equal(
      (await send('lesson', { command: { op: 'list', child: user.learnerId } }, parent)).items.length,
      0,
    );
    await assert.rejects(run('lessonTemplate', { ...(await decision()), name: 'private' }));
    await run('lessonRestore', { ...(await decision()), version: live.version });
    assert.equal((await scan()).version, live.version);
    await run('disable', await decision());
    await assert.rejects(scan());
    await assert.rejects(cmd('select', 'original', learner, live));
  }
});
