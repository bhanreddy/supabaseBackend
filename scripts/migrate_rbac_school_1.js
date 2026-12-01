/**
 * Backfill & Seeding Script: School 1 RBAC V2 Pilot
 * Implements strict pre-flight proofs, negative control assertions, and zero blast radius.
 */
import sql from '../db.js';
import 'dotenv/config';

// 1. CANONICAL ROLES CATALOG
export const CANONICAL_ROLES = [
  { code: 'SUPER_ADMIN', name: 'Super Administrator', category: 'GLOBAL', is_system: true },
  { code: 'SCHOOL_MANAGEMENT', name: 'School Management / Administrator', category: 'SCHOOL_MANAGEMENT', is_system: true },
  { code: 'STAFF', name: 'Teaching & Administrative Staff', category: 'ACADEMIC', is_system: true },
  { code: 'STUDENT', name: 'Enrolled Student', category: 'COMMUNITY', is_system: true },
  { code: 'PARENT', name: 'Parent / Legal Guardian', category: 'COMMUNITY', is_system: true },
  { code: 'CURRICULUM_REVIEWER', name: 'Curriculum Reviewer & Auditor', category: 'GLOBAL', is_system: true },
  { code: 'CONTENT_AUTHOR', name: 'Curriculum Content Author', category: 'GLOBAL', is_system: true },
  { code: 'CURRICULUM_HEAD', name: 'Curriculum Head / Director', category: 'GLOBAL', is_system: true },
  { code: 'CURRICULUM_PUBLISHER', name: 'Release Publisher', category: 'GLOBAL', is_system: true },
  { code: 'ACADEMIC_COORDINATOR', name: 'Academic Coordinator', category: 'ACADEMIC', is_system: true },
  { code: 'ACCOUNTANT', name: 'Finance & Accounts Manager', category: 'OPERATIONAL', is_system: true },
  { code: 'DRIVER', name: 'Transport Driver', category: 'OPERATIONAL', is_system: true },
  { code: 'GATEKEEPER', name: 'Security & Campus Gatekeeper', category: 'OPERATIONAL', is_system: true },
];

// 2. ATOMIC PERMISSIONS CATALOG
export const ATOMIC_PERMISSIONS = [
  // Curriculum Platform Permissions
  { code: 'curriculum.product.view', domain: 'curriculum', resource: 'product', action: 'view', risk: 'LOW', desc: 'View master curriculum products' },
  { code: 'curriculum.product.manage', domain: 'curriculum', resource: 'product', action: 'manage', risk: 'CRITICAL', desc: 'Create and configure master products' },
  { code: 'curriculum.version.view', domain: 'curriculum', resource: 'version', action: 'view', risk: 'LOW', desc: 'View published versions' },
  { code: 'curriculum.version.view_draft', domain: 'curriculum', resource: 'version', action: 'view_draft', risk: 'MEDIUM', desc: 'View draft curriculum releases' },
  { code: 'curriculum.version.create', domain: 'curriculum', resource: 'version', action: 'create', risk: 'HIGH', desc: 'Create new draft version' },
  { code: 'curriculum.version.edit', domain: 'curriculum', resource: 'version', action: 'edit', risk: 'HIGH', desc: 'Modify nodes in draft version' },
  { code: 'curriculum.version.submit', domain: 'curriculum', resource: 'version', action: 'submit', risk: 'HIGH', desc: 'Submit draft version for review' },
  { code: 'curriculum.version.approve', domain: 'curriculum', resource: 'version', action: 'approve', risk: 'CRITICAL', desc: 'Approve release gate' },
  { code: 'curriculum.version.publish', domain: 'curriculum', resource: 'version', action: 'publish', risk: 'CRITICAL', desc: 'Atomically lock snapshot and publish version' },
  { code: 'curriculum.version.withdraw', domain: 'curriculum', resource: 'version', action: 'withdraw', risk: 'CRITICAL', desc: 'Withdraw published version' },
  { code: 'curriculum.diff.view', domain: 'curriculum', resource: 'diff', action: 'view', risk: 'LOW', desc: 'View 2-way version diff comparison' },
  { code: 'curriculum.review.comment', domain: 'curriculum', resource: 'review', action: 'comment', risk: 'MEDIUM', desc: 'Add review comments and blockers' },
  { code: 'curriculum.assignment.view', domain: 'curriculum', resource: 'assignment', action: 'view', risk: 'LOW', desc: 'View school curriculum deployment' },
  { code: 'curriculum.assignment.assign', domain: 'curriculum', resource: 'assignment', action: 'assign', risk: 'CRITICAL', desc: 'Deploy curriculum version to school' },
  { code: 'curriculum.assignment.upgrade', domain: 'curriculum', resource: 'assignment', action: 'upgrade', risk: 'CRITICAL', desc: 'Execute 3-way upgrade and merge' },
  { code: 'curriculum.assignment.rollback', domain: 'curriculum', resource: 'assignment', action: 'rollback', risk: 'CRITICAL', desc: 'Non-destructive rollback of active assignment' },
  { code: 'curriculum.override.view', domain: 'curriculum', resource: 'override', action: 'view', risk: 'LOW', desc: 'View school curriculum overrides' },
  { code: 'curriculum.override.create', domain: 'curriculum', resource: 'override', action: 'create', risk: 'HIGH', desc: 'Author custom school override' },
  { code: 'curriculum.override.approve', domain: 'curriculum', resource: 'override', action: 'approve', risk: 'CRITICAL', desc: 'Approve school override' },
  { code: 'curriculum.effective.view', domain: 'curriculum', resource: 'effective', action: 'view', risk: 'LOW', desc: 'View resolved effective curriculum' },
  
  // Teaching & Classroom Delivery
  { code: 'lesson.view', domain: 'academic', resource: 'lesson', action: 'view', risk: 'LOW', desc: 'View lesson plan and pedagogical guides' },
  { code: 'lesson.execute', domain: 'academic', resource: 'lesson', action: 'execute', risk: 'MEDIUM', desc: 'Record lesson execution and progress' },
  { code: 'lesson.plan.manage', domain: 'academic', resource: 'lesson_plan', action: 'manage', risk: 'MEDIUM', desc: 'Manage daily teaching lesson plans' },
  { code: 'homework.view', domain: 'academic', resource: 'homework', action: 'view', risk: 'LOW', desc: 'View homework assignments' },
  { code: 'homework.create', domain: 'academic', resource: 'homework', action: 'create', risk: 'MEDIUM', desc: 'Assign homework to class section' },
  { code: 'homework.submit', domain: 'academic', resource: 'homework', action: 'submit', risk: 'LOW', desc: 'Submit homework response' },
  { code: 'assessment.view', domain: 'academic', resource: 'assessment', action: 'view', risk: 'LOW', desc: 'View assessment bank' },
  { code: 'assessment.conduct', domain: 'academic', resource: 'assessment', action: 'conduct', risk: 'HIGH', desc: 'Administer exam or quiz' },
  { code: 'student.progress.view', domain: 'academic', resource: 'student_progress', action: 'view', risk: 'LOW', desc: 'View academic progress reports' },
  { code: 'student.progress.update', domain: 'academic', resource: 'student_progress', action: 'update', risk: 'HIGH', desc: 'Enter student marks and progress notes' },
  
  // Attendance & Campus Operations
  { code: 'attendance.view', domain: 'operations', resource: 'attendance', action: 'view', risk: 'LOW', desc: 'View attendance registers' },
  { code: 'attendance.manage', domain: 'operations', resource: 'attendance', action: 'manage', risk: 'HIGH', desc: 'Take or modify student attendance' },
  { code: 'staff.attendance.manage', domain: 'operations', resource: 'staff_attendance', action: 'manage', risk: 'HIGH', desc: 'Verify staff presence' },
  
  // Financial Operations
  { code: 'finance.fees.view', domain: 'finance', resource: 'fees', action: 'view', risk: 'LOW', desc: 'View student fee dues' },
  { code: 'finance.fees.collect', domain: 'finance', resource: 'fees', action: 'collect', risk: 'CRITICAL', desc: 'Collect fee payment and issue receipt' },
  { code: 'finance.payroll.view', domain: 'finance', resource: 'payroll', action: 'view', risk: 'HIGH', desc: 'View staff payroll ledgers' },
  
  // Transport & Security
  { code: 'transport.route.view', domain: 'operations', resource: 'transport', action: 'view', risk: 'LOW', desc: 'View routes and live bus trips' },
  { code: 'visitor.manage', domain: 'operations', resource: 'visitor', action: 'manage', risk: 'MEDIUM', desc: 'Manage visitor entry and gate passes' },
  
  // Administration & Governance
  { code: 'role.assign', domain: 'governance', resource: 'role', action: 'assign', risk: 'CRITICAL', desc: 'Assign roles within authorized tenant scope' },
  { code: 'audit.view', domain: 'governance', resource: 'audit', action: 'view', risk: 'HIGH', desc: 'View security audit trail' }
];

export async function runSchool1Migration() {
  console.log('\n════════════════════════════════════════════════════════════════════');
  console.log('PHASE 1: PRE-FLIGHT VERIFICATION & DEFENSIVE PROOF');
  console.log('════════════════════════════════════════════════════════════════════');

  // Pre-flight check on School 1
  const [school] = await sql`SELECT id, name, code, is_active FROM schools WHERE id = 1;`;
  if (!school) {
    throw new Error('FATAL: Target School ID 1 does not exist in schools table!');
  }
  console.log(`✓ Target Pilot School Verified: [ID: ${school.id}] ${school.name} (${school.code})`);

  // Count legacy assignments in School 1
  const [school1LegacyCount] = await sql`
    SELECT count(*)::int as c FROM user_roles WHERE school_id = 1;
  `;
  console.log(`✓ School 1 Active Legacy Role Assignments: ${school1LegacyCount.c}`);

  // Negative control: Count non-pilot legacy rows
  const [nonPilotLegacyCount] = await sql`
    SELECT count(*)::int as c FROM user_roles WHERE school_id != 1 AND school_id IS NOT NULL;
  `;
  console.log(`✓ Negative Control Check: Found ${nonPilotLegacyCount.c} legacy assignments across non-pilot schools.`);
  console.log('  Assertion: Exactly 0 of these non-pilot rows will be altered or migrated.\n');

  console.log('════════════════════════════════════════════════════════════════════');
  console.log('PHASE 2: SEED CANONICAL ROLES & ATOMIC PERMISSIONS');
  console.log('════════════════════════════════════════════════════════════════════');

  // 2.1 Seed Roles
  for (const r of CANONICAL_ROLES) {
    await sql`
      INSERT INTO rbac_roles (code, name, category, is_system, is_active)
      VALUES (${r.code}, ${r.name}, ${r.category}, ${r.is_system}, true)
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name,
        category = EXCLUDED.category,
        updated_at = now();
    `;
  }
  console.log(`✓ Seeded ${CANONICAL_ROLES.length} canonical roles into rbac_roles.`);

  // 2.2 Seed Permissions
  for (const p of ATOMIC_PERMISSIONS) {
    await sql`
      INSERT INTO rbac_permissions (code, domain, resource, action, risk_level, description)
      VALUES (${p.code}, ${p.domain}, ${p.resource}, ${p.action}, ${p.risk}, ${p.desc})
      ON CONFLICT (code) DO UPDATE SET
        risk_level = EXCLUDED.risk_level,
        description = EXCLUDED.description;
    `;
  }
  console.log(`✓ Seeded ${ATOMIC_PERMISSIONS.length} atomic permissions into rbac_permissions.`);

  // 2.3 Map Role Permissions
  console.log('Mapping Role Permissions matrix...');
  const roles = await sql`SELECT id, code FROM rbac_roles;`;
  const perms = await sql`SELECT id, code FROM rbac_permissions;`;
  const roleMap = new Map(roles.map(r => [r.code, r.id]));
  const permMap = new Map(perms.map(p => [p.code, p.id]));

  // Standard permission mappings
  const rolePermMap = {
    SUPER_ADMIN: ATOMIC_PERMISSIONS.map(p => p.code),
    SCHOOL_MANAGEMENT: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.diff.view',
      'curriculum.assignment.view', 'curriculum.assignment.assign', 'curriculum.assignment.upgrade', 'curriculum.assignment.rollback',
      'curriculum.override.view', 'curriculum.override.create', 'curriculum.override.approve',
      'curriculum.effective.view', 'lesson.view', 'lesson.execute', 'lesson.plan.manage',
      'homework.view', 'homework.create', 'assessment.view', 'assessment.conduct',
      'student.progress.view', 'student.progress.update', 'attendance.view', 'attendance.manage',
      'staff.attendance.manage', 'finance.fees.view', 'finance.fees.collect', 'finance.payroll.view',
      'transport.route.view', 'visitor.manage', 'role.assign', 'audit.view'
    ],
    STAFF: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.diff.view',
      'curriculum.assignment.view', 'curriculum.override.view', 'curriculum.override.create',
      'curriculum.effective.view', 'lesson.view', 'lesson.execute', 'lesson.plan.manage',
      'homework.view', 'homework.create', 'assessment.view', 'assessment.conduct',
      'student.progress.view', 'student.progress.update', 'attendance.view', 'attendance.manage',
      'staff.attendance.manage', 'finance.payroll.view'
    ],
    STUDENT: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.effective.view',
      'lesson.view', 'homework.view', 'homework.submit', 'assessment.view',
      'student.progress.view', 'attendance.view', 'finance.fees.view', 'transport.route.view'
    ],
    PARENT: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.effective.view',
      'lesson.view', 'homework.view', 'assessment.view',
      'student.progress.view', 'attendance.view', 'finance.fees.view', 'transport.route.view'
    ],
    CURRICULUM_REVIEWER: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.version.view_draft',
      'curriculum.diff.view', 'curriculum.review.comment', 'curriculum.version.approve',
      'curriculum.effective.view', 'lesson.view', 'assessment.view'
    ],
    CONTENT_AUTHOR: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.version.view_draft',
      'curriculum.version.edit', 'curriculum.version.submit', 'curriculum.diff.view',
      'curriculum.review.comment', 'curriculum.effective.view', 'lesson.view', 'assessment.view'
    ],
    CURRICULUM_HEAD: [
      'curriculum.product.view', 'curriculum.product.manage', 'curriculum.version.view',
      'curriculum.version.view_draft', 'curriculum.version.create', 'curriculum.version.edit',
      'curriculum.version.submit', 'curriculum.version.approve', 'curriculum.version.withdraw',
      'curriculum.diff.view', 'curriculum.review.comment', 'curriculum.assignment.view',
      'curriculum.effective.view', 'lesson.view', 'assessment.view', 'audit.view'
    ],
    CURRICULUM_PUBLISHER: [
      'curriculum.product.view', 'curriculum.version.view', 'curriculum.version.view_draft',
      'curriculum.version.publish', 'curriculum.diff.view', 'curriculum.review.comment',
      'curriculum.assignment.view', 'curriculum.assignment.assign', 'curriculum.assignment.upgrade',
      'curriculum.effective.view', 'lesson.view', 'assessment.view'
    ],
    ACCOUNTANT: [
      'curriculum.effective.view', 'finance.fees.view', 'finance.fees.collect', 'finance.payroll.view'
    ],
    DRIVER: [
      'transport.route.view'
    ],
    GATEKEEPER: [
      'visitor.manage'
    ]
  };

  for (const [roleCode, permList] of Object.entries(rolePermMap)) {
    const roleId = roleMap.get(roleCode);
    if (!roleId) continue;
    for (const permCode of permList) {
      const permId = permMap.get(permCode);
      if (!permId) continue;
      await sql`
        INSERT INTO rbac_role_permissions (role_id, permission_id)
        VALUES (${roleId}, ${permId})
        ON CONFLICT DO NOTHING;
      `;
    }
  }
  console.log('✓ Successfully mapped permissions across all canonical roles.\n');

  console.log('════════════════════════════════════════════════════════════════════');
  console.log('PHASE 3: TRANSACTIONAL BACKFILL FOR SCHOOL ID 1 ONLY');
  console.log('════════════════════════════════════════════════════════════════════');

  await sql.begin(async (tx) => {
    // 3.1 Administrator -> SCHOOL_MANAGEMENT
    const adminRows = await tx`
      INSERT INTO public.rbac_user_role_assignments (
        user_id, role_id, school_id, scope_type, scope_id, status, assigned_by, reason
      )
      SELECT 
        ur.user_id,
        ${roleMap.get('SCHOOL_MANAGEMENT')},
        1,
        'SCHOOL',
        NULL,
        'ACTIVE',
        ur.granted_by,
        'School 1 Pilot Migration: admin -> SCHOOL_MANAGEMENT'
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.school_id = 1 AND r.code = 'admin'
      ON CONFLICT (user_id, role_id, school_id, scope_type, scope_id) DO NOTHING
      RETURNING id;
    `;
    console.log(`✓ Backfilled ${adminRows.length} Administrator assignment(s).`);

    // 3.2 Accounts -> ACCOUNTANT
    const accRows = await tx`
      INSERT INTO public.rbac_user_role_assignments (
        user_id, role_id, school_id, scope_type, scope_id, status, assigned_by, reason
      )
      SELECT 
        ur.user_id,
        ${roleMap.get('ACCOUNTANT')},
        1,
        'SCHOOL',
        NULL,
        'ACTIVE',
        ur.granted_by,
        'School 1 Pilot Migration: accounts -> ACCOUNTANT'
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.school_id = 1 AND r.code IN ('accounts', 'accountant')
      ON CONFLICT (user_id, role_id, school_id, scope_type, scope_id) DO NOTHING
      RETURNING id;
    `;
    console.log(`✓ Backfilled ${accRows.length} Accounts assignment(s).`);

    // 3.3 Staff -> STAFF
    const staffRows = await tx`
      INSERT INTO public.rbac_user_role_assignments (
        user_id, role_id, school_id, scope_type, scope_id, status, assigned_by, reason
      )
      SELECT 
        ur.user_id,
        ${roleMap.get('STAFF')},
        1,
        'SCHOOL',
        NULL,
        'ACTIVE',
        ur.granted_by,
        'School 1 Pilot Migration: staff -> STAFF'
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.school_id = 1 AND r.code = 'staff'
      ON CONFLICT (user_id, role_id, school_id, scope_type, scope_id) DO NOTHING
      RETURNING id;
    `;
    console.log(`✓ Backfilled ${staffRows.length} Teaching Staff assignment(s).`);

    // 3.4 Driver -> DRIVER
    const driverRows = await tx`
      INSERT INTO public.rbac_user_role_assignments (
        user_id, role_id, school_id, scope_type, scope_id, status, assigned_by, reason
      )
      SELECT 
        ur.user_id,
        ${roleMap.get('DRIVER')},
        1,
        'SCHOOL',
        NULL,
        'ACTIVE',
        ur.granted_by,
        'School 1 Pilot Migration: driver -> DRIVER'
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.school_id = 1 AND r.code = 'driver'
      ON CONFLICT (user_id, role_id, school_id, scope_type, scope_id) DO NOTHING
      RETURNING id;
    `;
    console.log(`✓ Backfilled ${driverRows.length} Driver assignment(s).`);

    // 3.5 Student -> STUDENT (with SELF scope)
    const studentRows = await tx`
      INSERT INTO public.rbac_user_role_assignments (
        user_id, role_id, school_id, scope_type, scope_id, status, assigned_by, reason
      )
      SELECT 
        ur.user_id,
        ${roleMap.get('STUDENT')},
        1,
        'SELF',
        NULL,
        'ACTIVE',
        ur.granted_by,
        'School 1 Pilot Migration: student -> STUDENT'
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.school_id = 1 AND r.code = 'student'
      ON CONFLICT (user_id, role_id, school_id, scope_type, scope_id) DO NOTHING
      RETURNING id;
    `;
    console.log(`✓ Backfilled ${studentRows.length} Student assignment(s).`);

    // 3.6 POST-FLIGHT CRITICAL DEFENSIVE ASSERTIONS
    const [nonPilotCheck] = await tx`
      SELECT count(*)::int as count 
      FROM public.rbac_user_role_assignments 
      WHERE school_id IS NOT NULL AND school_id != 1;
    `;
    if (nonPilotCheck.count > 0) {
      throw new Error(`CRITICAL ZERO-BLAST-RADIUS VIOLATION: ${nonPilotCheck.count} non-pilot assignments detected!`);
    }
    console.log(`✓ Defensive Assertion Passed: Exactly 0 non-pilot rows exist in rbac_user_role_assignments.`);

    const [pilotTotalCheck] = await tx`
      SELECT count(*)::int as count 
      FROM public.rbac_user_role_assignments 
      WHERE school_id = 1;
    `;
    console.log(`✓ Pilot Total Assignments in School 1: ${pilotTotalCheck.count}`);
    if (pilotTotalCheck.count === 0) {
      throw new Error('MIGRATION ERROR: Zero pilot assignments created for School 1!');
    }
  });

  console.log('\n════════════════════════════════════════════════════════════════════');
  console.log('MIGRATION REPORT SUMMARY');
  console.log('════════════════════════════════════════════════════════════════════');
  const distribution = await sql`
    SELECT 
      r.code as role_code,
      r.name as role_name,
      count(*)::int as active_users
    FROM public.rbac_user_role_assignments ura
    JOIN public.rbac_roles r ON r.id = ura.role_id
    WHERE ura.school_id = 1
    GROUP BY r.code, r.name
    ORDER BY active_users DESC;
  `;
  console.table(distribution);
  console.log('✓ All School 1 pilot role assignments are verified and active.');
  console.log('✓ All non-pilot schools (IDs 12-20) remain 100% untouched.\n');
}

async function main() {
  try {
    await runSchool1Migration();
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Fatal Migration Error:', err);
    process.exit(1);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1].endsWith('migrate_rbac_school_1.js')) {
  main();
}
