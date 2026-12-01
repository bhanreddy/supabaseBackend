/**
 * Migration runner for Curriculum Domain Platform Architecture (v447 - v453)
 * Runs with PostgreSQL advisory locks, statement timeouts, and schema_migrations tracking.
 */
import fs from 'node:fs';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

export { curriculumMigrationFiles } from './nexmaxx/migrationRegistry.js';
import { curriculumMigrationFiles } from './nexmaxx/migrationRegistry.js';
import { applyRegisteredMigrations, verifyAuthoringCatalog } from './nexmaxx/migrationPipeline.js';

export async function applyCurriculumMigrations(db) {
  await applyRegisteredMigrations(db, curriculumMigrationFiles);
  await verifyAuthoringCatalog(db);
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL environment variable is required');
    process.exit(1);
  }

  const sql = postgres(databaseUrl, {
    ssl: process.env.NODE_ENV === 'production' ? 'require' : { rejectUnauthorized: false },
    prepare: false,
    max: 1
  });

  try {
    console.log('--- Starting Curriculum Domain Platform Migrations ---');
    await applyCurriculumMigrations(sql);

    console.log('\n--- Verifying Curriculum Domain Tables in Public Schema ---');
    const tables = await sql`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_name IN (
          'curriculum_products', 'curriculum_versions', 'curriculum_offerings',
          'curriculum_units', 'curriculum_chapters', 'curriculum_lessons',
          'curriculum_objectives', 'curriculum_competencies', 'curriculum_activities',
          'curriculum_assessments', 'curriculum_resources',
          'curriculum_reviews', 'curriculum_review_comments',
          'curriculum_publications', 'curriculum_version_snapshots',
          'school_curriculum_assignments', 'curriculum_assignment_history',
          'school_curriculum_overrides', 'school_curriculum_content',
          'curriculum_override_conflicts', 'curriculum_audit_logs'
        )
      ORDER BY table_name;
    `;
    console.log(`Found ${tables.length} curriculum domain tables:`, tables.map(t => t.table_name).join(', '));

    const [masterCurriculum] = await sql`
      SELECT cp.code, cp.name, cv.version_label, cv.status
      FROM curriculum_products cp
      JOIN curriculum_versions cv ON cv.curriculum_product_id = cp.id
      WHERE cp.code = 'NCERT-CF-PRIMARY';
    `;
    if (masterCurriculum) {
      console.log('\nMaster Curriculum Verified:', masterCurriculum);
    }

    console.log('\nAll curriculum domain migrations applied and verified successfully!');
  } catch (err) {
    console.error('Migration run failed:', err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  main();
}
