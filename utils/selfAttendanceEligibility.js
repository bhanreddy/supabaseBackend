import { resolveDbRoleCode } from './roleCodes.js';

export const normalizeAttendanceRole = resolveDbRoleCode;

// Inputs are server-resolved role memberships, never request body role names.
export function eligibleAttendanceRoles(roles) {
  if (!Array.isArray(roles) || !roles.length) return [];
  const normalized = [...new Set(roles.map(normalizeAttendanceRole).filter(Boolean))];
  if (normalized.some(role => ['student', 'students', 'parent', 'parents'].includes(role))) return [];
  return normalized;
}
