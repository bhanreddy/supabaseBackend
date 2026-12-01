/**
 * Dedicated migration runner for Assessment Pipeline Core (v460)
 * Runs with transaction safety, statement timeouts, and schema_migrations tracking.
 */
import fs from 'node:fs';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[ERROR] DATABASE_URL environment variable is required');
  process.exit(1);
}

const sql = postgres(databaseUrl, {
  ssl: process.env.NODE_ENV === 'production' ? 'require' : { rejectUnauthorized: false },
  prepare: false,
  max: 1
});

const migrationFile = '20260925_v460_assessment_pipeline_core.sql';

async function main() {
  console.log(`=== Starting Assessment Pipeline Core Migration (${migrationFile}) ===`);
  const connection = await sql.reserve();

  try {
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;

    // Ensure tracking table
    await connection`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;

    const [alreadyApplied] = await connection`
      SELECT 1 FROM public.schema_migrations WHERE filename = ${migrationFile}
    `;

    if (alreadyApplied) {
      console.log(`[INFO] Migration already applied: ${migrationFile}`);
      return;
    }

    console.log(`[APPLY] Executing: ${migrationFile}...`);
    const sqlBody = fs.readFileSync(new URL(`../migrations/${migrationFile}`, import.meta.url), 'utf8');

    await connection.unsafe('BEGIN');
    try {
      await connection.unsafe(sqlBody.replace(/^BEGIN;|^COMMIT;/gm, '').trim());
      await connection`
        INSERT INTO public.schema_migrations (filename) VALUES (${migrationFile})
        ON CONFLICT (filename) DO NOTHING
      `;
      await connection.unsafe('COMMIT');
      console.log(`[SUCCESS] Migration applied successfully: ${migrationFile}`);
    } catch (err) {
      await connection.unsafe('ROLLBACK');
      console.error(`[FAILED] Migration error on ${migrationFile}:`, err);
      throw err;
    }

    // Verify new tables in public schema
    const verifiedTables = await connection`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_name IN (
          'question_bank_items',
          'question_competency_mappings',
          'question_outcome_mappings',
          'assessment_question_snapshots',
          'student_question_responses',
          'response_evaluations',
          'assessment_results',
          'mastery_evidence'
        )
      ORDER BY table_name;
    `;

    console.log(`\nVerified ${verifiedTables.length} new assessment pipeline tables:`);
    verifiedTables.forEach(t => console.log(`  - ${t.table_name}`));

  } finally {
    connection.release();
    await sql.end();
  }
}

main().catch(err => {
  console.error('[FATAL] Migration runner aborted:', err);
  process.exit(1);
});
