import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import sources from './readingSources.json' with { type: 'json' };
import { fail } from '../media/contracts.js';
import { hash } from './contracts.js';

export const READING = 'ENGLISH_FLUENCY';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().min(1).max(150);
const range = z.number().int().nonnegative().max(64);
const unit = z.strictObject({
  text: z.string().min(1).max(300),
  turn: z.enum(['child', 'partner', 'direction']),
});
const narration = z.strictObject({
  sha256: digest,
  textDigest: digest,
  revision: z.int().positive(),
  licence: label,
  rightsUntil: z.iso.date(),
  durationMs: z.int().positive().max(120000),
  cues: z.array(z.tuple([z.int().nonnegative(), z.int().positive()])),
});
export const readingSource = z.strictObject({
  environment: z.enum(['proof', 'staging', 'production']),
  grade: z.enum(['NURSERY', 'LKG', 'UKG', '1', '2', '3', '4', '5']),
  edition: label,
  book_id: label,
  chapter_id: label,
  chapter: label,
  placement_id: label,
  anchor: label,
  revision: z.int().positive(),
  locator: label,
  goal: label,
  mode: z.enum(['sentence', 'story', 'rhyme', 'dialogue', 'repeat', 'sound']),
  text: z.string().min(1).max(4000),
  units: z.array(unit).min(1).max(64),
  focus: z.array(label),
  spokenForms: z.record(label, z.array(label)),
  narration: narration.nullable(),
});
export const selection = z.strictObject({
  anchor: label,
  sourceHash: digest,
  from: range,
  to: range,
  excerpt: z.string().min(1).max(4000),
  reviewed: z.literal(true),
});
const drift = () =>
  fail(
    409,
    'READING_DRIFT',
    'The page, reading units or recording changed. Check the source and review again.',
  );
const sha = (value) => createHash('sha256').update(value).digest('hex');

// A controlled editorial import is the source of truth for external King books.
// Neither the client nor a draft is allowed to supply the reference text.
export function readingChoices(pool, page, catalog = sources) {
  if (!page.slot || pool.subject !== 'eng' || page.destination === 'VIDEO_LESSON') return [];
  return catalog
    .filter(
      (s) =>
        s.environment === pool.environment &&
        s.grade === pool.grade &&
        s.edition === pool.edition &&
        s.book_id === page.book_id &&
        s.chapter_id === page.chapter_id &&
        s.placement_id === page.anchor,
    )
    .map((raw) => {
      const s = readingSource.parse(raw);
      if (
        s.units.map((u) => u.text).join('') !== s.text ||
        !s.units.some((u) => u.turn === 'child') ||
        s.units.some((u) => u.turn !== 'direction' && !u.text.trim()) ||
        s.focus.some((word) => !s.text.includes(word))
      )
        throw drift();
      return { ...s, sourceHash: hash(s) };
    });
}

export function buildReading(pool, page, input, catalog = sources) {
  const choice = selection.parse(input);
  const matches = readingChoices(pool, page, catalog).filter((s) => s.anchor === choice.anchor);
  const s = matches[0];
  if (
    matches.length !== 1 ||
    choice.sourceHash !== s.sourceHash ||
    choice.to > s.units.length ||
    choice.from >= choice.to
  )
    throw drift();
  const units = s.units.slice(choice.from, choice.to);
  const text = units.map((u) => u.text).join('');
  if (text !== choice.excerpt || !units.some((u) => u.turn === 'child' && u.text.trim())) throw drift();
  const audio = s.narration;
  if (
    audio &&
    (choice.from !== 0 ||
      choice.to !== s.units.length ||
      audio.textDigest !== sha(text) ||
      audio.revision !== s.revision ||
      Date.parse(audio.rightsUntil) <= Date.now() + 900000 ||
      audio.cues.length !== units.length ||
      audio.cues.some(
        ([start, end], i) =>
          end <= start || end > audio.durationMs || (i > 0 && start < audio.cues[i - 1][1]),
      ))
  )
    throw drift();
  return {
    kind: READING,
    selection: choice,
    textDigest: sha(text),
    sourceRevision: s.revision,
    chapter: s.chapter,
    mode: s.mode,
    goal: s.goal,
    units,
    spokenForms: s.spokenForms,
    focus: s.focus,
    narration: audio,
    start: s.units.slice(0, choice.from).reduce((n, u) => n + u.text.length, 0),
  };
}

export async function checkReading(pool, page, target) {
  const expected = buildReading(pool, page, target.selection);
  if (hash(expected) !== hash(target)) throw drift();
  if (!expected.narration) return null;
  const { sha256, cues, durationMs } = expected.narration;
  const data = await readFile(new URL('./narration/' + sha256 + '.mp3', import.meta.url)).catch(() => null);
  if (!data || !data.length || data.length > 1048576 || sha(data) !== sha256) throw drift();
  return { base64: data.toString('base64'), cues, durationMs };
}
