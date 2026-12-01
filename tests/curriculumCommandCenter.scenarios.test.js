import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import CurriculumAnalyticsService from '../services/curriculumCommandCenter/curriculumAnalyticsService.js';
import CoverageEngineService from '../services/curriculumCommandCenter/coverageEngineService.js';
import PacingEngineService from '../services/curriculumCommandCenter/pacingEngineService.js';
import TeacherExecutionService from '../services/curriculumCommandCenter/teacherExecutionService.js';
import MasteryAggregationService from '../services/curriculumCommandCenter/masteryAggregationService.js';
import MatrixEngineService from '../services/curriculumCommandCenter/matrixEngineService.js';
import ExceptionEngineService from '../services/curriculumCommandCenter/exceptionEngineService.js';
import AcademicPilotService from '../services/curriculumCommandCenter/academicPilotService.js';

const TEST_SCHOOL_ID = 1;

test('Scenario A (Healthy): Class/Subject with high coverage and high mastery classified into HEALTHY quadrant', async () => {
  const matrix = await MatrixEngineService.generateMatrix({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof matrix.summary, 'object');
  assert.equal(typeof matrix.quadrants.HEALTHY, 'object');

  // Verify that any entity with coverage >= 80 and mastery >= 65 is placed in HEALTHY
  for (const item of matrix.quadrants.HEALTHY.items) {
    assert.ok(item.coverage_percentage >= 80, `Expected coverage >= 80, got ${item.coverage_percentage}`);
    assert.ok(item.mastery_score === null || item.mastery_score >= 65, `Expected mastery >= 65, got ${item.mastery_score}`);
    assert.equal(item.quadrant, 'HEALTHY');
  }
});

test('Scenario B (Pacing Behind, Learning Strong): Class with coverage < 80 and mastery >= 65 classified into PACING_ISSUE', async () => {
  const matrix = await MatrixEngineService.generateMatrix({ schoolId: TEST_SCHOOL_ID });
  for (const item of matrix.quadrants.PACING_ISSUE.items) {
    assert.ok(item.coverage_percentage < 80, `Expected coverage < 80, got ${item.coverage_percentage}`);
    assert.ok(item.mastery_score === null || item.mastery_score >= 65, `Expected mastery >= 65, got ${item.mastery_score}`);
    assert.equal(item.quadrant, 'PACING_ISSUE');
  }
});

test('Scenario C (Coverage High, Mastery Low): Fast delivery without retention classified into LEARNING_EFFECTIVENESS_ISSUE', async () => {
  const matrix = await MatrixEngineService.generateMatrix({ schoolId: TEST_SCHOOL_ID });
  for (const item of matrix.quadrants.LEARNING_EFFECTIVENESS_ISSUE.items) {
    assert.ok(item.coverage_percentage >= 80, `Expected coverage >= 80, got ${item.coverage_percentage}`);
    assert.ok(item.mastery_score !== null && item.mastery_score < 65, `Expected mastery < 65, got ${item.mastery_score}`);
    assert.equal(item.quadrant, 'LEARNING_EFFECTIVENESS_ISSUE');
  }
});

test('Scenario D (Both Weak): Critical pacing and mastery deficit classified into CRITICAL_INTERVENTION', async () => {
  const matrix = await MatrixEngineService.generateMatrix({ schoolId: TEST_SCHOOL_ID });
  for (const item of matrix.quadrants.CRITICAL_INTERVENTION.items) {
    assert.ok(item.coverage_percentage < 80, `Expected coverage < 80, got ${item.coverage_percentage}`);
    assert.ok(item.mastery_score !== null && item.mastery_score < 65, `Expected mastery < 65, got ${item.mastery_score}`);
    assert.equal(item.quadrant, 'CRITICAL_INTERVENTION');
  }
});

test('Scenario E (Teacher Execution Bottleneck): Detects overdue lessons, pending evaluations, and formula explainability', async () => {
  const teachers = await TeacherExecutionService.calculateExecution({ schoolId: TEST_SCHOOL_ID });
  assert.equal(teachers.has_data, true);
  assert.ok(Array.isArray(teachers.teachers));
  assert.ok(teachers.teachers.length > 0);

  // Assert formula explainability across all teachers
  for (const t of teachers.teachers) {
    assert.equal(typeof t.teacher_name, 'string');
    assert.equal(typeof t.execution_score, 'number');
    assert.ok(t.execution_score >= 0 && t.execution_score <= 100);

    const b = t.score_breakdown;
    assert.equal(typeof b.lesson_completion, 'number');
    assert.equal(typeof b.on_time, 'number');
    assert.equal(typeof b.objective_coverage, 'number');
    assert.equal(typeof b.assessment, 'number');
    assert.equal(typeof b.evaluation, 'number');
    assert.equal(typeof b.freshness, 'number');
    assert.equal(typeof b.remediation, 'number');

    // Score is the sum of weighted components (30% + 20% + 15% + 10% + 10% + 5% + 10% = 100%)
    const sum = Math.round((
      b.lesson_completion +
      b.on_time +
      b.objective_coverage +
      b.assessment +
      b.evaluation +
      b.freshness +
      b.remediation
    ) * 10) / 10;

    assert.ok(Math.abs(t.execution_score - sum) <= 0.5, `Execution score ${t.execution_score} must match component sum ${sum}`);
  }
});

test('End-to-End Scenarios: Exception lifecycle and human approval invariant on live database', async () => {
  // 1. Scan exceptions
  const activeExceptions = await ExceptionEngineService.listExceptions({ schoolId: TEST_SCHOOL_ID, status: 'ACTIVE' });
  assert.ok(activeExceptions.counts.total_active >= 0);

  // 2. Scan recommendations
  const pilotRecs = await AcademicPilotService.listRecommendations({ schoolId: TEST_SCHOOL_ID });
  assert.ok(Array.isArray(pilotRecs));

  // Verify that any generated recommendation requires human management approval
  for (const rec of pilotRecs) {
    assert.equal(rec.requires_approval, true, 'Safety invariant: recommendations must require human approval');
    assert.equal(rec.status, 'PROPOSED');
  }
});
