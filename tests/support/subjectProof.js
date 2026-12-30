import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import XLSX from 'xlsx';
import { lessonSchema } from '../../services/media/lessonSchema.js';
import { canonical } from '../../services/media/smartQrPlayback.js';
import { printHash, validPayload } from '../../services/media/smartQrPrint.js';

const key = () => crypto.randomUUID();
const archiveEntry = (zip, name) =>
  XLSX.CFB.read(Buffer.from(zip, 'base64'), { type: 'buffer' }).FileIndex.find((f) => f.name === name)
    .content;
const records = (batch) => JSON.parse(archiveEntry(batch.archive, 'values.json')).values;

export async function subjectProof({ sql, service, parent, actor, original, exportTo, database, pg }) {
  const run = (op, id, b) => service.run(op, id, b, actor());
  const plan = () => run('provision', null, { edition: 'v1' });
  const initial = await plan();
  assert.equal(initial.added, 7900);
  await run('provision', null, { edition: 'v1', snapshot: initial.snapshot });
  const { pools } = await service.list(actor());
  const books = async () => run('workbooks', null, { edition: 'v1', snapshot: (await plan()).snapshot });
  const first = records(await books());
  assert.equal(first.length, 8000);
  assert.equal(new Set(first.map((r) => r.payload)).size, 8000);
  assert.equal(first.filter((r) => r.subject_code === 'math').length, 800);
  assert.deepEqual(
    first.filter((r) => r.subject_code === 'eng' && r.class_code === '1').map((r) => r.payload),
    original.assignments.map((a) => a.payload),
  );
  assert.ok(first.every((r) => validPayload(r.payload, 'proof')));
  const [staff] = await sql`SELECT user_id FROM smartqr_reviewers WHERE enabled AND school_id=1 LIMIT 1`;
  const reviewer = { internal_id: staff.user_id, schoolId: 1, roles: ['teacher'], authHash: 'd'.repeat(64) };
  const child = parent.learnerId;
  const send = async (action, data, who = parent) => {
    const device = { action, installation: 'b'.repeat(64), platform: 'android' };
    const t = await service.challenge(device, who);
    const body = { challenge_id: t.id, request_id: key(), ...data };
    return service.act(
      action,
      { ...body, evidence: { test: printHash(canonical({ ...device, ...t }, body)) } },
      who,
    );
  };
  const command = (q, u) => send('lesson', { command: q }, u);
  const scan = (payload) => send('scan', { payload, reader: { child, version: 1 }, lesson: 1 });
  for (const p of pools) {
    const bucket = first.filter((r) => r.subject_code === p.subjectCode && r.class_code === p.gradeCode);
    assert.equal(bucket.length, 100);
    assert.ok(bucket.every((r, i) => r.slot === String(i + 1).padStart(3, '0')));
    if (p.gradeCode !== '1' || p.subjectCode === 'eng') continue;
    const read = () => service.list(actor(), p.id);
    const book_id = 'class-1-' + p.subjectCode + '-dev',
      chapter_id = 'samples';
    const change = async (op, b) => run(op, p.id, { revision: (await read()).pool.revision, ...b });
    await change('register', { book_id, chapter_id });
    const bind = { book_id, chapter_id, first: 1, last: 1 };
    await change('lessonBind', bind);
    await assert.rejects(change('lessonBind', { ...bind, last: 2 }), { code: 'SLOT_ASSIGNED' });
    const { starters, assignments } = await read();
    assert.equal(assignments.length, 1);
    const [page] = assignments;
    assert.equal(page.payload, bucket[0].payload);
    await assert.rejects(scan(page.payload));
    await change('entitlement', { book_id, enabled: true, class_id: parent.classId, school_id: 1 });
    const elements = p.subjectCode === 'math' ? [starters[0]] : starters;
    const title = p.subjectLabel + ' practice';
    const lesson = lessonSchema.parse({
      schema: 1,
      title,
      instruction: 'Choose an activity.',
      first: null,
      accent: 'ink',
      background: 'sky',
      typography: 'rounded',
      layout: 'cards',
      print: { style: 'illustrated', caption: title, cue: 'Open Scan Book in SchoolIMS' },
      elements,
    });
    const reason = 'TEST-001',
      id = page.id;
    const draft = await run('lessonDraft', p.id, { id, revision: page.revision, reason, lesson });
    const ref = { id, revision: draft.version };
    const { token } = await run('review', p.id, { ...ref, school_id: 1, reviewer: staff.user_id });
    const staffMenu = await send('scan', { payload: token, lesson: 1 }, reviewer);
    const sessionId = staffMenu.sessionId;
    for (const e of elements) {
      const { data } = await command({ op: 'select', sessionId, element: e.id }, reviewer);
      const complete = (answer) => command({ op: 'complete', sessionId, element: e.id, answer }, reviewer);
      assert.equal(data.type, e.type);
      assert.ok(!data.steps && !data.answers && data.answer === undefined);
      if (e.type === 'sequence' || e.type === 'match') {
        const order = (e.steps || e.answers).map((x) => data.options.indexOf(x));
        assert.equal((await complete(order.slice().reverse())).correct, false);
        assert.equal((await complete(order)).correct, true);
      } else assert.equal((await complete(e.answer)).correct, true);
    }
    await command({ op: 'approve', sessionId }, reviewer);
    await run('lessonPublish', p.id, { ...ref, reason });
    const menu = await scan(bucket[0].payload);
    const opened = await command({ op: 'open', child, placement: page.id });
    assert.equal(menu.subject, p.subjectCode);
    assert.deepEqual(menu.elements, opened.elements);
    if (p.subjectCode === 'math') {
      const model = await command({ op: 'select', sessionId: menu.sessionId, element: elements[0].id });
      assert.equal(model.data.mode, 'addition');
      assert.equal(model.data.a + model.data.b, 5);
      const proof = await change('export', { book_id, plain: true });
      assert.ok(archiveEntry(proof.archive, 'Maths-management.xlsx').length > 100);
    }
  }
  const list = await command({ op: 'list', child });
  assert.equal(new Set(list.items.map((r) => r.subject)).size, 10);
  const final = await books();
  const saved = records(final);
  assert.deepEqual(
    saved.map((r) => r.payload),
    first.map((r) => r.payload),
  );
  assert.equal(saved.filter((r) => r.state === 'assigned').length, 109);
  assert.equal((await plan()).added, 0);
  if (exportTo) {
    fs.mkdirSync(exportTo, { recursive: true });
    fs.writeFileSync(join(exportTo, 'SmartQR-Primary-TEST.zip'), Buffer.from(final.archive, 'base64'), {
      flag: 'wx',
    });
    execFileSync('pg_dump', ['-Fc', '-f', join(exportTo, 'proof-registry.dump'), database], pg);
  }
  return saved;
}
