import sql from '../db.js';
import { eligibleAttendanceRoles } from '../utils/selfAttendanceEligibility.js';
import { enforceStaffDeviceProof } from '../services/staffDeviceService.js';
import { readStaffDevicePublicKey } from '../utils/staffDeviceHeaders.js';

export function selfAttendanceAccess({ delegatedRead = false } = {}) {
  return async (req, res, next) => {
    try {
      if (!req.user?.person_id || !req.schoolId) return res.status(401).json({ error: 'Sign in to your school account.', code: 'UNAUTHORIZED' });
      if (req.headers['x-active-context'] && !req.activeContext) return res.status(403).json({ error: 'Select a valid portal context.', code: 'CONTEXT_INVALID' });
      if (req.staffPortalAccess && !delegatedRead) return res.status(403).json({ error: 'Self-attendance cannot be performed through View As.', code: 'SELF_ATTENDANCE_DELEGATED' });
      const roles = eligibleAttendanceRoles(req.user.roles);
      if (!roles.length) return res.status(403).json({ error: 'This portal cannot access employee self-attendance.', code: 'SELF_ATTENDANCE_FORBIDDEN' });
      const registered = await sql`SELECT DISTINCT lower(trim(r.code)) AS code FROM roles r
        JOIN user_roles ur ON ur.role_id = r.id AND ur.school_id = r.school_id AND ur.deleted_at IS NULL
        JOIN users u ON u.id = ur.user_id AND u.school_id = ur.school_id AND u.deleted_at IS NULL AND u.account_status = 'active'
        JOIN persons p ON p.id = u.person_id AND p.school_id = u.school_id AND p.deleted_at IS NULL
        WHERE r.school_id = ${req.schoolId} AND r.deleted_at IS NULL
          AND u.id = ${req.user.internal_id || req.user.id} AND u.person_id = ${req.user.person_id}
          AND lower(trim(r.code)) = ANY(${roles})`;
      if (!registered.length || registered.length !== roles.length) return res.status(403).json({ error: 'A registered school role is required.', code: 'SELF_ATTENDANCE_FORBIDDEN' });
      next();
    } catch (error) { next(error); }
  };
}

// Run after active-context and delegated-identity resolution, for every role.
export async function requireAttendanceDeviceProof(req, res, next) {
  try {
    const proof = await enforceStaffDeviceProof({
      schoolId: req.schoolId, userId: req.user.internal_id || req.user.id,
      personId: req.user.person_id, publicKey: readStaffDevicePublicKey(req.headers),
      installationId: req.headers['x-device-id'] || null,
      proofTimestamp: req.headers['x-device-proof-timestamp'] || null,
      proofNonce: req.headers['x-device-proof-nonce'] || null,
      proofSignature: req.headers['x-device-proof'] || null,
      method: req.method,
      path: String(req.originalUrl).split('?')[0].replace(/^\/api\/v1/, '').replace(/^\/api/, ''),
      requireRegistration: true,
    });
    if (!proof.required) return res.status(403).json({ error: 'An approved phone is required for self-attendance.', code: 'DEVICE_NOT_APPROVED' });
    next();
  } catch (error) {
    res.status(403).json({ error: error.message, code: error.code || 'INVALID_DEVICE_PROOF' });
  }
}
