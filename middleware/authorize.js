import { isRbacPilotTenant } from '../services/rbac/pilotBoundary.js';
import { resolveRbacContext } from '../services/rbac/rbacContextService.js';
import PolicyEngine from '../services/rbac/policyEngine.js';

/**
 * Creates an Express middleware that enforces an atomic RBAC V2 permission.
 *
 * ZERO-BLAST-RADIUS GUARANTEE:
 * - If req.school_id / req.user.schoolId != 1 (non-pilot tenant):
 *   Passes through to existing legacy authorization without modification.
 * - If schoolId == 1 (pilot tenant):
 *   Hydrates RBAC V2 context and evaluates PolicyEngine (Shadow or Enforced).
 *
 * @param {string} permissionCode - e.g. 'student.progress.view'
 * @param {Function} [resourceExtractor] - Optional (req) => Promise<resourceObject>
 */
export function requirePermission(permissionCode, resourceExtractor = null) {
  return async (req, res, next) => {
    // 1. Resolve Identity
    const userId = req.user?.internal_id || req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required', code: 'UNAUTHENTICATED' });
    }

    // 2. Resolve Tenant School ID
    const schoolId = req.user?.schoolId || req.school_id || req.query?.school_id || req.body?.school_id;

    // 3. Zero-Blast-Radius Pilot Boundary
    if (!isRbacPilotTenant(schoolId)) {
      // Non-pilot schools bypass RBAC V2 entirely and proceed to legacy authorization
      return next();
    }

    try {
      // 4. Hydrate RBAC V2 Context for School 1 (Single Zero-N+1 query with cache)
      const rbacContext = await resolveRbacContext({ userId, schoolId });
      req.rbacContext = rbacContext;

      // 5. Extract target resource attributes if provided
      let resource = {};
      if (resourceExtractor && typeof resourceExtractor === 'function') {
        resource = (await resourceExtractor(req)) || {};
      } else {
        // Default heuristic extraction from URL parameters
        resource = {
          studentId: req.params?.studentId || req.params?.student_id,
          classSectionId: req.params?.classSectionId || req.params?.class_section_id || req.params?.sectionId,
          subjectId: req.params?.subjectId || req.params?.subject_id,
          schoolId: req.params?.schoolId || req.params?.school_id || schoolId,
          state: req.body?.status || req.body?.state,
        };
      }

      // 6. Policy Engine Evaluation (8-Gate Fail-Closed)
      const result = await PolicyEngine.authorize({
        actor: rbacContext,
        permission: permissionCode,
        tenant: { schoolId: Number(schoolId) },
        resource,
        context: {
          requestId: req.headers['x-request-id'] || req.id,
          ipAddress: req.ip || req.connection?.remoteAddress,
          userAgent: req.headers['user-agent'],
        },
      });

      if (!result.allow) {
        return res.status(403).json({
          error: 'Forbidden: Insufficient permission or out of scope',
          code: 'RBAC_FORBIDDEN',
          permission: permissionCode,
          reason: result.reason,
        });
      }

      // Authorization passed
      next();
    } catch (err) {
      console.error(`[requirePermission] Unhandled error evaluating ${permissionCode}:`, err);
      // Fail-closed for pilot tenant
      return res.status(500).json({
        error: 'Internal authorization error',
        code: 'RBAC_EVALUATION_ERROR',
      });
    }
  };
}

/**
 * Helper middleware that requires any one of the specified permissions.
 */
export function requireAnyPermission(permissionCodes = [], resourceExtractor = null) {
  return async (req, res, next) => {
    const schoolId = req.user?.schoolId || req.school_id || req.query?.school_id || req.body?.school_id;
    if (!isRbacPilotTenant(schoolId)) {
      return next();
    }

    const userId = req.user?.internal_id || req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHENTICATED' });
    }

    try {
      const rbacContext = await resolveRbacContext({ userId, schoolId });
      req.rbacContext = rbacContext;

      let resource = {};
      if (resourceExtractor && typeof resourceExtractor === 'function') {
        resource = (await resourceExtractor(req)) || {};
      }

      for (const perm of permissionCodes) {
        const result = await PolicyEngine.authorize({
          actor: rbacContext,
          permission: perm,
          tenant: { schoolId: Number(schoolId) },
          resource,
          context: {
            requestId: req.headers['x-request-id'] || req.id,
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
          },
        });
        if (result.allow) {
          return next();
        }
      }

      return res.status(403).json({
        error: 'Forbidden: Missing any authorized permission',
        code: 'RBAC_FORBIDDEN',
        requiredPermissions: permissionCodes,
      });
    } catch (err) {
      console.error('[requireAnyPermission] Error:', err);
      return res.status(500).json({ error: 'Internal authorization error', code: 'RBAC_EVALUATION_ERROR' });
    }
  };
}

export default {
  requirePermission,
  requireAnyPermission,
};
