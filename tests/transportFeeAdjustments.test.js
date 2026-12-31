import assert from 'node:assert/strict';
import test from 'node:test';

import { transportDueToStudentFee } from '../services/transportFeeService.js';

test('fully paid transport due remains visible as a paid student fee row', () => {
  const fee = transportDueToStudentFee({
    transport_fee_id: 'transport-fee-1',
    fee_amount: 1200,
    paid_amount: 1200,
    balance_due: 0,
    due_date: '2027-03-31',
    academic_year: '2026-27',
    fee_not_set: false,
  }, 'student-1');

  assert.equal(fee.id, 'transport-fee-1');
  assert.equal(fee.fee_type, 'Transport Fee');
  assert.equal(fee.status, 'paid');
  assert.equal(fee.amount_paid, 1200);
  assert.equal(fee.is_transport, true);
});

test('fully waived transport due remains visible so extra charges can be added', () => {
  const fee = transportDueToStudentFee({
    transport_fee_id: 'transport-fee-2',
    fee_amount: 0,
    paid_amount: 0,
    waived_amount: 1500,
    balance_due: 0,
    due_date: '2027-03-31',
    academic_year: '2026-27',
    fee_not_set: false,
  }, 'student-3');

  assert.ok(fee);
  assert.equal(fee.status, 'paid');
  assert.equal(fee.amount_due, 0);
  assert.equal(fee.amount_paid, 0);
});

test('transport fee without a configured stop fee is not added to the ledger', () => {
  const fee = transportDueToStudentFee({
    transport_fee_id: null,
    fee_amount: null,
    paid_amount: 0,
    balance_due: null,
    fee_not_set: true,
  }, 'student-2');

  assert.equal(fee, null);
});
