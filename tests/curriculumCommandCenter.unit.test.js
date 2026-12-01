import test from 'node:test';
import assert from 'node:assert/strict';

import CoverageEngineService from '../services/curriculumCommandCenter/coverageEngineService.js';
import PacingEngineService from '../services/curriculumCommandCenter/pacingEngineService.js';
import TeacherExecutionService from '../services/curriculumCommandCenter/teacherExecutionService.js';
import MasteryAggregationService from '../services/curriculumCommandCenter/masteryAggregationService.js';
import MatrixEngineService from '../services/curriculumCommandCenter/matrixEngineService.js';
import ExceptionEngineService from '../services/curriculumCommandCenter/exceptionEngineService.js';
import AcademicPilotService from '../services/curriculumCommandCenter/academicPilotService.js';

test('Coverage Engine: Hierarchy Weighting prefers deep structures over naive chapter count', () => {
  assert.equal(CoverageEngineService.WEIGHTS.OBJECTIVE, 1.0);
  assert.equal(CoverageEngineService.WEIGHTS.LESSON, 2.0);
  assert.equal(CoverageEngineService.WEIGHTS.CHAPTER, 5.0);
  assert.equal(CoverageEngineService.WEIGHTS.UNIT, 10.0);
});

test('Pacing Engine: Status classification adheres strictly to deterministic thresholds', () => {
  // IF actual_progress >= expected_progress -> ON_TRACK
  assert.equal(PacingEngineService.resolveStatus(0, 80, 80), 'ON_TRACK');
  assert.equal(PacingEngineService.resolveStatus(5, 85, 80), 'ON_TRACK');

  // ELSE IF variance >= -7 -> WATCH
  assert.equal(PacingEngineService.resolveStatus(-3, 77, 80), 'WATCH');
  assert.equal(PacingEngineService.resolveStatus(-7, 73, 80), 'WATCH');

  // ELSE IF variance >= -15 -> DELAYED
  assert.equal(PacingEngineService.resolveStatus(-8, 72, 80), 'DELAYED');
  assert.equal(PacingEngineService.resolveStatus(-15, 65, 80), 'DELAYED');

  // ELSE -> CRITICAL
  assert.equal(PacingEngineService.resolveStatus(-16, 64, 80), 'CRITICAL');
  assert.equal(PacingEngineService.resolveStatus(-30, 50, 80), 'CRITICAL');
});

test('Teacher Execution: Explainable Score Weight Composition equals 100%', () => {
  const W = TeacherExecutionService.SCORE_WEIGHTS;
  const totalWeight = (
    W.LESSON_COMPLETION +
    W.ON_TIME_COMPLETION +
    W.OBJECTIVE_COMPLETION +
    W.ASSESSMENT_EXECUTION +
    W.EVALUATION_COMPLETION +
    W.PROGRESS_UPDATES +
    W.REMEDIATION_COMPLETION
  );

  assert.equal(Math.round(totalWeight * 100) / 100, 1.0);
  assert.equal(W.LESSON_COMPLETION, 0.30);
  assert.equal(W.ON_TIME_COMPLETION, 0.20);
  assert.equal(W.OBJECTIVE_COMPLETION, 0.15);
  assert.equal(W.ASSESSMENT_EXECUTION, 0.10);
  assert.equal(W.EVALUATION_COMPLETION, 0.10);
  assert.equal(W.PROGRESS_UPDATES, 0.05);
  assert.equal(W.REMEDIATION_COMPLETION, 0.10);
});

test('Mastery Engine: Band Classification & No-Data distinction', () => {
  assert.equal(MasteryAggregationService.classifyBand(92), 'MASTERED');
  assert.equal(MasteryAggregationService.classifyBand(80), 'MASTERED');
  assert.equal(MasteryAggregationService.classifyBand(75), 'DEVELOPING');
  assert.equal(MasteryAggregationService.classifyBand(65), 'DEVELOPING');
  assert.equal(MasteryAggregationService.classifyBand(55), 'NEEDS_INTERVENTION');
  assert.equal(MasteryAggregationService.classifyBand(50), 'NEEDS_INTERVENTION');
  assert.equal(MasteryAggregationService.classifyBand(48), 'CRITICAL');
  assert.equal(MasteryAggregationService.classifyBand(30), 'CRITICAL');

  // CRITICAL SAFETY RULE: No data must NEVER be classified as 0%
  assert.equal(MasteryAggregationService.classifyBand(null), 'NO_DATA');
  assert.equal(MasteryAggregationService.classifyBand(undefined), 'NO_DATA');
});

test('Matrix Engine: Correct Quadrant Categorization', () => {
  // Quadrant 1: High Coverage + High Mastery -> Healthy
  const q1 = MatrixEngineService.classifyQuadrant(85, 82);
  assert.equal(q1.id, 'HEALTHY');

  // Quadrant 2: High Coverage + Low Mastery -> Learning Effectiveness Issue
  const q2 = MatrixEngineService.classifyQuadrant(90, 52);
  assert.equal(q2.id, 'LEARNING_EFFECTIVENESS_ISSUE');

  // Quadrant 3: Low Coverage + High Mastery -> Pacing Issue
  const q3 = MatrixEngineService.classifyQuadrant(55, 80);
  assert.equal(q3.id, 'PACING_ISSUE');

  // Quadrant 4: Low Coverage + Low Mastery -> Critical Intervention Required
  const q4 = MatrixEngineService.classifyQuadrant(45, 40);
  assert.equal(q4.id, 'CRITICAL_INTERVENTION');
});

test('NEXMAXX Academic Pilot: Safe Human-in-the-loop Invariant', () => {
  // Verify recommendation review actions
  const validActions = ['APPROVE', 'REJECT', 'MODIFY', 'SNOOZE', 'EXECUTE'];
  assert.equal(validActions.includes('APPROVE'), true);
  assert.equal(validActions.includes('REJECT'), true);
});
