import { fail } from './contracts.js';
import { z } from 'zod';
import { selection, buildReading, checkReading } from '../fluency/readingContent.js';
export const LESSON = 'LEARNING_ACTIVITY';
const label = z.string().trim().min(1).max(120);
const body = z
  .string()
  .max(4000)
  .refine((t) => !!t.trim());
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const assetUrl = (extensions) =>
  z
    .string()
    .max(2048)
    .refine((raw) => {
      try {
        const u = new URL(raw);
        return (
          /^https:\/\/[a-z0-9.-]+\//i.test(raw) &&
          !/[\s\\<>]/.test(raw) &&
          !u.username &&
          !u.password &&
          !u.port &&
          !u.search &&
          !u.hash &&
          /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) &&
          !/\.(local|localhost|internal|lan|home|arpa)$/i.test(u.hostname) &&
          extensions.test(u.pathname)
        );
      } catch {
        return false;
      }
    });
const base = z.strictObject({
  id,
  title: label,
  hidden: z.boolean(),
  icon: z.enum(['book', 'play', 'mic', 'music', 'star', 'image', 'quiz', 'pencil']),
});
const unit = z.strictObject({
  turn: z.enum(['child', 'partner', 'direction']),
  text: z.string().min(1).max(300),
});
const media = z.union([
  z.strictObject({ url: z.string().min(1).max(8192), format: z.enum(['auto', 'mp4', 'hls', 'dash']) }),
  z.strictObject({ source_id: z.uuid() }),
]);
const terms = z
  .array(label)
  .min(2)
  .max(8)
  .refine(
    (values) => new Set(values.map((t) => t.toLowerCase())).size === values.length,
    'Use distinct choices.',
  );
const size = z.int().min(1).max(8);
const element = z.discriminatedUnion('type', [
  base.extend({
    type: z.literal('model3d'),
    text: body,
    mode: z.enum(['solid', 'addition', 'groups', 'fraction', 'volume']),
    shape: z.enum(['cube', 'cuboid', 'pyramid', 'cone', 'cylinder', 'sphere']),
    a: size,
    b: size,
    c: z.int().min(1).max(5),
    color: z.enum(['blue', 'gold', 'jade', 'coral']),
  }),
  base.extend({ type: z.literal('sequence'), text: body, steps: terms, explanation: body }),
  base.extend({ type: z.literal('match'), text: body, prompts: terms, answers: terms, explanation: body }),
  base.extend({ type: z.literal('video'), media, start: z.int().min(0).max(86399) }),
  base.extend({
    type: z.literal('reading'),
    selection: selection.optional(),
    anchor: label,
    printed: body,
    goal: label,
    units: z.array(unit).min(1).max(64),
  }),
  base.extend({
    type: z.literal('image'),
    url: z.union([z.literal('builtin:ball'), assetUrl(/\.(png|jpe?g|webp)$/i)]),
    alt: label,
    text: z.string().max(1000),
  }),
  base.extend({
    type: z.literal('audio'),
    url: z.union([z.literal('builtin:voice'), assetUrl(/\.(mp3|m4a|wav)$/i)]),
    text: body,
  }),
  base.extend({ type: z.literal('text'), text: body }),
  base.extend({ type: z.literal('story'), text: body }),
  base.extend({ type: z.literal('vocabulary'), text: body, example: body }),
  base.extend({
    type: z.literal('quiz'),
    text: body,
    options: z.array(label).min(2).max(6),
    answer: z.int().nonnegative(),
    hints: z.array(z.string().trim().max(300)).min(2).max(6).optional(),
    explanation: body,
  }),
  base.extend({ type: z.literal('practice'), text: body, explanation: body }),
]);
export const lessonSchema = z
  .strictObject({
    schema: z.literal(1),
    title: label,
    instruction: z.string().max(360),
    layout: z.enum(['cards', 'grid', 'page', 'steps']),
    first: id.nullable(),
    accent: z.enum(['ink', 'wine', 'pine', 'violet']),
    background: z.enum(['paper', 'sky', 'mint', 'white']),
    typography: z.enum(['rounded', 'serif', 'large']),
    print: z.strictObject({
      style: z.enum(['illustrated', 'compact', 'standalone', 'workbook']),
      caption: label,
      cue: label,
    }),
    elements: z.array(element).min(1).max(24),
  })
  .superRefine((lesson, ctx) => {
    const bad = (message) => ctx.addIssue({ code: 'custom', message });
    if (
      !lesson.elements.some((e) => !e.hidden) ||
      new Set(lesson.elements.map((e) => e.id)).size !== lesson.elements.length
    )
      bad('Show at least one element and use unique IDs.');
    if (lesson.first && !lesson.elements.some((e) => e.id === lesson.first && !e.hidden))
      bad('Choose a visible first activity.');
    for (const e of lesson.elements) {
      if (e.type === 'model3d' && e.mode === 'fraction' && (e.a > e.b || e.b < 2))
        bad('Select a fraction between one part and one whole.');
      if (e.type === 'model3d' && e.mode === 'volume' && e.a * e.b * e.c > 80) bad('Use up to 80 blocks.');
      if (e.type === 'match' && e.prompts.length !== e.answers.length)
        bad('Provide one answer for each prompt.');
      if (
        e.type === 'quiz' &&
        (e.answer >= e.options.length ||
          (e.hints && (e.hints.length !== e.options.length || e.hints[e.answer])) ||
          new Set(e.options.map((o) => o.toLowerCase())).size !== e.options.length)
      )
        bad('Check the answer and options.');
      if (
        e.type === 'reading' &&
        (!e.units.some((u) => u.turn === 'child') ||
          e.units.some((u) => u.turn !== 'direction' && !u.text.trim()) ||
          e.units.map((u) => u.text).join('') !== e.printed)
      )
        bad('The spoken units must match the printed text exactly.');
    }
  });
export function visible(lesson) {
  return lesson.elements
    .filter((e) => !e.hidden)
    .sort((a, b) => Number(b.id === lesson.first) - Number(a.id === lesson.first));
}

// Free-form samples are for the proof environment. Bind real book text, speaker
// roles and licensed narration to the same source checks as standalone Nexy.
export async function lessonReading(e, p, env) {
  if (!e.selection) {
    if (env.SMARTQR_ENV !== 'proof')
      throw fail(409, 'READING_SOURCE_REQUIRED', 'Choose a reviewed book excerpt for this activity.');
    return { mode: 'sentence', narration: null };
  }
  const pool = { environment: env.SMARTQR_ENV, grade: p.class_code, edition: p.edition, subject: p.subject };
  const expected = buildReading(pool, p, e.selection);
  if (
    e.anchor !== e.selection.anchor ||
    e.goal !== expected.goal ||
    e.printed !== e.selection.excerpt ||
    expected.units.length !== e.units.length ||
    expected.units.some((u, i) => u.text !== e.units[i].text || u.turn !== e.units[i].turn)
  )
    throw fail(409, 'READING_DRIFT', 'The selected reading differs from the book.');
  return { mode: expected.mode, narration: await checkReading(pool, p, expected) };
}
