import test from 'node:test';
import assert from 'node:assert/strict';
import { checksumOf, parseChapterFramework } from '../services/curriculum/chapterFrameworkSchema.js';
import { curriculumPermissionsFor, CURRICULUM_PERMISSIONS, peekJwtIssuer } from '../services/curriculum/platformPermissions.js';

const grade4 = {
  version: 1,
  planVersion: 2,
  config: {
    grade: 4,
    subject: 'Mathematics',
    title: 'Chapter 1',
    unit: 'Numbers',
    theme: 'Place value',
    learningOutcomes: ['Read 4-digit numbers'],
    concepts: ['place value'],
  },
  sections: [{ id: 'start', stage: 'discover', title: 'Start', blockIds: ['block-1'] }],
  blocks: {
    'block-1': {
      id: 'block-1',
      archetypeId: 'explanation',
      curriculum: { type: 'explanation', learningOutcomeIds: ['outcome-1'], difficulty: 'start' },
      semanticContent: { title: 'Place value', items: ['Thousands', 'Hundreds'], questions: [{ prompt: 'What is 1,000?', options: ['10', '1000'], answer: '1000', points: 1 }] },
    },
  },
};

test('accepts a Grade 4 Mathematics semantic chapter', () => {
  const parsed = parseChapterFramework(grade4);
  assert.equal(parsed.config.grade, 4);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.blocks['block-1'].semanticContent.title, 'Place value');
  assert.equal(checksumOf(parsed), checksumOf(parsed));
});

test('legacy schema v1 upgrades in memory and unknown schema versions fail with guidance', () => {
  assert.equal(parseChapterFramework(grade4).schemaVersion, 2);
  assert.equal('schemaVersion' in grade4, false);
  assert.throws(() => parseChapterFramework({ ...grade4, schemaVersion: 99 }),
    err => err.code === 'UNSUPPORTED_DOCUMENT_SCHEMA' && err.details[0].path === 'schemaVersion');
});

test('rejects page coordinates and layout fields', () => {
  for (const extra of [
    { transform: { x: 1, y: 2 } },
    { styleOverrides: { motifs: [] } },
    { pageId: 'page-1' },
    { presetId: 'plain' },
  ]) {
    assert.throws(() => parseChapterFramework({
      ...grade4,
      blocks: { 'block-1': { ...grade4.blocks['block-1'], ...extra } },
    }), (err) => err.code === 'INVALID_CHAPTER_FRAMEWORK');
  }
  assert.throws(() => parseChapterFramework({
    ...grade4,
    blocks: { 'block-1': { ...grade4.blocks['block-1'], semanticContent: { ...grade4.blocks['block-1'].semanticContent, x: 12, y: 8 } } },
  }), (err) => err.code === 'INVALID_CHAPTER_FRAMEWORK');
  assert.throws(() => parseChapterFramework({
    ...grade4,
    blocks: { 'block-1': { ...grade4.blocks['block-1'], semanticContent: { ...grade4.blocks['block-1'].semanticContent, metadata: { nested: { x: 12 } } } } },
  }), (err) => err.code === 'INVALID_CHAPTER_FRAMEWORK');
  assert.throws(() => parseChapterFramework({
    ...grade4,
    config: { ...grade4.config, pageCount: 12 },
  }), (err) => err.code === 'INVALID_CHAPTER_FRAMEWORK');
});

test('rejects missing, duplicated, and unplaced block references', () => {
  for (const blockIds of [['missing'], ['block-1', 'block-1'], []]) {
    assert.throws(() => parseChapterFramework({
      ...grade4,
      sections: [{ ...grade4.sections[0], blockIds }],
    }), (err) => err.code === 'INVALID_CHAPTER_FRAMEWORK');
  }
});

test('founder receives curriculum permissions and a student role does not', () => {
  const founder = curriculumPermissionsFor('FOUNDER', []);
  assert.equal(founder.has(CURRICULUM_PERMISSIONS.publish), true);
  const student = curriculumPermissionsFor('student', []);
  assert.equal(student.has(CURRICULUM_PERMISSIONS.author), false);
  const granted = curriculumPermissionsFor('SALES_EXECUTIVE', [{ permission: 'curriculum.author', effect: 'GRANT' }]);
  assert.equal(granted.has(CURRICULUM_PERMISSIONS.author), true);
  assert.equal(granted.has(CURRICULUM_PERMISSIONS.publish), false);
});

test('peeks only the platform issuer and does not trust it as authorization', () => {
  const payload = Buffer.from(JSON.stringify({ iss: 'nexsyrus-superadmin' })).toString('base64url');
  assert.equal(peekJwtIssuer(`aaa.${payload}.sig`), 'nexsyrus-superadmin');
  assert.equal(peekJwtIssuer('not-a-jwt'), null);
});
