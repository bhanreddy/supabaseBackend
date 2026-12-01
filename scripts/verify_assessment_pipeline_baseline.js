/**
 * Production Schema Baseline & Safety Guard Verification (ASM-001)
 * Validates database connectivity, school_id = 1 context, table prerequisites,
 * and safety invariants before executing assessment pipeline migrations.
 */
import dns from 'node:dns';
import postgres from 'postgres';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[ASM-001 ERROR] DATABASE_URL environment variable is required');
  process.exit(1);
}

const sql = postgres(databaseUrl, {
  ssl: process.env.NODE_ENV === 'production' ? 'require' : { rejectUnauthorized: false },
  prepare: false,
  max: 1
});

async function main() {
  console.log('=== [ASM-001] Starting Production Schema Baseline Verification ===\n');
  const results = {
    checksPassed: 0,
    checksFailed: 0,
    warnings: 0,
    details: {}
  };

  try {
    // Check 1: Live DB Connection & PostgreSQL Version
    const [versionRow] = await sql`SELECT version() AS pg_version`;
    console.log(`[PASS] DB Connection established: ${versionRow.pg_version.split(',')[0]}`);
    results.checksPassed++;

    // Check 2: Tenant Scope Verification (school_id = 1)
    const [schoolRow] = await sql`
      SELECT id, name, is_active FROM public.schools WHERE id = 1 LIMIT 1
    `;
    if (!schoolRow) {
      console.error('[FAIL] Pilot tenant school_id = 1 not found in public.schools!');
      results.checksFailed++;
    } else {
      console.log(`[PASS] Pilot tenant verified: ID ${schoolRow.id} ("${schoolRow.name}"), Active: ${schoolRow.is_active}`);
      results.checksPassed++;
    }

    // Check 3: Tenant Context Switcher (set_school_context function)
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT set_school_context(1)`;
      });
      console.log('[PASS] withTenantContext / set_school_context(1) functional in transaction');
      results.checksPassed++;
    } catch (err) {
      console.error('[FAIL] set_school_context(1) failed:', err.message);
      results.checksFailed++;
    }

    // Check 4: Prerequisite Tables Presence
    const requiredTables = [
      'schools', 'users', 'students', 'classes', 'subjects', 'academic_years',
      'exams', 'exam_subjects', 'marks',
      'competencies', 'learning_outcomes', 'curriculum_nodes',
      'curriculum_v1_assessments', 'curriculum_assessment_questions',
      'assessment_assignments', 'assessment_attempts',
      'student_competency_mastery'
    ];

    const existingTablesRows = await sql`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_name = ANY(${requiredTables});
    `;
    const foundTableNames = new Set(existingTablesRows.map(r => r.table_name));

    const missingTables = requiredTables.filter(t => !foundTableNames.has(t));
    if (missingTables.length > 0) {
      console.error(`[FAIL] Missing required prerequisite tables: ${missingTables.join(', ')}`);
      results.checksFailed++;
    } else {
      console.log(`[PASS] All ${requiredTables.length} prerequisite tables exist in public schema`);
      results.checksPassed++;
    }

    // Check 5: Schema Migrations table readiness
    await sql`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    console.log('[PASS] schema_migrations table verified/ready');
    results.checksPassed++;

    // Check 6: Inspect active assessment and attempt count for school_id = 1
    const [stats] = await sql`
      SELECT 
        (SELECT COUNT(*)::int FROM public.curriculum_v1_assessments WHERE school_id = 1 OR school_id IS NULL) AS total_assessments,
        (SELECT COUNT(*)::int FROM public.assessment_attempts WHERE school_id = 1) AS total_attempts,
        (SELECT COUNT(*)::int FROM public.competencies WHERE school_id = 1 OR school_id IS NULL) AS total_competencies
    `;
    console.log(`[INFO] school_id = 1 Baseline Counts: Competencies: ${stats.total_competencies}, Assessments: ${stats.total_assessments}, Attempts: ${stats.total_attempts}`);

    console.log('\n=== Baseline Verification Summary ===');
    console.log(`Checks Passed: ${results.checksPassed}`);
    console.log(`Checks Failed: ${results.checksFailed}`);

    if (results.checksFailed > 0) {
      console.error('\n[BLOCKER] Safety checks failed. Resolve issues before proceeding with migrations.');
      process.exit(1);
    } else {
      console.log('\n[READY] Database baseline verified for Assessment Pipeline implementation.');
      process.exit(0);
    }
  } catch (err) {
    console.error('[FATAL] Unexpected error during verification:', err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

main();
