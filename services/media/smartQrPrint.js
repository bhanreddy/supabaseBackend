import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import Ajv from 'ajv';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { ZipArchive } from 'archiver';
import { brandedArtifact, qrPng } from './qrArtifact.js';
import { addLearningFiles } from './lessonPrint.js';
import { LESSON, visible } from './lessonSchema.js';
import { fail } from './contracts.js';

export const smartCode = z
  .string()
  .length(15)
  .regex(/^NX-[TP]-[A-HJ-NP-Z2-9]{10}$/);
export const printHash = (value) => createHash('sha256').update(value).digest('hex');
export const prefixes = Object.freeze({ proof: 'SIMS1T-', production: 'SIMS1P-', staging: 'SIMS1S-' });
export function validPayload(raw, environment) {
  return (
    typeof raw === 'string' &&
    raw.length === 39 &&
    Buffer.byteLength(raw) === 39 &&
    Object.hasOwn(prefixes, environment) &&
    raw.startsWith(prefixes[environment]) &&
    /^[0-9A-F]{32}$/.test(raw.slice(7))
  );
}
const schema = JSON.parse(readFileSync(new URL('./contract/manifest.schema.json', import.meta.url)));
const validate = new Ajv().compile(schema);
const blocked = () => fail(409, 'PRINT_BLOCKED', 'Release, evidence or registry mismatch. Do not print.');
export function checkManifest(m) {
  if (!validate(m)) throw blocked();
  const a = m.assignments;
  if (
    a.some(
      (r) => !validPayload(r.payload, m.environment) || r.slot > m.capacity || r.book_id !== a[0].book_id,
    ) ||
    ['placement_id', 'slot', 'payload'].some((k) => new Set(a.map((r) => r[k])).size !== a.length)
  )
    throw blocked();
  return m;
}
export async function sheet(m, plain = false) {
  checkManifest(m);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const svg = [],
    png = [];
  for (const row of m.assignments) {
    const art = await brandedArtifact(row.payload, { variant: 'minimal', accent: 'graphite' }, plain, true);
    const side = (44 * 72) / 25.4;
    const page = pdf.addPage([side, side + 17]);
    png.push(await qrPng(art.artifact, 1040));
    page.drawImage(await pdf.embedPng(png.at(-1)), {
      x: 0,
      y: 17,
      width: side,
      height: side,
    });
    page.drawText(
      m.environment === 'production' ? 'Scan in the SchoolIMS app' : 'TEST ONLY   /   SchoolIMS',
      { x: 10, y: 6, size: 8, font },
    );
    svg.push(art.svg.replace('<svg ', '<svg width="44mm" height="44mm" '));
  }
  return { pdf: Buffer.from(await pdf.save()), svg, png };
}
// Keep the 2.0 manifest and symbol bytes independent of the authorised destination.
export function destinationMap(manifest, rows) {
  checkManifest(manifest);
  const placements = {};
  if (rows.length !== manifest.assignments.length) throw blocked();
  for (const [index, item] of manifest.assignments.entries()) {
    const row = rows[index];
    if (
      row.pool_id !== manifest.pool_id ||
      row.anchor !== item.placement_id ||
      row.slot !== item.slot ||
      row.code !== item.payload ||
      row.chapter_id !== item.chapter_id ||
      row.book_id !== item.book_id ||
      ![null, 'VIDEO_LESSON', 'ENGLISH_FLUENCY', LESSON].includes(row.destination)
    )
      throw blocked();
    placements[item.placement_id] = {
      kind: row.destination ?? 'VIDEO_LESSON',
      version: row.published_version,
      ...(row.destination === LESSON
        ? {
            access_policy: row.access_policy,
            title: row.lesson?.title || item.title,
            activities: row.lesson ? visible(row.lesson).map(({ type, title }) => ({ type, title })) : [],
            print: row.lesson?.print,
          }
        : {}),
    };
  }
  return {
    schema_version: '1.0',
    manifest_id: manifest.manifest_id,
    registry_revision: manifest.registry_revision,
    placements,
  };
}
export async function renderRelease(tx, pool, rows, plain, actor) {
  const production = pool.environment === 'production';
  if (
    !rows.length ||
    rows.length > 500 ||
    rows.some((p) => production && (!Number(p.page) || p.status === 'DISABLED'))
  )
    throw blocked();
  const id = randomUUID();
  const m = checkManifest({
    schema_version: '2.0',
    environment: pool.environment,
    manifest_id: id,
    registry_revision: pool.revision,
    pool_id: pool.id,
    capacity: pool.capacity,
    assignments: rows.map((p) => ({
      placement_id: p.anchor,
      book_id: p.book_id,
      chapter_id: p.chapter_id,
      slot: p.slot,
      title: p.topic,
      page: Number(p.page) || null,
      print_state: production ? 'approved' : 'proof',
      media_state: p.status === 'DISABLED' ? 'disabled' : p.published_version ? 'published' : 'pending',
      payload: p.code,
    })),
    access_policy: 'schoolims_scanner_only',
  });
  const manifest = JSON.stringify(m, null, 2) + '\n';
  const { pdf, svg, png } = await sheet(m, plain);
  const result = { release_id: id, manifest_hash: printHash(manifest), pdf_hash: printHash(pdf) };
  const map = m.assignments.map(({ placement_id, page, slot }) => ({ placement_id, page, slot }));
  await tx`INSERT INTO smartqr_releases(id,pool_id,book_id,revision,manifest,manifest_hash,pdf_hash,template,page_map,actor_id)
 VALUES(${id},${pool.id},${rows[0].book_id},${pool.revision},${manifest},${result.manifest_hash},${result.pdf_hash},${plain ? 'plain-2' : 'brand-2'},${tx.json(map)},${actor})`;
  const zip = new ZipArchive(),
    chunks = [];
  const done = new Promise((resolve, reject) => {
    zip.on('data', (c) => chunks.push(c));
    zip.once('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    zip.once('error', reject);
  });
  zip.append(manifest, { name: 'manifest.json' });
  const learning = rows.some((r) => r.destination === LESSON);
  if (learning) await addLearningFiles(zip, m, rows, svg, png);
  if (learning || rows.some((row) => row.destination === 'ENGLISH_FLUENCY')) {
    zip.append(JSON.stringify(destinationMap(m, rows), null, 2), { name: 'destinations.v1.json' });
  }
  zip.append(pdf, { name: 'symbols.pdf' });
  svg.forEach((s, i) => zip.append(s, { name: 'slot-' + m.assignments[i].slot + '.svg' }));
  await zip.finalize();
  return { ...result, archive: await done };
}
export async function reconcile(tx, pool, r, b, actor) {
  if (
    r.revision !== pool.revision ||
    printHash(r.manifest) !== b.manifest_hash ||
    r.manifest_hash !== b.manifest_hash ||
    r.pdf_hash !== b.pdf_hash
  )
    throw blocked();
  const m = checkManifest(JSON.parse(r.manifest));
  if (
    m.environment !== pool.environment ||
    m.pool_id !== pool.id ||
    m.manifest_id !== r.id ||
    m.assignments[0].book_id !== r.book_id
  )
    throw blocked();
  const rows =
    await tx`SELECT p.* FROM smartqr_placements p WHERE pool_id=${pool.id} AND book_id=${r.book_id} AND slot IS NOT NULL ORDER BY slot`;
  if (
    rows.length !== m.assignments.length ||
    rows.some((p, i) => {
      const a = m.assignments[i];
      return (
        p.code !== a.payload ||
        p.anchor !== a.placement_id ||
        p.chapter_id !== a.chapter_id ||
        p.slot !== a.slot ||
        (Number(p.page) || null) !== a.page
      );
    })
  )
    throw blocked();
  if (b.print_date) {
    if (pool.environment !== 'production' || actor === r.actor_id || !process.env.SMARTQR_QA_PUBLIC_KEY)
      throw blocked();
    const { signature, ...evidence } = b;
    const qaKey = createPublicKey(process.env.SMARTQR_QA_PUBLIC_KEY);
    const pending = new Set(
      m.assignments.filter((a) => a.media_state === 'pending').map((a) => a.placement_id),
    );
    if (
      qaKey.asymmetricKeyType !== 'ed25519' ||
      b.pending.length !== pending.size ||
      b.pending.some((e) => !pending.delete(e.placement_id))
    )
      throw blocked();
    if (!verify(null, Buffer.from(JSON.stringify(evidence)), qaKey, Buffer.from(signature, 'base64')))
      throw blocked();
    for (const a of m.assignments) {
      if (!a.page || a.print_state !== 'approved' || a.media_state === 'disabled') throw blocked();
      if (
        a.media_state === 'pending' &&
        !b.pending.some((e) => e.placement_id === a.placement_id && e.due >= b.print_date)
      )
        throw blocked();
    }
    await tx`INSERT INTO smartqr_approvals(release_id,approver,test_evidence,print_date) VALUES(${r.id},${actor},${tx.json(evidence)},${b.print_date})`;
  }
  const [approval] = await tx`SELECT print_date, test_evidence->>'final_pdf_hash' AS final_pdf_hash
    FROM smartqr_approvals WHERE release_id=${r.id}`;
  if (
    approval &&
    (pool.environment !== 'production' || !b.final_pdf_hash || b.final_pdf_hash !== approval.final_pdf_hash)
  )
    throw blocked();
  if (!approval && b.final_pdf_hash) throw blocked();
  return { matches: true, approved: !!approval, print_date: approval?.print_date };
}
