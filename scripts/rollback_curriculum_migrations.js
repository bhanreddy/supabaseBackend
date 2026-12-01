/**
 * Rollback Script for Curriculum Domain Architecture (v447 - v453)
 * Safely removes all curriculum domain tables, views, triggers, and schema migration records.
 * NEVER touches existing legacy tables (curricula, classes, subjects, academic_plans).
 */
import postgres from 'postgres';
import dns from 'node:dns';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

const curriculumMigrationFiles = [
  '20260921_v453_curriculum_seed_reference.sql',
  '20260921_v452_curriculum_rls_and_security.sql',
  '20260921_v451_curriculum_i18n_and_mappings.sql',
  '20260921_v450_curriculum_experience_and_assessment.sql',
  '20260921_v449_curriculum_learning_outcomes.sql',
  '20260921_v448_curriculum_content_hierarchy.sql',
  '20260921_v447_curriculum_core.sql',
];

export async function rollbackCurriculumSubsystem(db, options = {}) {
  const connection = await db.reserve();
  const lockKey = 4470921;

  try {
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;

    // 1. SAFETY CHECK: Refuse if running in production without explicit manual override
    const isProduction = process.env.NODE_ENV === 'production' || 
      process.env.DATABASE_URL?.includes('supabase.com') ||
      process.env.DATABASE_URL?.includes('pooler.supabase');

    if (isProduction && process.env.ALLOW_DESTRUCTIVE_ROLLBACK !== 'I_KNOW_THIS_DROPS_ALL_DATA_PERMANENTLY') {
      throw new Error(
        '[CRITICAL SAFETY GATE] Destructive rollback is blocked on production/remote databases. ' +
        'Set ALLOW_DESTRUCTIVE_ROLLBACK="I_KNOW_THIS_DROPS_ALL_DATA_PERMANENTLY" to override.'
      );
    }

    // 2. DATA PRESENCE CHECK: Refuse if school-owned curriculum data exists
    const [existingTenantData] = await connection`
      SELECT 
        COALESCE((SELECT COUNT(*)::int FROM public.curriculum WHERE school_id IS NOT NULL), 0) AS school_curricula,
        COALESCE((SELECT COUNT(*)::int FROM public.unit WHERE school_id IS NOT NULL), 0) AS school_units
    `.catch(() => [{ school_curricula: 0, school_units: 0 }]);

    if (existingTenantData && (existingTenantData.school_curricula > 0 || existingTenantData.school_units > 0)) {
      if (!options.forceWithTenantData) {
        throw new Error(
          `[CRITICAL SAFETY GATE] Aborted rollback: Found active tenant curriculum data ` +
          `(${existingTenantData.school_curricula} curricula, ${existingTenantData.school_units} units). ` +
          `Destructive drop of school data is strictly prohibited.`
        );
      }
    }

    await connection.unsafe('BEGIN');
    try {
      await connection`SELECT pg_advisory_xact_lock(${lockKey})`;

      console.log('[Rollback] Dropping views and triggers...');
      await connection.unsafe(`
        DROP VIEW IF EXISTS public.v_curriculum_class_mapping CASCADE;
        DROP VIEW IF EXISTS public.v_curriculum_subject_mapping CASCADE;
        DROP FUNCTION IF EXISTS public.check_curriculum_version_immutability() CASCADE;
      `);

      console.log('[Rollback] Dropping junction tables...');
      await connection.unsafe(`
        DROP TABLE IF EXISTS public.assessment_competency CASCADE;
        DROP TABLE IF EXISTS public.assessment_objective CASCADE;
        DROP TABLE IF EXISTS public.assessment_resource CASCADE;
        DROP TABLE IF EXISTS public.activity_resource CASCADE;
        DROP TABLE IF EXISTS public.lesson_resource CASCADE;
        DROP TABLE IF EXISTS public.lesson_assessment CASCADE;
        DROP TABLE IF EXISTS public.lesson_activity CASCADE;
        DROP TABLE IF EXISTS public.lesson_competency CASCADE;
        DROP TABLE IF EXISTS public.lesson_objective CASCADE;
        DROP TABLE IF EXISTS public.objective_competency CASCADE;
        DROP TABLE IF EXISTS public.curriculum_translations CASCADE;
      `);

      console.log('[Rollback] Dropping experience and assessment tables...');
      await connection.unsafe(`
        DROP TABLE IF EXISTS public.resource CASCADE;
        DROP TABLE IF EXISTS public.assessment CASCADE;
        DROP TABLE IF EXISTS public.activity CASCADE;
      `);

      console.log('[Rollback] Dropping outcomes and content hierarchy tables...');
      await connection.unsafe(`
        DROP TABLE IF EXISTS public.competency CASCADE;
        DROP TABLE IF EXISTS public.objective CASCADE;
        DROP TABLE IF EXISTS public.lesson CASCADE;
        DROP TABLE IF EXISTS public.chapter CASCADE;
        DROP TABLE IF EXISTS public.unit CASCADE;
      `);

      console.log('[Rollback] Dropping core curriculum offering tables...');
      // CRITICAL: NEVER touch public.subjects or public.classes!
      await connection.unsafe(`
        DROP TABLE IF EXISTS public.grade_subject CASCADE;
        DROP TABLE IF EXISTS public.subject CASCADE;
        DROP TABLE IF EXISTS public.grade CASCADE;
        DROP TABLE IF EXISTS public.curriculum_version CASCADE;
        DROP TABLE IF EXISTS public.curriculum CASCADE;
      `);

      console.log('[Rollback] Cleaning schema_migrations entries...');
      for (const file of curriculumMigrationFiles) {
        await connection`DELETE FROM schema_migrations WHERE filename = ${file}`;
      }

      await connection.unsafe('COMMIT');
      console.log('[Rollback] Curriculum subsystem rolled back cleanly.');
    } catch (err) {
      await connection.unsafe('ROLLBACK');
      console.error('[Rollback] FAILED:', err);
      throw err;
    }
  } finally {
    connection.release();
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }

  const isProduction = process.env.NODE_ENV === 'production' || 
    databaseUrl.includes('supabase.com') ||
    databaseUrl.includes('pooler.supabase');

  if (isProduction && process.env.ALLOW_DESTRUCTIVE_ROLLBACK !== 'I_KNOW_THIS_DROPS_ALL_DATA_PERMANENTLY') {
    console.error('[CRITICAL SAFETY ERROR] Production/Remote database detected. Rollback script aborted to protect data.');
    process.exit(1);
  }

  const sql = postgres(databaseUrl, {
    ssl: isProduction ? 'require' : { rejectUnauthorized: false },
    prepare: false,
    max: 1
  });

  try {
    console.log('--- Initiating Safe Curriculum Rollback Simulation ---');
    if (process.argv.includes('--force')) {
      await rollbackCurriculumSubsystem(sql);
    } else {
      console.log('Simulation only: pass --force to execute destructive rollback.');
    }
  } catch (err) {
    console.error('Rollback error:', err.message || err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && process.argv[1].endsWith('rollback_curriculum_migrations.js')) {
  main();
}

