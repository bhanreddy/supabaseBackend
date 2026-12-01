import test from 'node:test';
import assert from 'node:assert/strict';

import CurriculumAnalyticsService from '../services/curriculumCommandCenter/curriculumAnalyticsService.js';
import CoverageEngineService from '../services/curriculumCommandCenter/coverageEngineService.js';
import PacingEngineService from '../services/curriculumCommandCenter/pacingEngineService.js';
import TeacherExecutionService from '../services/curriculumCommandCenter/teacherExecutionService.js';
import MasteryAggregationService from '../services/curriculumCommandCenter/masteryAggregationService.js';
import MatrixEngineService from '../services/curriculumCommandCenter/matrixEngineService.js';
import ExceptionEngineService from '../services/curriculumCommandCenter/exceptionEngineService.js';
import AcademicPilotService from '../services/curriculumCommandCenter/academicPilotService.js';

const TEST_SCHOOL_ID = 1;

test('Integration: Filter options return valid cascading taxonomy for school 1', async () => {
  const filters = await CurriculumAnalyticsService.getFilterOptions(TEST_SCHOOL_ID);
  assert.equal(typeof filters, 'object');
  assert.equal(Array.isArray(filters.academic_years), true);
  assert.equal(Array.isArray(filters.terms), true);
  assert.equal(Array.isArray(filters.classes), true);
  assert.equal(Array.isArray(filters.sections), true);
  assert.equal(Array.isArray(filters.subjects), true);
  assert.equal(Array.isArray(filters.teachers), true);
});

test('Integration: Executive Overview returns all 4 primary KPI cards & exceptions', async () => {
  const overview = await CurriculumAnalyticsService.getExecutiveOverview({ schoolId: TEST_SCHOOL_ID });
  
  // Verify scope
  assert.equal(overview.scope.school_id, TEST_SCHOOL_ID);

  // 1. Coverage
  assert.equal(typeof overview.coverage.actual, 'number');
  assert.equal(typeof overview.coverage.expected, 'number');
  assert.equal(typeof overview.coverage.variance, 'number');
  assert.equal(typeof overview.coverage.status, 'string');
  assert.equal(typeof overview.coverage.tooltip, 'string');

  // 2. Pacing
  assert.equal(typeof overview.pacing.health_score, 'number');
  assert.equal(typeof overview.pacing.classes_behind, 'number');
  assert.equal(typeof overview.pacing.distribution, 'object');
  assert.equal(typeof overview.pacing.tooltip, 'string');

  // 3. Teacher Execution
  assert.equal(typeof overview.teacher_execution.completion_score, 'number');
  assert.equal(typeof overview.teacher_execution.overdue_lessons, 'number');
  assert.equal(typeof overview.teacher_execution.pending_evaluations, 'number');
  assert.equal(typeof overview.teacher_execution.tooltip, 'string');

  // 4. Mastery
  assert.equal(typeof overview.mastery.band, 'string');
  assert.equal(typeof overview.mastery.critical_gaps, 'number');
  assert.equal(typeof overview.mastery.tooltip, 'string');

  // Exceptions
  assert.equal(typeof overview.exceptions.critical, 'number');
  assert.equal(typeof overview.exceptions.high, 'number');
  assert.equal(typeof overview.exceptions.total_active, 'number');
});

test('Integration: Coverage Engine calculation returns valid structure', async () => {
  const coverage = await CoverageEngineService.calculateCoverage({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof coverage.actual, 'number');
  assert.equal(typeof coverage.expected, 'number');
  assert.equal(typeof coverage.variance, 'number');
});

test('Integration: Pacing Engine evaluates teaching velocity and capacity', async () => {
  const pacing = await PacingEngineService.calculatePacing({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof pacing.health_score, 'number');
  assert.equal(Array.isArray(pacing.plans), true);
  if (pacing.plans.length > 0) {
    const p = pacing.plans[0];
    assert.equal(typeof p.class_name, 'string');
    assert.equal(typeof p.subject_name, 'string');
    assert.equal(typeof p.instructional_days_remaining, 'number');
  }
});

test('Integration: Teacher Execution returns explainable completion score', async () => {
  const teachers = await TeacherExecutionService.calculateExecution({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof teachers.overall_completion_score, 'number');
  assert.equal(Array.isArray(teachers.teachers), true);
  if (teachers.teachers.length > 0) {
    const t = teachers.teachers[0];
    assert.equal(typeof t.teacher_name, 'string');
    assert.equal(typeof t.execution_score, 'number');
    assert.equal(typeof t.score_breakdown, 'object');
  }
});

test('Integration: Mastery Aggregation resolves student competency levels without false 0%', async () => {
  const mastery = await MasteryAggregationService.aggregateMastery({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof mastery.has_data, 'boolean');
  assert.equal(Array.isArray(mastery.critical_gaps), true);
  assert.equal(Array.isArray(mastery.competencies), true);
});

test('Integration: Matrix Engine classifies into 4 operational quadrants', async () => {
  const matrix = await MatrixEngineService.generateMatrix({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof matrix.summary, 'object');
  assert.equal(Array.isArray(matrix.quadrants.HEALTHY.items), true);
  assert.equal(Array.isArray(matrix.quadrants.LEARNING_EFFECTIVENESS_ISSUE.items), true);
  assert.equal(Array.isArray(matrix.quadrants.PACING_ISSUE.items), true);
  assert.equal(Array.isArray(matrix.quadrants.CRITICAL_INTERVENTION.items), true);
});

test('Integration: Exception Center returns active operational exceptions with actions', async () => {
  const exceptions = await ExceptionEngineService.listExceptions({ schoolId: TEST_SCHOOL_ID });
  assert.equal(typeof exceptions.counts.total_active, 'number');
  assert.equal(Array.isArray(exceptions.items), true);
});

test('Integration: Academic Pilot generates intervention recommendations requiring approval', async () => {
  const recommendations = await AcademicPilotService.listRecommendations({ schoolId: TEST_SCHOOL_ID });
  assert.equal(Array.isArray(recommendations), true);
  for (const rec of recommendations) {
    assert.equal(rec.requires_approval, true, 'Safety Invariant: Academic Pilot recommendations must ALWAYS require approval');
  }
});

test('Integration: Drilldown returns hierarchical node data', async () => {
  const drilldown = await CurriculumAnalyticsService.getDrilldown({ schoolId: TEST_SCHOOL_ID });
  assert.equal(Array.isArray(drilldown), true);
  if (drilldown.length > 0) {
    assert.equal(typeof drilldown[0].class_name, 'string');
    assert.equal(typeof drilldown[0].subject_name, 'string');
    assert.equal(Array.isArray(drilldown[0].items), true);
  }
});
