import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const sendToEngine = mock.fn();
const writePaper = mock.fn(async (strings, ...values) => strings.join('').includes('INSERT INTO generated_papers')
  ? [{ id: 'saved-paper', blueprint: values.find(value => value?.sections) }]
  : []);
mock.module('axios', { defaultExport: { post: sendToEngine } });
mock.module('../db.js', { defaultExport: Object.assign(writePaper, { json: value => value }) });
mock.module('../config/env.js', { defaultExport: {
  isProduction: true, logLevel: 'silent', paperforge: { engineUrl: 'http://example.invalid', generationTimeoutMs: 1000 },
} });
const { validateBlueprint, generateQuestionPaper } = await import('../services/paperforgeService.js');
const { PaperForgeProxyError } = await import('../services/paperforgeProxy.service.js');

test('validateBlueprint rejects missing class level', () => {
  assert.throws(
    () => validateBlueprint({ sections: [{ subject: 'Math', count: 5, marks_per_question: 1, question_type: 'MCQ' }] }),
    /Class level is required/
  );
});

test('validateBlueprint rejects empty sections array', () => {
  assert.throws(
    () => validateBlueprint({ class_level: 'Class 10', sections: [] }),
    /At least one section is required/
  );
});

test('validateBlueprint rejects invalid question types', () => {
  assert.throws(
    () => validateBlueprint({
      class_level: 'Class 10',
      sections: [{ subject: 'Math', count: 5, marks_per_question: 1, question_type: 'ESSAY' }]
    }),
    /invalid question type/
  );
});

test('validateBlueprint enforces max question limit of 200', () => {
  assert.throws(
    () => validateBlueprint({
      class_level: 'Class 10',
      sections: [
        { subject: 'Math', count: 50, marks_per_question: 1, question_type: 'MCQ' },
        { subject: 'Math', count: 50, marks_per_question: 1, question_type: 'MCQ' },
        { subject: 'Math', count: 50, marks_per_question: 1, question_type: 'MCQ' },
        { subject: 'Math', count: 50, marks_per_question: 1, question_type: 'MCQ' },
        { subject: 'Math', count: 10, marks_per_question: 1, question_type: 'MCQ' },
      ]
    }),
    /at most 200 questions/
  );
});

test('validateBlueprint computes total marks and counts correctly for valid blueprint', () => {
  const result = validateBlueprint({
    class_level: 'Class 10',
    sections: [
      { subject: 'Math', count: 10, marks_per_question: 1, question_type: 'MCQ' },
      { subject: 'Math', count: 5, marks_per_question: 2, question_type: 'VSA' },
      { subject: 'Math', count: 4, marks_per_question: 3, question_type: 'SA' },
      { subject: 'Math', count: 2, marks_per_question: 5, question_type: 'LA' },
    ]
  });

  assert.equal(result.valid, true);
  assert.equal(result.totalQuestions, 21);
  assert.equal(result.totalMarks, 42); // 10*1 + 5*2 + 4*3 + 2*5 = 10 + 10 + 12 + 10 = 42
});

test('PaperForgeProxyError normalizes errors without leaking internal URLs or credentials', () => {
  const timeoutErr = new PaperForgeProxyError(504, 'PaperForge request timed out. Please try again.', 'PF_ENGINE_TIMEOUT');
  assert.equal(timeoutErr.status, 504);
  assert.equal(timeoutErr.code, 'PF_ENGINE_TIMEOUT');
  assert.equal(timeoutErr.message.includes('localhost'), false);
  assert.equal(timeoutErr.message.includes('http'), false);

  const unavailErr = new PaperForgeProxyError(503, 'PaperForge service is temporarily unavailable.', 'PF_ENGINE_UNAVAILABLE');
  assert.equal(unavailErr.status, 503);
  assert.equal(unavailErr.code, 'PF_ENGINE_UNAVAILABLE');
});

test('generateQuestionPaper enforces required fields before forwarding', async () => {
  await assert.rejects(
    async () => generateQuestionPaper({ schoolId: null, userId: 'u1', subject: 'Math', classLevel: 'Class 10', blueprint: {} }),
    /schoolId, userId, subject, and classLevel are required/
  );
});

test('mixed AI generation balances engine difficulty without changing requested counts and marks', async () => {
  const subject = 'Mathematics';
  const section = { subject, chapters: ['Progressions'], bloom_target: 'APPLICATION' };
  const blueprint = { difficulty_mode: 'MIXED', sections: [
    { ...section, question_type: 'MCQ', count: 2, marks_per_question: 1 },
    { ...section, question_type: 'SA', count: 3, marks_per_question: 4 },
  ] };
  const input = { schoolId: 1, userId: 'u1', subject, classLevel: 'Class 10', blueprint };
  sendToEngine.mock.mockImplementation(async (_url, { blueprint: request }) => ({
    data: {
      questions: request.sections.flatMap(block => Array.from({ length: block.count }, () => ({
        question_type: block.question_type, difficulty: block.difficulty, marks: block.marks_per_question,
      }))),
      compliance: { compliant: true },
    },
  }));
  const paper = await generateQuestionPaper(input);
  assert.deepEqual(paper.blueprint.sections.map(block => [block.count, block.marks_per_question]), [[2, 1], [3, 4]]);
  assert.equal(paper.blueprint.difficulty_mode, 'MIXED');
  const questions = paper.engineResponse.questions;
  assert.deepEqual(questions.map(question => question.difficulty), ['EASY', 'MEDIUM', 'EASY', 'MEDIUM', 'HARD']);
  assert.equal(questions.reduce((sum, question) => sum + question.marks, 0), 14);
  const request = sendToEngine.mock.calls[0].arguments[1];
  assert.equal(request.blueprint.difficulty_mode, undefined);
  assert.ok(request.blueprint.sections.every(block => block.chapters[0] === 'Progressions'));

  writePaper.mock.resetCalls();
  sendToEngine.mock.mockImplementation(async () => ({ data: {
    questions: questions.map(question => ({ ...question, difficulty: 'MEDIUM' })),
  } }));
  await assert.rejects(() => generateQuestionPaper(input), { code: 'PF_DIFFICULTY_SHORTAGE' });
  assert.equal(writePaper.mock.callCount(), 0);
});
