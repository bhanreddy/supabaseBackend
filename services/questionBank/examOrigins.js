import { z } from 'zod';

const text = max => z.string().trim().min(1).max(max);

export const examOriginSchema = z.object({
  jurisdiction: z.enum(['telangana', 'undivided_andhra_pradesh']),
  issuing_authority: text(200),
  exam_type: z.enum(['ssc_public', 'ssc_supplementary', 'summative_assessment']),
  exam_date: z.iso.date(),
  session: text(80),
  paper_code: text(80).optional(),
  source_id: text(200),
  source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  pdf_page_1_based: z.number().int().positive(),
  question_number: text(80),
}).strict().superRefine((origin, ctx) => {
  const issue = message => ctx.addIssue({ code: 'custom', path: ['exam_date'], message });
  if (origin.exam_date < '2012-01-01' || origin.exam_date > new Date().toISOString().slice(0, 10)) {
    issue('Supply a past exam date from 2012 onward.');
  }
  const beforeBifurcation = origin.exam_date < '2014-06-02';
  if ((origin.jurisdiction === 'undivided_andhra_pradesh') !== beforeBifurcation) {
    issue('Use the issuing jurisdiction applicable before or after Telangana statehood on 2 June 2014.');
  }
});

export function conceptKeys(map) {
  const entries = Array.isArray(map) ? map : Array.isArray(map?.concepts) ? map.concepts : [];
  const objectives = Object.entries(map?.objectives ?? {});
  return new Set([...entries.map(entry => [null, entry]), ...objectives].flatMap(([key, entry]) => {
    const id = entry?.concept_id ?? entry?.id ?? key;
    const name = entry?.topic ?? entry?.title ?? entry?.label ?? entry?.objective;
    return typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim() ? [id.trim()] : [];
  }));
}

export function validateExamOrigins(origins, { grade, primaryConcept, concepts, seen }) {
  if (!origins) return [];
  if (!Number.isInteger(grade) || grade < 6 || grade > 10) throw new Error('Historical exam bundles support Classes 6–10.');
  if (!concepts.has(primaryConcept.trim())) throw new Error('Map the question to a named topic or subtopic in this chapter’s concept map.');
  const keys = origins.map(origin => {
    if (origin.exam_type !== 'summative_assessment' && grade !== 10) throw new Error('SSC public and supplementary papers are Class 10 sources.');
    return JSON.stringify([origin.source_sha256, origin.question_number]);
  });
  if (new Set(keys).size !== keys.length || keys.some(key => seen.has(key))) {
    throw new Error('This source question is already mapped in the bundle.');
  }
  return keys;
}
