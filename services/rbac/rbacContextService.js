import sql from '../../db.js';

// In-memory cache for resolved user RBAC context (TTL: 60s)
const contextCache = new Map();
const CACHE_TTL_MS = 60 * 1000;

/**
 * Resolves the complete active authorization context for a user within a school tenant.
 * Uses a single zero-N+1 query with aggregated JSON to hydrate roles, scopes, and permissions.
 *
 * @param {Object} params
 * @param {string} params.userId - User UUID
 * @param {number|string} params.schoolId - Tenant School ID (integer)
 * @param {boolean} [params.forceRefresh=false] - Bypass cache
 * @returns {Promise<Object>} Resolved RBAC Context
 */
export async function resolveRbacContext({ userId, schoolId, forceRefresh = false }) {
  if (!userId) {
    return {
      authenticated: false,
      userId: null,
      schoolId: null,
      roles: [],
      roleCodes: [],
      permissions: new Set(),
      scopesByRole: new Map(),
      isManagement: false,
    };
  }

  const numericSchoolId = schoolId ? Number(schoolId) : null;
  const cacheKey = `${userId}:${numericSchoolId || 'global'}`;
  const now = Date.now();

  if (!forceRefresh) {
    const cached = contextCache.get(cacheKey);
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      return cached.context;
    }
  }

  try {
    const rows = await sql`
      SELECT 
        ura.id as assignment_id,
        ura.school_id,
        ura.scope_type,
        ura.scope_id,
        ura.valid_from,
        ura.valid_until,
        r.code as role_code,
        r.name as role_name,
        r.category as role_category,
        COALESCE(
          jsonb_agg(
            DISTINCT p.code
          ) FILTER (WHERE p.code IS NOT NULL), '[]'::jsonb
        ) as permissions
      FROM rbac_user_role_assignments ura
      JOIN rbac_roles r ON r.id = ura.role_id
      LEFT JOIN rbac_role_permissions rp ON rp.role_id = r.id
      LEFT JOIN rbac_permissions p ON p.id = rp.permission_id
      WHERE ura.user_id = ${userId}
        AND (${numericSchoolId}::int IS NULL OR ura.school_id IS NULL OR ura.school_id = ${numericSchoolId})
        AND ura.status = 'ACTIVE'
        AND now() >= ura.valid_from
        AND (ura.valid_until IS NULL OR now() <= ura.valid_until)
      GROUP BY ura.id, r.code, r.name, r.category;
    `;

    const roleCodes = new Set();
    const permissions = new Set();
    const scopesByRole = new Map();
    const roles = [];

    for (const row of rows) {
      roleCodes.add(row.role_code);
      roles.push({
        assignmentId: row.assignment_id,
        code: row.role_code,
        name: row.role_name,
        category: row.role_category,
        schoolId: row.school_id,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
      });

      if (!scopesByRole.has(row.role_code)) {
        scopesByRole.set(row.role_code, []);
      }
      scopesByRole.get(row.role_code).push({
        scopeType: row.scope_type,
        scopeId: row.scope_id,
      });

      const permsArray = Array.isArray(row.permissions) ? row.permissions : [];
      for (const p of permsArray) {
        permissions.add(p);
      }
    }

    const context = {
      authenticated: true,
      userId,
      schoolId: numericSchoolId,
      roles,
      roleCodes: Array.from(roleCodes),
      permissions,
      scopesByRole,
      isManagement: roleCodes.has('SCHOOL_MANAGEMENT') || roleCodes.has('SUPER_ADMIN'),
      hasPermission: (perm) => permissions.has(perm),
      hasRole: (role) => roleCodes.has(role),
    };

    contextCache.set(cacheKey, { context, timestamp: now });
    return context;
  } catch (err) {
    console.error('[RbacContextService] Error hydrating context:', err);
    return {
      authenticated: true,
      userId,
      schoolId: numericSchoolId,
      roles: [],
      roleCodes: [],
      permissions: new Set(),
      scopesByRole: new Map(),
      isManagement: false,
      hasPermission: () => false,
      hasRole: () => false,
      error: err.message,
    };
  }
}

/**
 * Invalidates cached context for a specific user and school.
 */
export function invalidateUserRbacContext(userId, schoolId = null) {
  if (!userId) return;
  if (schoolId) {
    contextCache.delete(`${userId}:${Number(schoolId)}`);
  } else {
    for (const key of contextCache.keys()) {
      if (key.startsWith(`${userId}:`)) {
        contextCache.delete(key);
      }
    }
  }
}
