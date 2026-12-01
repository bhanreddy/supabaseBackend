import sql from '../../db.js';

/**
 * Content Authorization Service (CONTENT-010, Section 20, 21, 22)
 * Evaluates fine-grained role-based permissions, multi-tenant isolation,
 * answer key restrictions, and publication state.
 */
class ContentAuthorizationService {
  /**
   * Evaluate whether a user is authorized to access an asset.
   */
  static async canAccessAsset({ schoolId = null, assetId, user = null, action = 'view' }) {
    const [asset] = await sql`
      SELECT * FROM public.content_assets WHERE id = ${assetId}
    `;

    if (!asset) {
      return { allowed: false, code: 'ASSET_NOT_FOUND', reason: 'Asset does not exist' };
    }

    // 1. PUBLIC Scope (brochures, public previews)
    if (asset.visibility === 'PUBLIC') {
      return { allowed: true, asset, reason: 'Asset is publicly accessible' };
    }

    // 2. Authentication Check
    if (!user) {
      return { allowed: false, code: 'UNAUTHENTICATED', reason: 'Authentication required for private asset' };
    }

    const userSchoolId = user.school_id || schoolId;
    const userRole = (user.role || 'student').toLowerCase();
    const isStaffOrAdmin = ['admin', 'teacher', 'staff', 'principal'].includes(userRole);

    // 3. Multi-Tenant Isolation (Section 41)
    // Global assets (school_id === null) are accessible across schools.
    // School-specific assets are restricted strictly to that school.
    if (asset.school_id !== null && asset.school_id !== Number(userSchoolId)) {
      return {
        allowed: false,
        code: 'TENANT_ISOLATION_VIOLATION',
        reason: 'Asset belongs to another school tenant'
      };
    }

    // 4. Lifecycle / Status Check (Section 19)
    // Students can only access PUBLISHED assets.
    // Staff/admins can view draft/processing assets for authoring/review.
    if (asset.status !== 'PUBLISHED' && !isStaffOrAdmin) {
      return {
        allowed: false,
        code: 'UNPUBLISHED_ASSET',
        reason: 'Asset is not yet published'
      };
    }

    // 5. Answer Key Protection (Section 21 & 40)
    // Invariant: NO STUDENT ACCESS TO ANSWER KEYS
    if (asset.asset_type === 'ANSWER_KEY' && !isStaffOrAdmin) {
      return {
        allowed: false,
        code: 'ANSWER_KEY_RESTRICTED',
        reason: 'Students are strictly forbidden from accessing answer keys'
      };
    }

    // 6. Access Rules in content_access_rules
    const rules = await sql`
      SELECT * FROM public.content_access_rules
      WHERE asset_id = ${assetId}
        AND (starts_at IS NULL OR starts_at <= now())
        AND (expires_at IS NULL OR expires_at >= now())
    `;

    if (rules.length > 0) {
      let matched = false;
      for (const rule of rules) {
        if (rule.scope_type === 'ROLE' && rule.role_id?.toLowerCase() === userRole) {
          matched = true;
          break;
        }
        if (rule.scope_type === 'ASSIGNED_STUDENT' && user.student_id && rule.student_id === user.student_id) {
          matched = true;
          break;
        }
        if (rule.scope_type === 'CLASS' && user.class_id && rule.class_id === user.class_id) {
          matched = true;
          break;
        }
      }

      if (!matched && !isStaffOrAdmin) {
        return {
          allowed: false,
          code: 'ACCESS_RULE_RESTRICTION',
          reason: 'User does not match targeted class, role, or assignment rule'
        };
      }
    }

    return { allowed: true, asset, reason: 'Access granted' };
  }
}

export default ContentAuthorizationService;
