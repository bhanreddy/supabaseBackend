import { lessonSchema } from './lessonSchema.js';
import { selection } from '../fluency/readingContent.js';
import { z } from 'zod';
import { parse } from 'csv-parse/sync';
import { fail } from './contracts.js';
import { gradeCode, subjectCode } from '../curriculum/primaryCatalog.js';

export const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const title = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[^\x00-\x1F]+$/);
const positive = z.number().int().positive().max(2147483647);
const page = positive.nullable();
const item = z.strictObject({
  placement_id: name,
  book_id: name,
  chapter_id: name,
  concept_id: name.optional(),
  title,
  page,
});
const book = z.strictObject({ book_id: name });
const rev = z.strictObject({ revision: positive });
const placement = rev.extend({ id: z.uuid() });
const decision = placement.extend({ reason: name });
const rows = z.array(item).min(1).max(500);
const columns = ['placement_id', 'book_id', 'chapter_id', 'concept_id', 'title', 'page'];
export function csvRows(csv) {
  try {
    const [header, ...lines] = parse(csv, { bom: true, skip_empty_lines: true, trim: true });
    if (JSON.stringify(header) !== JSON.stringify(columns)) throw Error();
    return rows.parse(
      lines.map(([placement_id, book_id, chapter_id, concept_id, title, p]) => ({
        placement_id,
        book_id,
        chapter_id,
        concept_id: concept_id || placement_id,
        title,
        page: p === '' ? null : /^[1-9]\d*$/.test(p) ? Number(p) : NaN,
      })),
    );
  } catch {
    throw fail(422, 'INVALID_CSV', 'Use the exact template with single-line fields and valid page numbers.');
  }
}
export function spreadsheet(list) {
  const cell = (v) =>
    '"' +
    String(v ?? '')
      .replace(/^(\s*[=+\-@])/, "'$1")
      .replaceAll('"', '""') +
    '"';
  return (
    columns.join(',') +
    '\r\n' +
    list.map((r) => columns.map((k) => cell(r[k])).join(',')).join('\r\n') +
    '\r\n'
  );
}
const candidate = placement.extend({
  language: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
    .default('en'),
  start: z.number().int().min(0).max(86399).default(0),
});
const edition = name.transform((x) => x.toLowerCase());
export const collectionActions = new Set(['create', 'provision', 'workbooks', 'lookup']);
export const schemas = {
  lookup: z.strictObject({
    editor: z.literal(true).optional(),
    payload: z
      .string()
      .length(39)
      .regex(/^SIMS1[PST]-[0-9A-F]{32}$/),
  }),
  provision: z.strictObject({ edition, snapshot: hash.optional() }),
  workbooks: z.strictObject({ edition, snapshot: hash }),
  create: z.strictObject({
    grade: z.string().trim().min(1).max(100).transform(gradeCode).pipe(name),
    subject: z.string().trim().min(1).max(100).transform(subjectCode).pipe(name),
    edition,
    capacity: positive,
  }),
  capacity: rev.extend({ capacity: positive, frozen: z.boolean() }),
  workbook: rev.extend({ first: positive.default(1) }),
  importExcel: rev.extend({
    workbook: z.string().min(4).max(1398104).base64(),
    book_id: name.optional(),
    chapter_id: name.optional(),
    snapshot: hash.optional(),
  }),
  lessonBind: rev
    .extend({ book_id: name, chapter_id: name, first: positive, last: positive })
    .refine((b) => b.first <= b.last && b.last - b.first < 100),
  assignExcel: rev.extend({
    learning: z.literal(true).optional(),
    book_id: name,
    chapter_id: name,
    rows: z
      .array(
        z.strictObject({
          slot: positive,
          payload: z
            .string()
            .length(39)
            .regex(/^SIMS1[PST]-[0-9A-F]{32}$/),
          title,
          page,
        }),
      )
      .min(1)
      .max(500),
  }),
  register: rev.extend({ book_id: name, chapter_id: name }),
  grant: rev.extend({ book_id: name, actor_id: z.uuid(), enabled: z.boolean() }),
  entitlement: rev.extend({ book_id: name, school_id: positive, class_id: z.uuid(), enabled: z.boolean() }),
  adopt: rev.extend({ id: z.uuid(), book_id: name, chapter_id: name, concept_id: name }),
  claim: z.strictObject({ placements: rows, learning: z.literal(true).optional() }),
  csv: z.strictObject({ csv: z.string().max(95000), snapshot: hash.optional() }),
  metadata: placement.extend({ title, page }),
  propose: z.union([
    candidate.extend({ source_id: z.uuid(), evidence_hash: hash }),
    candidate.extend({
      url: z.string().trim().min(1).max(8192),
      format: z.enum(['auto', 'mp4', 'hls', 'dash']).default('auto'),
      evidence_hash: hash.optional(),
    }),
  ]),
  lessonDraft: decision.extend({ lesson: lessonSchema, expand: z.literal(true).optional() }),
  lessonCancelExpansion: decision,
  lessonRestore: decision.extend({ version: positive }),
  lessonPublish: decision,
  lessonSavePublish: decision.extend({ lesson: lessonSchema, previewed: z.literal(true) }),
  lessonTemplate: decision.extend({ name: title }),
  lessonApply: rev.extend({ ids: z.array(z.uuid()).min(1).max(100), template: z.uuid(), reason: name }),
  readingDraft: placement.extend({ selection }),
  readingApprove: decision,
  readingPublish: decision,
  readingRestore: decision.extend({ version: positive }),
  restore: decision.extend({ version: positive }),
  disable: decision,
  publish: decision,
  review: placement.extend({ reviewer: z.uuid(), school_id: positive }),
  approveMap: book.extend({ revision: positive, reason: name }),
  export: book.extend({ revision: positive, plain: z.boolean().default(false) }),
  reconcile: z.strictObject({
    release_id: z.uuid(),
    manifest_hash: hash,
    pdf_hash: hash,
    final_pdf_hash: hash.optional(),
  }),
  approve: z.strictObject({
    release_id: z.uuid(),
    manifest_hash: hash,
    pdf_hash: hash,
    signature: z.base64().length(88),
    final_pdf_hash: hash,
    print_date: z.iso.date(),
    android_paper: hash,
    ios_paper: hash,
    pdf_decode: hash,
    pending: z
      .array(
        z.strictObject({
          placement_id: name,
          owner: z.uuid(),
          due: z.iso.date(),
          exception: name,
          pending_screen: hash,
        }),
      )
      .default([]),
  }),
};
export const agentActions = new Set(['claim', 'csv', 'metadata', 'propose', 'export', 'reconcile']);
