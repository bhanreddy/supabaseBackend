import crypto from 'node:crypto';
import { z } from 'zod';
import { upgradeChapterDocument } from './documentSchemaVersions.js';

const LAYOUT_KEYS = new Set([
  'transform',
  'styleOverrides',
  'pageId',
  'motifs',
  'sceneSlice',
  'x',
  'y',
  'w',
  'h',
  'rotation',
  'pageCount',
  'personality',
  'complexity',
  'preset',
  'brandAccent',
  'compositionRevision',
  'presetId',
  'family',
]);

const SemanticContentSchema = z.object({
  unitBadge: z.string().optional(),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  introText: z.string().optional(),
  items: z.array(z.string()).optional(),
  steps: z.array(z.object({
    stepNumber: z.number(),
    title: z.string(),
    body: z.string(),
    tag: z.string().optional(),
  }).strict()).optional(),
  questions: z.array(z.object({
    prompt: z.string().min(1),
    options: z.array(z.string()).optional(),
    answer: z.string().optional(),
    points: z.number().optional(),
  }).strict()).optional(),
  calloutText: z.string().optional(),
  footnote: z.string().optional(),
  iconName: z.string().optional(),
  illustrationAssetId: z.string().optional(),
  illustrationAssetRef: z.object({assetId:z.uuid(),revision:z.number().int().positive(),checksum:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
  qrUrl: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  chapterNumber: z.string().optional(),
  materials: z.array(z.string()).optional(),
  numberValue: z.number().optional(),
  numberSystem: z.enum(['indian', 'international']).optional(),
  passage: z.string().optional(),
}).strict();

const CurriculumMetadataSchema = z.object({
  type: z.string().min(1),
  frameworkStage: z.string().optional(),
  grade: z.union([z.number().int().min(1).max(12),z.enum(['NURSERY','LKG','UKG'])]).optional(),
  subjectLabel: z.string().optional(),
  chapterId: z.string().optional(),
  sourceBlockId: z.string().optional(),
  learningOutcomeIds: z.array(z.string()).default([]),
  difficulty: z.string().optional(),
  hierarchy: z.string().optional(),
  assessmentMetadata: z.object({
    competency: z.string(),
    formative: z.boolean(),
    totalPoints: z.number().optional(),
  }).strict().optional(),
  digitalExtension: z.object({
    url: z.string().url(),
    duration: z.string(),
    contentType: z.string(),
    cta: z.string(),
    icon: z.string(),
  }).strict().optional(),
}).strict();

const SemanticBlockSchema = z.object({
  id: z.string().min(1),
  archetypeId: z.string().min(1),
  subject: z.string().optional(),
  gradeBand: z.string().optional(),
  curriculum: CurriculumMetadataSchema.optional(),
  semanticContent: SemanticContentSchema,
}).strict();

export const ChapterFrameworkSchema = z.object({
  version: z.literal(1),
  schemaVersion: z.literal(2),
  nativeContent:z.record(z.string(),z.record(z.string(),z.unknown())).default({}),
  assetReferences:z.array(z.object({assetId:z.uuid(),revision:z.number().int().positive(),checksum:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).default([]),
  questionReferences:z.array(z.object({blockId:z.string().min(1),questionId:z.uuid(),revision:z.number().int().positive(),checksum:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).default([]),
  planVersion: z.literal(2).optional(),
  config: z.object({
    grade: z.union([z.number().int().min(1).max(12),z.enum(['NURSERY','LKG','UKG'])]),
    subject: z.string().min(1),
    title: z.string().min(1),
    unit: z.string().optional().default(''),
    theme: z.string().optional().default(''),
    learningOutcomes: z.array(z.string()).default([]),
    concepts: z.array(z.string()).default([]),
  }).strict(),
  sections: z.array(z.object({
    id: z.string().min(1),
    stage: z.string().min(1),
    title: z.string().min(1),
    blockIds: z.array(z.string().min(1)),
  }).strict()).min(1),
  blocks: z.record(z.string(), SemanticBlockSchema),
}).strict().superRefine((document, ctx) => {
  const ids = new Set(Object.keys(document.blocks));
  if (!ids.size) ctx.addIssue({ code: 'custom', message: 'A chapter requires at least one block', path: ['blocks'] });
  const sectionIds = new Set();
  const placedBlocks = new Set();
  for (const [key, block] of Object.entries(document.blocks)) {
    if (block.id !== key) {
      ctx.addIssue({ code: 'custom', message: `Block key ${key} does not match block id ${block.id}`, path: ['blocks', key, 'id'] });
    }
  }
  for (const section of document.sections) {
    if (sectionIds.has(section.id)) {
      ctx.addIssue({ code: 'custom', message: `Duplicate section id ${section.id}`, path: ['sections'] });
    }
    sectionIds.add(section.id);
    for (const blockId of section.blockIds) {
      if (!ids.has(blockId)) {
        ctx.addIssue({ code: 'custom', message: `Section ${section.id} references missing block ${blockId}`, path: ['sections'] });
      }
      if (placedBlocks.has(blockId)) {
        ctx.addIssue({ code: 'custom', message: `Block ${blockId} appears more than once`, path: ['sections'] });
      }
      placedBlocks.add(blockId);
    }
  }
  for (const id of ids) {
    if (!placedBlocks.has(id)) ctx.addIssue({ code: 'custom', message: `Block ${id} has no section`, path: ['blocks', id] });
  }
});

function collectLayoutKeys(value, path = [], found = []) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectLayoutKeys(item, [...path, String(index)], found));
    return found;
  }
  for (const key of Object.keys(value)) {
    if (LAYOUT_KEYS.has(key)) {
      found.push([...path, key].join('.'));
    }
    collectLayoutKeys(value[key], [...path, key], found);
  }
  return found;
}

export function parseChapterFramework(input) {
  input = upgradeChapterDocument(input);
  const layoutKeys = collectLayoutKeys(input) || [];
  if (layoutKeys.length) {
    const err = new Error('ChapterFramework document contains layout fields');
    err.statusCode = 400;
    err.code = 'INVALID_CHAPTER_FRAMEWORK';
    err.details = layoutKeys.map((key) => `Layout field ${key} is not curriculum content`);
    throw err;
  }
  const parsed = ChapterFrameworkSchema.safeParse(input);
  if (!parsed.success) {
    const err = new Error('ChapterFramework document is invalid');
    err.statusCode = 400;
    err.code = 'INVALID_CHAPTER_FRAMEWORK';
    err.details = parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
    throw err;
  }
  return parsed.data;
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, key) => {
      acc[key] = sortValue(value[key]);
      return acc;
    }, {});
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

export function checksumOf(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}
