// Fixed aliases are part of the repository contract. Never interpolate client identifiers.
export const tuitionCollectionPredicate = `
  (t.refund_of IS NULL OR t.transaction_ref NOT LIKE 'VOID-%')
  AND NOT EXISTS (
    SELECT 1 FROM fee_transactions rev
    WHERE rev.school_id = t.school_id AND rev.refund_of = t.id
      AND rev.transaction_ref LIKE 'VOID-%'
  )
`;
export const transportCollectionPredicate = `
  tfp.refund_of IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM transport_fee_payments rev
    WHERE rev.school_id = tfp.school_id AND rev.refund_of = tfp.id
      AND rev.transaction_ref LIKE 'VOID-%'
  )
`;

export const studentFeeBalanceExpression = 'GREATEST(sf.amount_due - sf.discount - sf.amount_paid, 0)';
