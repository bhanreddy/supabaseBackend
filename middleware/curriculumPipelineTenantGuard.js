import { curriculumTenantScope } from './curriculumTenantScope.js';

/**
 * Pipeline Tenant Guard Middleware
 * Authenticated tenant enforcement across authentication,
 * parameters, query strings, and payload envelopes.
 * Administrative roles do not bypass tenant scope.
 */
export function curriculumPipelineTenantGuard(req, res, next) {
  // 1. Session Authentication Check
  if (!req.user) {
    return res.status(401).json({
      success: false,
      code: 'UNAUTHENTICATED',
      error: 'Authentication is required for curriculum import pipeline operations.'
    });
  }

  const {schoolId, error} = curriculumTenantScope(req);
  if (error) return res.status(403).json({success:false,code:'TENANT_VIOLATION',error});

  // 5. Require Appropriate Administrative / Import Permission
  const permissions = req.user.permissions || [];
  const roles = Array.isArray(req.user.roles) ? req.user.roles : [req.user.role || 'staff'];
  const hasPermission =
    permissions.includes('curriculum.import') ||
    permissions.includes('curriculum.manage') ||
    permissions.includes('curriculum.create') ||
    permissions.includes('academics.manage') ||
    roles.includes('admin') ||
    roles.includes('principal');

  if (!hasPermission) {
    return res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      error: 'Permission denied. Curriculum import requires curriculum.manage or academics.manage permission.'
    });
  }

  // 6. Bind Authoritative Tenant Scope and Actor
  req.schoolId = schoolId;
  req.actor = {
    id: req.user.internal_id || req.user.id,
    email: req.user.email || null
  };

  next();
}
