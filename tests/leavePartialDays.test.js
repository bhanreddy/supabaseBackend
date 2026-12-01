import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLeaveDuration, leaveTotalDays, leaveWeightOnDate } from '../services/leaveDuration.js';

for (const [end, expected] of [['2026-11-18', 0.5], ['2026-11-19', 1.5], ['2026-11-20', 2.5], ['2026-11-21', 3.5]]) {
  test(`${expected} days contains exactly one selected half-day`, () => {
    const { value, error } = validateLeaveDuration({ start_date: '2026-11-18', end_date: end, half_day: true, half_day_date: end, half_day_period: 'afternoon' }, { allowMixedDays: true });
    assert.equal(error, undefined);
    assert.equal(leaveTotalDays(value), expected);
    assert.equal(leaveWeightOnDate(value, end), 0.5);
    if (end !== value.start_date) assert.equal(leaveWeightOnDate(value, value.start_date), 1);
  });
}

test('partial-day metadata is explicit, bounded by the request, and calendar-valid', () => {
  const base = { start_date: '2026-11-18', end_date: '2026-11-20', half_day: true, half_day_date: '2026-11-19', half_day_period: 'morning' };
  for (const change of [{ half_day_date: '2026-11-21' }, { half_day_period: 'unspecified' }, { half_day_period: null }, { half_day_date: null }, { start_date: '2026-02-30' }, { end_date: '2026-11-17' }, { half_day: 'yes' }]) {
    assert.ok(validateLeaveDuration({ ...base, ...change }, { allowMixedDays: true }).error, JSON.stringify(change));
  }
  assert.equal(validateLeaveDuration({ ...base, half_day: false }).value.half_day_date, null);
  assert.equal(validateLeaveDuration({ ...base, half_day: false }).value.half_day_period, null);
});

test('legacy single-date half-days retain their quantity without inventing a session', () => {
  const legacy = { start_date: '2026-11-18', end_date: '2026-11-18', half_day: true };
  assert.equal(leaveWeightOnDate(legacy, '2026-11-18'), 0.5);
  assert.equal(leaveTotalDays(legacy), 0.5);
  assert.deepEqual(validateLeaveDuration(legacy).value, {
    ...legacy, half_day_date: legacy.start_date, half_day_period: 'unspecified',
  });
  assert.ok(validateLeaveDuration({
    ...legacy, end_date: '2026-11-19', half_day_date: legacy.start_date, half_day_period: 'morning',
  }).error);
});

test('half-day weighting follows the selected date across month boundaries', () => {
  const leave = { startDate: '2026-11-30', endDate: '2026-12-02', halfDay: true, halfDayDate: '2026-12-01' };
  assert.equal(leaveWeightOnDate(leave, '2026-11-30'), 1);
  assert.equal(leaveWeightOnDate(leave, '2026-12-01'), 0.5);
  assert.equal(leaveWeightOnDate(leave, '2026-12-02'), 1);
  assert.equal(leaveWeightOnDate(leave, '2026-12-03'), 0);
});
