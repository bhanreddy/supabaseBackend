import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import CurriculumAnalyticsService from '../services/curriculumCommandCenter/curriculumAnalyticsService.js';
import CoverageEngineService from '../services/curriculumCommandCenter/coverageEngineService.js';
import PacingEngineService from '../services/curriculumCommandCenter/pacingEngineService.js';
import ExceptionEngineService from '../services/curriculumCommandCenter/exceptionEngineService.js';

const APPROVED_TEST_TENANT_ID = 1;
const FOREIGN_UNAUTHORIZED_TENANT_ID = 99999;

test('Tenant Isolation: Querying foreign school returns zero data / empty scope', async () => {
  // 1. Executive overview for foreign non-existent tenant
  const foreignOverview = await CurriculumAnalyticsService.getExecutiveOverview({
    schoolId: FOREIGN_UNAUTHORIZED_TENANT_ID
  });

  assert.equal(foreignOverview.scope.school_id, FOREIGN_UNAUTHORIZED_TENANT_ID);
  assert.equal(foreignOverview.coverage.has_data, false);
  assert.equal(foreignOverview.pacing.has_data, false);
  assert.equal(foreignOverview.mastery.has_data, false);
  assert.equal(foreignOverview.teacher_execution.total_teachers, 0);

  // 2. Exception list for foreign tenant
  const foreignExceptions = await ExceptionEngineService.listExceptions({
    schoolId: FOREIGN_UNAUTHORIZED_TENANT_ID
  });

  assert.equal(foreignExceptions.items.length, 0);
  assert.equal(foreignExceptions.counts.total_active, 0);

  // 3. Approved test tenant school_id = 1 retains valid data context
  const approvedFilter = await CurriculumAnalyticsService.getFilterOptions(APPROVED_TEST_TENANT_ID);
  assert.equal(Array.isArray(approvedFilter.academic_years), true);
  assert.equal(Array.isArray(approvedFilter.classes), true);
});

test('Tenant Safety: Database queries strictly scoped by parameter, never cross-polluting', async () => {
  // Query with school_id = 1
  const school1Pacing = await PacingEngineService.calculatePacing({
    schoolId: APPROVED_TEST_TENANT_ID
  });

  // Query with school_id = 99999
  const foreignPacing = await PacingEngineService.calculatePacing({
    schoolId: FOREIGN_UNAUTHORIZED_TENANT_ID
  });

  assert.notEqual(school1Pacing.plans.length, foreignPacing.plans.length);
  assert.equal(foreignPacing.plans.length, 0);
});
