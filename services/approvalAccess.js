const APPROVAL_TYPE_PERMISSIONS = Object.freeze({
  fee_underpayment: 'fee.underpayment.approve',
  leave: 'leaves.approve',
  concession: 'approvals.manage',
  expense: 'approvals.manage',
  marks_unlock: 'approvals.manage',
});

export function allowedApprovalTypes(user = {}) {
  const permissions = new Set(user.permissions || []);
  const types = Object.entries(APPROVAL_TYPE_PERMISSIONS)
    .filter(([, permission]) => permissions.has(permission))
    .map(([type]) => type);
  if (user.roles?.includes('admin')) types.push('fee_payment_deletion');
  return [...new Set(types)];
}
