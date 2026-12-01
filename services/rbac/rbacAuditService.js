import sql from '../../db.js';

const SENSITIVE_KEYS = new Set([
  'password', 'password_hash', 'token', 'access_token', 'refresh_token',
  'jwt', 'secret', 'authorization', 'cookie', 'session', 'medical', 'answers',
  'pii', 'aadhaar', 'ssn'
]);

/**
 * Strips sensitive keys recursively from metadata or request details before logging.
 */
function sanitize(obj, depth = 0) {
  if (!obj || depth > 4) return obj;
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(item => sanitize(item, depth + 1));
  }

  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      clean[key] = '[REDACTED]';
    } else if (typeof value === 'object' && value !== null) {
      clean[key] = sanitize(value, depth + 1);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Asynchronously writes an audit log entry to rbac_audit_logs.
 * Non-blocking: never fails the primary request.
 */
export async function logRbacAudit({
  actorId = null,
  schoolId = null,
  action = 'AUTHORIZE',
  permissionCode = null,
  resourceType = null,
  resourceId = null,
  decision = 'DENY',
  reason = null,
  legacyDecision = null,
  rbacV2Decision = null,
  requestId = null,
  ipAddress = null,
  userAgent = null,
  metadata = {}
}) {
  try {
    const cleanMeta = sanitize(metadata);
    await sql`
      INSERT INTO public.rbac_audit_logs (
        actor_id,
        school_id,
        action,
        permission_code,
        resource_type,
        resource_id,
        decision,
        reason,
        legacy_decision,
        rbac_v2_decision,
        request_id,
        ip_address,
        user_agent,
        metadata
      ) VALUES (
        ${actorId},
        ${schoolId ? Number(schoolId) : null},
        ${action},
        ${permissionCode},
        ${resourceType},
        ${resourceId ? String(resourceId) : null},
        ${decision},
        ${reason},
        ${legacyDecision},
        ${rbacV2Decision},
        ${requestId},
        ${ipAddress},
        ${userAgent},
        ${sql.json(cleanMeta || {})}
      );
    `;
  } catch (err) {
    console.error('[RbacAuditService] Failed to record RBAC audit log:', err.message);
  }
}

export default {
  logRbacAudit,
};
