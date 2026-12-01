import { curriculumTenantScope } from './curriculumTenantScope.js';
import { sendCurriculumError } from './curriculumEnvelope.js';

/**
 * Tenant Isolation & Test Tenant Safety Middleware
 * Adheres to Contract Sections 1 & 50.
 */
export function curriculumTenantGuard(req, res, next) {
  // 1. Session derivation
  if (!req.user) {
    return sendCurriculumError(res, 401, 'UNAUTHENTICATED', 'Authentication required for curriculum operations.');
  }

  const {schoolId, error} = curriculumTenantScope(req);
  if (error) return sendCurriculumError(res,403,'TENANT_VIOLATION',error);
  req.schoolId = schoolId;
  req.userId = req.user.internal_id || req.user.id;
  req.userRole = Array.isArray(req.user.roles) ? req.user.roles[0] : (req.user.role || 'staff');
  req.userPermissions = req.user.permissions || [];

  // 2. Client-supplied school_id stripping (Never trust client body or query)
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    delete req.body.school_id;
    delete req.body.schoolId;
  }
  // Optional explicit non-production allowlist. Staging has no implicit School 1 restriction.
  if (process.env.NODE_ENV !== 'production' && process.env.CURRICULUM_TEST_SCHOOL_ID) {
    const configured = Number(process.env.CURRICULUM_TEST_SCHOOL_ID);
    if (!Number.isSafeInteger(configured) || configured <= 0 || schoolId !== configured) {
      return sendCurriculumError(res,403,'TEST_TENANT_VIOLATION','Curriculum testing is restricted to the explicitly configured tenant.');
    }
  }

  next();
}
