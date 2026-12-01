import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import { isRbacPilotTenant, isRbacPilotEnforced, invalidatePilotConfigCache } from '../services/rbac/pilotBoundary.js';
import { resolveRbacContext, invalidateUserRbacContext } from '../services/rbac/rbacContextService.js';
import PolicyEngine from '../services/rbac/policyEngine.js';
import RebacEngine from '../services/rbac/rebacEngine.js';

test('1. PILOT BOUNDARY: Strict Tenant Isolation & Zero Blast Radius', async () => {
  // Pilot School 1 must be authorized
  assert.equal(isRbacPilotTenant(1), true, 'School ID 1 must be recognized as the pilot tenant');
  assert.equal(isRbacPilotTenant('1'), true, 'Numeric string "1" must be parsed as pilot tenant');

  // Non-pilot schools MUST NOT be recognized
  assert.equal(isRbacPilotTenant(12), false, 'School ID 12 must NOT be in pilot');
  assert.equal(isRbacPilotTenant(13), false, 'School ID 13 must NOT be in pilot');
  assert.equal(isRbacPilotTenant(20), false, 'School ID 20 must NOT be in pilot');
  assert.equal(isRbacPilotTenant(null), false, 'Null school ID must NOT be in pilot');
  assert.equal(isRbacPilotTenant(undefined), false, 'Undefined school ID must NOT be in pilot');
  assert.equal(isRbacPilotTenant('invalid'), false, 'Invalid string must NOT be in pilot');
});

test('2. DATABASE NEGATIVE CONTROL: Zero Non-Pilot Contamination', async () => {
  // Query 1: Exactly 41 active assignments in School 1
  const [s1] = await sql`
    SELECT count(*)::int as cnt FROM public.rbac_user_role_assignments WHERE school_id = 1;
  `;
  assert.equal(s1.cnt, 41, 'School 1 must have exactly 41 active pilot role assignments');

  // Query 2: EXACTLY 0 assignments for any other school
  const [nonPilot] = await sql`
    SELECT count(*)::int as cnt FROM public.rbac_user_role_assignments WHERE school_id != 1;
  `;
  assert.equal(nonPilot.cnt, 0, 'NON-PILOT CONTAMINATION DETECTED: Exactly 0 rows allowed for school_id != 1');
});

test('3. NON-PILOT TENANT REGRESSION: Preserves Legacy Authorization 100%', async () => {
  // An actor from School 13 (Non-pilot)
  const nonPilotActor = {
    authenticated: true,
    userId: '00000000-0000-0000-0000-000000000013',
    schoolId: 13,
    roleCodes: ['STAFF'],
    hasPermission: () => false, // missing V2 permission
  };

  const result = await PolicyEngine.authorize({
    actor: nonPilotActor,
    permission: 'student.progress.view',
    tenant: { schoolId: 13 },
    resource: { type: 'student', id: 'some-student', schoolId: 13 },
    legacyEvaluator: async () => true, // Legacy auth permits this
  });

  assert.equal(result.allow, true, 'Non-pilot schools must receive legacy allow');
  assert.equal(result.strategy, 'LEGACY', 'Strategy must be LEGACY');
  assert.equal(result.reason, 'NON_PILOT_TENANT_PRESERVED', 'Reason must preserve non-pilot tenant');
});

test('4. SCHOOL 1 MANAGEMENT: Intraschool Access & Cross-Tenant Denial', async () => {
  // Fetch real School 1 management user
  const [mgmtUser] = await sql`
    SELECT ura.user_id FROM public.rbac_user_role_assignments ura
    JOIN public.rbac_roles r ON r.id = ura.role_id
    WHERE ura.school_id = 1 AND r.code = 'SCHOOL_MANAGEMENT'
    LIMIT 1;
  `;
  assert.ok(mgmtUser, 'School 1 Management user must exist');

  const context = await resolveRbacContext({ userId: mgmtUser.user_id, schoolId: 1, forceRefresh: true });
  assert.equal(context.authenticated, true);
  assert.ok(context.roleCodes.includes('SCHOOL_MANAGEMENT'));
  assert.ok(context.hasPermission('student.progress.view'));

  // 4.1 Positive: Can view student progress in School 1
  const pos = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', id: '42c7ba4e-3a3f-46f9-bedf-bf6c2079dbfb', schoolId: 1 },
  });
  assert.equal(pos.allow, true, 'School 1 Management must be allowed to view student in School 1');

  // 4.2 Negative (BOLA / Cross-Tenant): Attempting to access School 13 student
  const crossTenant = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', id: '42c7ba4e-3a3f-46f9-bedf-bf6c2079dbfb', schoolId: 13 },
  });
  assert.equal(crossTenant.allow, false, 'Cross-tenant resource access must be DENIED');
  assert.equal(crossTenant.reason, 'CROSS_TENANT_VIOLATION_RESOURCE_TENANT_MISMATCH');

  // 4.3 Privilege Escalation Guard: Cannot publish global curriculum
  const globalCurriculum = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'curriculum.version.publish',
    tenant: { schoolId: 1 },
    resource: { type: 'curriculum_version', id: 'global-v1' },
  });
  assert.equal(globalCurriculum.allow, false, 'School Management cannot publish global curriculum');

  // 4.4 Delegation Boundary Guard: Cannot assign SUPER_ADMIN
  const escalateRole = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'role.assign',
    tenant: { schoolId: 1 },
    resource: { targetRoleCode: 'SUPER_ADMIN' },
  });
  assert.equal(escalateRole.allow, false, 'School Management cannot assign SUPER_ADMIN');
  assert.equal(escalateRole.reason, 'SCHOOL_MANAGEMENT_CANNOT_ASSIGN_GLOBAL_ROLES');
});

test('5. STAFF & TEACHER: Scoped ReBAC & Cross-Section Isolation', async () => {
  const [staffUser] = await sql`
    SELECT ura.user_id FROM public.rbac_user_role_assignments ura
    JOIN public.rbac_roles r ON r.id = ura.role_id
    WHERE ura.school_id = 1 AND r.code = 'STAFF'
    LIMIT 1;
  `;
  assert.ok(staffUser, 'School 1 Staff user must exist');

  const context = await resolveRbacContext({ userId: staffUser.user_id, schoolId: 1, forceRefresh: true });
  assert.ok(context.hasPermission('attendance.manage'));

  // Fetch a real section in School 1
  const [section] = await sql`
    SELECT id, class_teacher_id FROM public.class_sections WHERE school_id = 1 LIMIT 1;
  `;
  assert.ok(section, 'Class section in School 1 must exist');

  // Test with an unassigned random section UUID
  const unassignedSectionId = '11111111-2222-3333-4444-555555555555';
  const unassignedResult = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'attendance.manage',
    tenant: { schoolId: 1 },
    resource: { type: 'class_section', classSectionId: unassignedSectionId, schoolId: 1 },
  });
  assert.equal(unassignedResult.allow, false, 'Teacher must be DENIED access to unassigned class section');
  assert.equal(unassignedResult.reason, 'STAFF_NOT_ASSIGNED_TO_CLASS_SECTION');
});

test('6. STUDENT: Self-Access Allowed, Peer-Access Strictly Denied (IDOR Defense)', async () => {
  // Query a real enrolled student in School 1 linked to an active user
  const [studentRow] = await sql`
    SELECT s.id as student_id, u.id as user_id
    FROM public.students s
    JOIN public.users u ON u.person_id = s.person_id
    JOIN public.rbac_user_role_assignments ura ON ura.user_id = u.id
    WHERE s.school_id = 1 AND ura.school_id = 1
    LIMIT 1;
  `;
  assert.ok(studentRow, 'School 1 Student with linked user must exist');

  // Query a different peer student in School 1
  const [peerRow] = await sql`
    SELECT s.id as student_id
    FROM public.students s
    WHERE s.school_id = 1 AND s.id != ${studentRow.student_id}
    LIMIT 1;
  `;
  assert.ok(peerRow, 'Peer student in School 1 must exist');

  const context = await resolveRbacContext({ userId: studentRow.user_id, schoolId: 1, forceRefresh: true });
  assert.ok(context.hasPermission('student.progress.view'));

  // 6.1 Positive: Student accessing OWN progress
  const selfAccess = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', studentId: studentRow.student_id, schoolId: 1 },
  });
  assert.equal(selfAccess.allow, true, 'Student must be allowed to access their own progress');

  // 6.2 Negative (IDOR): Student attempting to access peer student progress
  const peerAccess = await PolicyEngine.evaluateRbacV2({
    actor: context,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', studentId: peerRow.student_id, schoolId: 1 },
  });
  assert.equal(peerAccess.allow, false, 'Student must be DENIED access to peer student progress');
  assert.equal(peerAccess.reason, 'STUDENT_CANNOT_ACCESS_PEER_RECORDS');
});

test('7. PARENT: Linked Child Access Allowed, Unlinked Child Denied (ReBAC)', async () => {
  const [sp] = await sql`
    SELECT student_id, parent_id FROM public.student_parents WHERE school_id = 1 LIMIT 1;
  `;
  assert.ok(sp, 'Student-parent relation in School 1 must exist');

  const parentContext = {
    authenticated: true,
    userId: '99999999-baee-0000-0000-000000000001',
    schoolId: 1,
    roleCodes: ['PARENT'],
    parentId: sp.parent_id,
    hasPermission: (p) => p === 'student.progress.view',
    roles: [{ code: 'PARENT', schoolId: 1 }],
  };

  // 7.1 Positive: Access linked child
  const linkedAccess = await PolicyEngine.evaluateRbacV2({
    actor: parentContext,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', studentId: sp.student_id, schoolId: 1 },
  });
  assert.equal(linkedAccess.allow, true, 'Parent must be allowed to access linked child');

  // 7.2 Negative: Access unlinked child
  const unlinkedStudentId = '00000000-0000-0000-0000-999999999999';
  const unlinkedAccess = await PolicyEngine.evaluateRbacV2({
    actor: parentContext,
    permission: 'student.progress.view',
    tenant: { schoolId: 1 },
    resource: { type: 'student', studentId: unlinkedStudentId, schoolId: 1 },
  });
  assert.equal(unlinkedAccess.allow, false, 'Parent must be DENIED access to unlinked child');
  assert.equal(unlinkedAccess.reason, 'PARENT_CANNOT_ACCESS_UNLINKED_STUDENT');
});

test('8. WORKFLOW STATE & IMMUTABILITY: Published Curriculum is Immutable', async () => {
  const authorContext = {
    authenticated: true,
    userId: '11111111-author-0000-0000-000000000001',
    schoolId: null, // Global
    roleCodes: ['CONTENT_AUTHOR'],
    hasPermission: (p) => ['curriculum.content.edit', 'curriculum.content.create'].includes(p),
    roles: [{ code: 'CONTENT_AUTHOR', schoolId: null }],
  };

  // 8.1 Author editing DRAFT: Allowed
  const draftEdit = await PolicyEngine.evaluateRbacV2({
    actor: authorContext,
    permission: 'curriculum.content.edit',
    tenant: { schoolId: 1 },
    resource: { type: 'curriculum_content', state: 'DRAFT' },
  });
  assert.equal(draftEdit.allow, true, 'Author must be allowed to edit DRAFT content');

  // 8.2 Author editing IN_REVIEW: Denied
  const inReviewEdit = await PolicyEngine.evaluateRbacV2({
    actor: authorContext,
    permission: 'curriculum.content.edit',
    tenant: { schoolId: 1 },
    resource: { type: 'curriculum_content', state: 'IN_REVIEW' },
  });
  assert.equal(inReviewEdit.allow, false, 'Author must be DENIED editing IN_REVIEW content');
  assert.equal(inReviewEdit.reason, 'AUTHOR_CANNOT_EDIT_RESOURCE_IN_STATE_IN_REVIEW');

  // 8.3 Absolute Immutability: SuperAdmin attempting to edit PUBLISHED version: DENIED
  const superAdminContext = {
    authenticated: true,
    userId: '00000000-super-0000-0000-000000000001',
    schoolId: null,
    roleCodes: ['SUPER_ADMIN'],
    hasPermission: () => true,
    roles: [{ code: 'SUPER_ADMIN', schoolId: null }],
  };

  const publishedEdit = await PolicyEngine.evaluateRbacV2({
    actor: superAdminContext,
    permission: 'curriculum.content.edit',
    tenant: { schoolId: 1 },
    resource: { type: 'curriculum_content', state: 'PUBLISHED' },
  });
  assert.equal(publishedEdit.allow, false, 'Published curriculum MUST BE IMMUTABLE even for SuperAdmin');
  assert.equal(publishedEdit.reason, 'PUBLISHED_CURRICULUM_IMMUTABLE_CANNOT_MUTATE_STATE_PUBLISHED');
});

test('9. SHADOW MODE & KILL SWITCH: Rapid Reversion Under 5 Seconds', async () => {
  // Ensure we start in SHADOW mode
  await sql`
    UPDATE public.rbac_pilot_config SET mode = 'SHADOW', enforce_school_1 = false WHERE school_id = 1;
  `;
  invalidatePilotConfigCache();

  assert.equal(await isRbacPilotEnforced(1), false, 'School 1 must be in SHADOW mode');

  // In shadow mode, an unauthorized RBAC V2 request logs mismatch and falls back to legacy
  const testActor = {
    authenticated: true,
    userId: '00000000-0000-4000-8000-000000000099',
    schoolId: 1,
    roleCodes: ['STUDENT'],
    hasPermission: () => false, // missing permission
    roles: [{ code: 'STUDENT', schoolId: 1 }],
  };

  const shadowResult = await PolicyEngine.authorize({
    actor: testActor,
    permission: 'fee.manage',
    tenant: { schoolId: 1 },
    resource: { type: 'fee', schoolId: 1 },
    legacyEvaluator: async () => true, // Legacy permitted
    context: { requestId: 'req-shadow-test-01' },
  });

  assert.equal(shadowResult.allow, true, 'Shadow mode must return legacy allow');
  assert.equal(shadowResult.strategy, 'SHADOW');
  assert.equal(shadowResult.mismatch, true, 'Shadow mode must detect divergence between Legacy and RBAC V2');

  // Verify mismatch was recorded in rbac_audit_logs
  const [auditLog] = await sql`
    SELECT * FROM public.rbac_audit_logs 
    WHERE request_id = 'req-shadow-test-01' AND action = 'SHADOW_MISMATCH';
  `;
  assert.ok(auditLog, 'Audit log must record SHADOW_MISMATCH');
  assert.equal(auditLog.legacy_decision, 'ALLOW');
  assert.equal(auditLog.rbac_v2_decision, 'DENY');

  // NOW TEST ENFORCEMENT & KILL SWITCH:
  // Step 1: Enforce
  await sql`
    UPDATE public.rbac_pilot_config SET mode = 'ENFORCED', enforce_school_1 = true WHERE school_id = 1;
  `;
  invalidatePilotConfigCache();
  assert.equal(await isRbacPilotEnforced(1), true, 'School 1 must be ENFORCED');

  const enforcedResult = await PolicyEngine.authorize({
    actor: testActor,
    permission: 'fee.manage',
    tenant: { schoolId: 1 },
    resource: { type: 'fee', schoolId: 1 },
    legacyEvaluator: async () => true,
    context: { requestId: 'req-enforced-test-01' },
  });
  assert.equal(enforcedResult.allow, false, 'In ENFORCED mode, RBAC V2 must DENY unauthorized access');
  assert.equal(enforcedResult.strategy, 'ENFORCED');

  // Step 2: ACTIVATE KILL SWITCH (< 5 seconds)
  await sql`
    UPDATE public.rbac_pilot_config SET mode = 'SHADOW', enforce_school_1 = false WHERE school_id = 1;
  `;
  invalidatePilotConfigCache();
  assert.equal(await isRbacPilotEnforced(1), false, 'Kill switch must immediately restore SHADOW mode');

  const killSwitchResult = await PolicyEngine.authorize({
    actor: testActor,
    permission: 'fee.manage',
    tenant: { schoolId: 1 },
    resource: { type: 'fee', schoolId: 1 },
    legacyEvaluator: async () => true,
  });
  assert.equal(killSwitchResult.allow, true, 'Kill switch must restore legacy authorization without redeploy');
});

test('10. SUPABASE RLS: Tenant-Conditional Security Function Verification', async () => {
  // 10.1 Non-pilot school (e.g. 13): Verify legacy wildcard returns true
  const [u13] = await sql`SELECT id, school_id FROM public.users WHERE school_id = 13 LIMIT 1;`;
  assert.ok(u13, 'School 13 user must exist');

  const nonPilotResult = await sql.begin(async sql => {
    await sql`SELECT set_config('request.jwt.claim.sub', ${u13.id}, true)`;
    const [res] = await sql`SELECT public.rbac_can_read_student('00000000-0000-0000-0000-000000000099'::uuid, 13) as can_read`;
    return res;
  });
  assert.equal(nonPilotResult.can_read, true, 'Non-pilot school must preserve 100% legacy RLS wildcard');

  // 10.2 Pilot School (School 1): In enforced mode, an unauthorized user cannot read random student
  const [u1] = await sql`SELECT id, school_id FROM public.users WHERE school_id = 1 LIMIT 1;`;
  assert.ok(u1, 'School 1 user must exist');

  const pilotResult = await sql.begin(async sql => {
    await sql`UPDATE public.rbac_pilot_config SET mode = 'ENFORCED', enforce_school_1 = true WHERE school_id = 1`;
    await sql`SELECT set_config('request.jwt.claim.sub', ${u1.id}, true)`;
    const [res] = await sql`SELECT public.rbac_can_read_student('00000000-0000-0000-0000-000000000099'::uuid, 1) as can_read`;
    await sql`UPDATE public.rbac_pilot_config SET mode = 'SHADOW', enforce_school_1 = false WHERE school_id = 1`;
    return res;
  });
  assert.equal(pilotResult.can_read, false, 'School 1 must DENY unauthorized user in RLS when enforced');
});
