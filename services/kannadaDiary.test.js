import assert from 'node:assert/strict';
import { test, mock } from 'node:test';

mock.module('../config/env.js', { defaultExport: {} });
mock.module('../utils/logger.js', { defaultExport: { child: () => ({ warn() {}, info() {}, error() {} }) } });
mock.module('@google/generative-ai', { namedExports: { GoogleGenerativeAI: class {} } });
const calls = [];
mock.module('google-translate-api-x', {
  defaultExport: async (text, { from, to }) => {
    calls.push([text, from, to]);
    if (text === 'Offline') throw new Error('unavailable');
    return { text: to === 'kn' ? 'ಗಣಿತ' : 'Read page 4.' };
  },
});
delete process.env.GEMINI_API_KEY;
const { resolveDiaryTextFields, buildTranslationPrompt } = await import('./geminiTranslator.js');

test('Namma preserves Kannada homework and English titles, requesting only the missing sides', async () => {
  const result = await resolveDiaryTextFields({ title: 'Maths', content: 'ಪುಟ 4 ಓದಿ.', input_language: 'auto-kn' });
  assert.deepEqual(result, { title: 'Maths', content: 'Read page 4.', title_te: 'ಗಣಿತ', content_te: 'ಪುಟ 4 ಓದಿ.' });
  assert.deepEqual(calls.sort(), [['Maths', 'en', 'kn'], ['ಪುಟ 4 ಓದಿ.', 'kn', 'en']].sort());
  assert.match(buildTranslationPrompt({}, 'en', 'kn'), /from English to Kannada/);
});

test('unavailable translation keeps original text and does not insert Telugu', async () => {
  const result = await resolveDiaryTextFields({ title: '', content: 'Offline', input_language: 'auto-kn' });
  assert.equal(result.content, 'Offline');
  assert.equal(result.content_te, null);
});
