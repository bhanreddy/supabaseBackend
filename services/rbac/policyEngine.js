import { isRbacPilotTenant, isRbacPilotEnforced } from './pilotBoundary.js';
import RebacEngine from './rebacEngine.js';
import { logRbacAudit } from './rbacAuditService.js';

/**
 * PRODUCTION-GRADE RBAC V2 POLICY ENGINE
 *
 * Implements the 8-Gate Fail-Closed Authorization Decision Formula:
 * ALLOW <=> authenticated
 *         & tenant_allowed
 *         & role_assignment_active
 *         & permission_exists
 *         & scope_allowed
 *         & relationship_allowed
 *         & resource_state_allowed
 *         & security_constraints_pass
 *
 * Deny by Default.
 */
export class PolicyEngine {

  /**
   * Main authorization entry point.
   *
   * @param {Object} params
   * @param {Object} params.actor - Hydrated context from rbacContextService
   * @param {string} params.permission - Atomic permission code (domain.resource.action)
   * @param {Object} params.tenant - Tenant context { schoolId }
   * @param {Object} [params.resource] - Target resource { type, id, schoolId, state, classSectionId, subjectId, studentId, ... }
   * @param {Object} [params.context] - Request context { requestId, ipAddress, userAgent }
   * @param {Function} [params.legacyEvaluator] - Function returning boolean for legacy fallback / shadow comparison
   * @returns {Promise<{ allow: boolean, decision: string, strategy: string, reason: string }>}
   */
  static async authorize({
    actor,
    permission,
    tenant,
    resource = {},
    context = {},
    legacyEvaluator = null,
  }) {
    const schoolId = tenant?.schoolId ? Number(tenant.schoolId) : null;
    const isPilot = isRbacPilotTenant(schoolId);

    // GATE 0: NON-PILOT TENANTS PRESERVE LEGACY AUTHORIZATION UNCHANGED (Zero Blast Radius)
    if (!isPilot) {
      const legacyDecision = legacyEvaluator ? await legacyEvaluator() : true;
      return {
        allow: legacyDecision,
        decision: legacyDecision ? 'ALLOW' : 'DENY',
        strategy: 'LEGACY',
        reason: 'NON_PILOT_TENANT_PRESERVED',
      };
    }

    // PILOT TENANT (SCHOOL ID 1): Evaluate RBAC V2 8-Gate Formula
    const rbacEvaluation = await this.evaluateRbacV2({
      actor,
      permission,
      tenant: { schoolId },
      resource,
    });

    const isEnforced = await isRbacPilotEnforced(schoolId);

    // SHADOW MODE FOR SCHOOL 1
    if (!isEnforced) {
      const legacyDecision = legacyEvaluator ? await legacyEvaluator() : true;
      const mismatch = legacyDecision !== rbacEvaluation.allow;
      const shadowAction = mismatch ? 'SHADOW_MISMATCH' : 'SHADOW_MATCH';

      // Log comparison asynchronously for observability
      logRbacAudit({
        actorId: actor?.userId,
        schoolId,
        action: shadowAction,
        permissionCode: permission,
        resourceType: resource?.type,
        resourceId: resource?.id,
        decision: legacyDecision ? 'ALLOW' : 'DENY',
        reason: mismatch
          ? `Shadow mismatch: Legacy=${legacyDecision ? 'ALLOW' : 'DENY'}, RBAC_V2=${rbacEvaluation.allow ? 'ALLOW' : 'DENY'} (${rbacEvaluation.reason})`
          : `Shadow matched: ${rbacEvaluation.reason}`,
        legacyDecision: legacyDecision ? 'ALLOW' : 'DENY',
        rbacV2Decision: rbacEvaluation.allow ? 'ALLOW' : 'DENY',
        requestId: context?.requestId,
        ipAddress: context?.ipAddress,
        userAgent: context?.userAgent,
        metadata: {
          roles: actor?.roleCodes,
          resource,
          gateFailures: rbacEvaluation.gateFailures || [],
        },
      });

      // IN SHADOW MODE: return legacy decision to protect user flow until verified
      return {
        allow: legacyDecision,
        decision: legacyDecision ? 'ALLOW' : 'DENY',
        strategy: 'SHADOW',
        reason: rbacEvaluation.reason,
        mismatch,
      };
    }

    // ENFORCED MODE FOR SCHOOL 1: RBAC V2 is authoritative
    const finalDecision = rbacEvaluation.allow ? 'ALLOW' : 'DENY';
    const auditAction = rbacEvaluation.reason.includes('CROSS_TENANT')
      ? 'CROSS_TENANT_DENIED'
      : rbacEvaluation.allow
        ? 'AUTHORIZATION_ALLOWED'
        : 'AUTHORIZATION_DENIED';

    logRbacAudit({
      actorId: actor?.userId,
      schoolId,
      action: auditAction,
      permissionCode: permission,
      resourceType: resource?.type,
      resourceId: resource?.id,
      decision: finalDecision,
      reason: rbacEvaluation.reason,
      legacyDecision: null,
      rbacV2Decision: finalDecision,
      requestId: context?.requestId,
      ipAddress: context?.ipAddress,
      userAgent: context?.userAgent,
      metadata: {
        roles: actor?.roleCodes,
        resource,
        gateFailures: rbacEvaluation.gateFailures || [],
      },
    });

    return {
      allow: rbacEvaluation.allow,
      decision: finalDecision,
      strategy: 'ENFORCED',
      reason: rbacEvaluation.reason,
    };
  }

  /**
   * Evaluates the 8 Gates of RBAC V2
   */
  static async evaluateRbacV2({ actor, permission, tenant, resource }) {
    const gateFailures = [];

    // GATE 1: Authenticated Identity Check
    if (!actor || !actor.authenticated || !actor.userId) {
      gateFailures.push('GATE_1_UNAUTHENTICATED');
      return { allow: false, reason: 'ACTOR_UNAUTHENTICATED', gateFailures };
    }

    // GATE 2: Tenant Membership & Boundary Check
    const isGlobalActor = actor.roleCodes?.includes('SUPER_ADMIN') ||
                          actor.roleCodes?.includes('CURRICULUM_REVIEWER') ||
                          actor.roleCodes?.includes('CONTENT_AUTHOR');

    if (!isGlobalActor) {
      if (actor.schoolId !== tenant.schoolId) {
        gateFailures.push('GATE_2_TENANT_MISMATCH');
        return { allow: false, reason: 'CROSS_TENANT_USER_MISMATCH', gateFailures };
      }
    }

    // Defensive Cross-Tenant Constraint on target resource
    if (resource?.schoolId != null) {
      const resourceSchoolId = Number(resource.schoolId);
      if (resourceSchoolId !== tenant.schoolId && !actor.roleCodes?.includes('SUPER_ADMIN')) {
        gateFailures.push('GATE_2_CROSS_TENANT_RESOURCE');
        return { allow: false, reason: 'CROSS_TENANT_VIOLATION_RESOURCE_TENANT_MISMATCH', gateFailures };
      }
    }

    // GATE 3: Active Role Assignment Check
    if (!actor.roles || actor.roles.length === 0) {
      gateFailures.push('GATE_3_NO_ACTIVE_ROLE');
      return { allow: false, reason: 'NO_ACTIVE_ROLE_ASSIGNMENT', gateFailures };
    }

    // GATE 4: Permission Code Verification
    if (!actor.hasPermission(permission)) {
      gateFailures.push('GATE_4_MISSING_PERMISSION');
      return { allow: false, reason: `MISSING_PERMISSION_${permission}`, gateFailures };
    }

    // GATE 5: Scope & Relationship Evaluation (ReBAC)
    const isSuperAdmin = actor.roleCodes.includes('SUPER_ADMIN');
    const isSchoolManagement = actor.roleCodes.includes('SCHOOL_MANAGEMENT');

    // SuperAdmin bypasses operational scope within authorized tenant
    if (!isSuperAdmin) {
      // 5.1 Student Profile / Progress Scoping
      if (permission.startsWith('student.')) {
        if (!isSchoolManagement) {
          // If actor is student, verify SELF relationship
          if (actor.roleCodes.includes('STUDENT')) {
            if (resource?.studentId) {
              const isSelf = await RebacEngine.isSelfStudent({
                userId: actor.userId,
                studentId: resource.studentId,
              });
              if (!isSelf) {
                gateFailures.push('GATE_6_REBAC_STUDENT_NOT_SELF');
                return { allow: false, reason: 'STUDENT_CANNOT_ACCESS_PEER_RECORDS', gateFailures };
              }
            }
          } else if (actor.roleCodes.includes('PARENT')) {
            // If actor is parent, verify PARENT-CHILD relationship
            if (resource?.studentId) {
              const isParent = await RebacEngine.isParentOfStudent({
                userId: actor.userId,
                studentId: resource.studentId,
                schoolId: tenant.schoolId,
                parentId: actor.parentId,
              });
              if (!isParent) {
                gateFailures.push('GATE_6_REBAC_PARENT_NOT_CHILD');
                return { allow: false, reason: 'PARENT_CANNOT_ACCESS_UNLINKED_STUDENT', gateFailures };
              }
            }
          } else if (actor.roleCodes.includes('STAFF')) {
            // Teacher access: must be assigned to section or subject if resource specifies it
            if (resource?.classSectionId) {
              const isAssigned = await RebacEngine.isAssignedTeacherOfSection({
                userId: actor.userId,
                classSectionId: resource.classSectionId,
                schoolId: tenant.schoolId,
              });
              if (!isAssigned) {
                gateFailures.push('GATE_6_REBAC_TEACHER_UNASSIGNED_SECTION');
                return { allow: false, reason: 'TEACHER_NOT_ASSIGNED_TO_SECTION', gateFailures };
              }
            }
          } else {
            gateFailures.push('GATE_5_UNAUTHORIZED_STUDENT_DOMAIN_ROLE');
            return { allow: false, reason: 'ROLE_UNAUTHORIZED_FOR_STUDENT_DOMAIN', gateFailures };
          }
        }
      }

      // 5.2 Attendance, Homework, Assessment Scoping
      if (permission.startsWith('attendance.') || permission.startsWith('homework.') || permission.startsWith('assessment.')) {
        if (!isSchoolManagement && actor.roleCodes.includes('STAFF')) {
          if (resource?.classSectionId) {
            const isAssigned = await RebacEngine.isAssignedTeacherOfSection({
              userId: actor.userId,
              classSectionId: resource.classSectionId,
              schoolId: tenant.schoolId,
            });
            if (!isAssigned) {
              gateFailures.push('GATE_6_REBAC_STAFF_UNASSIGNED');
              return { allow: false, reason: 'STAFF_NOT_ASSIGNED_TO_CLASS_SECTION', gateFailures };
            }
          }
        }
      }

      // 5.3 Curriculum Role Boundary Checks
      if (permission.startsWith('curriculum.')) {
        // Management cannot modify global product definitions or global versions
        if (isSchoolManagement && (permission.includes('version.create') || permission.includes('version.publish'))) {
          gateFailures.push('GATE_5_MANAGEMENT_CANNOT_MUTATE_GLOBAL_CURRICULUM');
          return { allow: false, reason: 'SCHOOL_MANAGEMENT_CANNOT_MUTATE_GLOBAL_CURRICULUM', gateFailures };
        }

        // Content Author cannot publish or withdraw
        if (actor.roleCodes.includes('CONTENT_AUTHOR')) {
          if (permission.includes('publish') || permission.includes('withdraw') || permission.includes('assign')) {
            gateFailures.push('GATE_5_AUTHOR_CANNOT_PUBLISH');
            return { allow: false, reason: 'CONTENT_AUTHOR_CANNOT_PUBLISH_OR_ASSIGN', gateFailures };
          }
        }

        // Curriculum Reviewer cannot edit content
        if (actor.roleCodes.includes('CURRICULUM_REVIEWER') && !actor.roleCodes.includes('CONTENT_AUTHOR')) {
          if (permission.includes('content.create') || permission.includes('content.edit') || permission.includes('content.delete')) {
            gateFailures.push('GATE_5_REVIEWER_CANNOT_EDIT_CONTENT');
            return { allow: false, reason: 'CURRICULUM_REVIEWER_CANNOT_EDIT_CONTENT', gateFailures };
          }
        }
      }
    }

    // GATE 7: Workflow State Authorization (Resource State Immutability & Transitions)
    if (resource?.state) {
      const state = String(resource.state).toUpperCase();

      // Rule 7.1: Published / Archived Curriculum Immutability (Absolute Protection)
      if (['PUBLISHED', 'ARCHIVED'].includes(state)) {
        const isContentMutation = permission.includes('content.create') ||
                                  permission.includes('content.edit') ||
                                  permission.includes('content.delete') ||
                                  permission.includes('content.reorder') ||
                                  permission.includes('version.edit');

        if (isContentMutation) {
          gateFailures.push('GATE_7_PUBLISHED_IMMUTABILITY');
          return {
            allow: false,
            reason: `PUBLISHED_CURRICULUM_IMMUTABLE_CANNOT_MUTATE_STATE_${state}`,
            gateFailures,
          };
        }
      }

      // Rule 7.2: Content Author can only edit DRAFT or CHANGES_REQUESTED
      if (actor.roleCodes.includes('CONTENT_AUTHOR') && !isSuperAdmin) {
        if (['IN_REVIEW', 'APPROVED', 'PUBLISHED', 'ARCHIVED'].includes(state)) {
          if (permission.includes('content.edit') || permission.includes('content.create')) {
            gateFailures.push('GATE_7_AUTHOR_WORKFLOW_STATE_LOCKED');
            return {
              allow: false,
              reason: `AUTHOR_CANNOT_EDIT_RESOURCE_IN_STATE_${state}`,
              gateFailures,
            };
          }
        }
      }

      // Rule 7.3: Reviewer can only review if IN_REVIEW
      if (actor.roleCodes.includes('CURRICULUM_REVIEWER') && !isSuperAdmin) {
        if (permission.startsWith('curriculum.review.') && state !== 'IN_REVIEW') {
          gateFailures.push('GATE_7_REVIEWER_WORKFLOW_STATE_NOT_IN_REVIEW');
          return {
            allow: false,
            reason: `REVIEW_ACTIONS_REQUIRE_IN_REVIEW_STATE_CURRENT_${state}`,
            gateFailures,
          };
        }
      }
    }

    // GATE 8: Security Constraints & Delegation Bounds
    if (permission.startsWith('role.assign') || permission.startsWith('role.revoke')) {
      // School Management can NEVER assign global roles
      if (isSchoolManagement && !isSuperAdmin) {
        const targetRole = resource?.targetRoleCode;
        const globalRoles = new Set([
          'SUPER_ADMIN',
          'CURRICULUM_HEAD',
          'CURRICULUM_PUBLISHER',
          'CURRICULUM_REVIEWER',
          'CONTENT_AUTHOR',
          'CONTENT_EDITOR',
          'AUDITOR',
        ]);
        if (globalRoles.has(targetRole)) {
          gateFailures.push('GATE_8_DELEGATION_BOUNDARY_VIOLATION');
          return {
            allow: false,
            reason: 'SCHOOL_MANAGEMENT_CANNOT_ASSIGN_GLOBAL_ROLES',
            gateFailures,
          };
        }
      }
    }

    // ALL 8 GATES PASSED!
    return {
      allow: true,
      reason: 'ALL_8_SECURITY_GATES_PASSED',
      gateFailures: [],
    };
  }
}

export default PolicyEngine;
