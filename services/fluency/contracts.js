import { z } from 'zod';
import { createHash } from 'node:crypto';

export const VERSION = 'fluency-1.0.0';
export const id = z.uuid();
export const metricSchema = z.object({
  value: z.number().finite().min(0).max(7200000).nullable(), unit: z.string().max(32),
  provenance: z.string().max(100), quality: z.enum(['precise','vad','estimated','tap','unavailable']),
  version: z.literal(VERSION), reason: z.enum(['insufficient-evidence','unsupported','unvalidated','invalid-timing','alignment-bound','parent-reported']).nullable(),
}).strict().refine(m => m.value === null ? m.reason !== null : m.reason === null, 'Metric availability must be explicit');
const names = ['correct','uncertain','substitutions','deletions','insertions','repetitions','selfCorrections','attempted','total','spoken','recordingDuration','readingElapsed','appPausedDuration','activeSpeech','accuracy','completion','wer','wpm','wcpm','articulationRate','pace','smoothness','phrasing','fluency','pronunciation','duration','fillersPer100','repetitionsPer100','elapsedPace','variety','flow','stamina','talk','keywordCoverage','parentProgress','parentOmissions','parentRepetitions'];
const metrics = z.partialRecord(z.enum(names), metricSchema).refine(m => Object.keys(m).length <= names.length);
export const sessionSchema = z.object({
  clientSessionId: id, mode: z.enum(['textbook','my-text','talk','tap']), grade: z.enum(['NURSERY','LKG','UKG','C1','C2','C3','C4','C5']),
  configVersion: z.literal(VERSION), contentId: z.string().max(180).nullable(), contentVersion: z.string().max(100).nullable(),
  engineVersion: z.string().min(1).max(80), modelVersion: z.string().min(1).max(120),
  capabilityProfile: z.string().min(1).max(80), consentId: id.nullable(),
  startedAt: z.iso.datetime(), endedAt: z.iso.datetime(), metrics,
}).strict().superRefine((s, ctx) => {
  if (s.capabilityProfile==='nexy-tap') ctx.addIssue({code:'custom',message:'Book practice requires a verified scanner session'});
  const start = Date.parse(s.startedAt), end = Date.parse(s.endedAt);
  // Resumed attempts may span days; only actual reading/capture metrics have the two-hour bound.
  if (end < start) ctx.addIssue({ code:'custom', message:'Invalid session duration' });
  for (const [key, m] of Object.entries(s.metrics)) {
    if (['accuracy','completion','pace','smoothness','phrasing','fluency','variety','flow','stamina','talk','keywordCoverage','parentProgress'].includes(key) && m.value !== null && m.value > 100) ctx.addIssue({code:'custom',message:'Score outside 0–100'});
    if (key === 'pronunciation' && m.value !== null) ctx.addIssue({code:'custom',message:'Pronunciation is unvalidated'});
    if (s.mode === 'tap' && !['readingElapsed','parentProgress','parentOmissions','parentRepetitions'].includes(key) && m.value !== null) ctx.addIssue({code:'custom',message:'Tap-along cannot submit automatic evidence'});
    if (s.mode === 'tap' && m.value !== null && (m.quality!=='tap'||m.provenance!=='parent-reported')) ctx.addIssue({code:'custom',message:'Tap-along evidence must be labelled parent-reported'});
  }
  if (s.mode !== 'tap' && !s.consentId) ctx.addIssue({code:'custom',message:'Recording consent required'});
  if (s.mode === 'textbook' && (!s.contentId || !s.contentVersion)) ctx.addIssue({code:'custom',message:'Textbook version required'});
});
export const customSchema = z.object({ id, text:z.string().trim().min(1).max(120000), syncConsent:z.literal(true) }).strict()
  .refine(s => (s.text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length <= 3000, 'Maximum 3,000 words');
export function hash(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k,canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
export function fail(statusCode, code, message) { return Object.assign(new Error(message), {statusCode, code}); }
export function gradeOf(raw) {
  const name = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g,'');
  if (['NURSERY','LKG','UKG'].includes(name)) return name;
  const match = name.match(/^(?:(?:CLASS|GRADE|STD|C))?([1-5])$/);
  return match ? `C${match[1]}` : null;
}
export function extractPassages(document, meta) {
  const blocks = document?.blocks;
  if (!blocks || typeof blocks !== 'object') return [];
  const order = (document.sections ?? []).flatMap(section => section.blockIds ?? []);
  return [...new Set(order)].flatMap(blockId => {
    const block = blocks[blockId], text = block?.semanticContent?.passage;
    if (typeof text !== 'string' || !text.trim() || text.length > 120000
      || (text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length > 3000) return [];
    return [{ ...meta, id: `${meta.chapterId}:${blockId}`, blockId, text, title: block.semanticContent.title || meta.title }];
  });
}
