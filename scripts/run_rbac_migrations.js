/**
 * Migration runner for Multi-Tenant RBAC/ReBAC V2 Architecture (v455)
 * Runs with PostgreSQL advisory locks, statement timeouts, and schema_migrations tracking.
 */
import fs from 'node:fs';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

export const rbacMigrationFiles = [
  '20260922_v455_rbac_v2_architecture.sql'
];

export async function applyRbacMigrations(db) {
  const connection = await db.reserve();
  const lockKey = 4550922; // unique advisory lock for RBAC v2 migration
  try {
    await connection`SET lock_timeout = '5s'`;
    await connection`SET statement_timeout = '5min'`;

    await connection`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;

    for (const filename of rbacMigrationFiles) {
      const [alreadyApplied] = await connection`
        SELECT 1 FROM schema_migrations WHERE filename = ${filename}
      `;

      if (alreadyApplied) {
        console.log(`[RBAC Migration] ${filename} already applied, skipping.`);
        continue;
      }

      console.log(`[RBAC Migration] Applying ${filename}...`);
      const migrationPath = new URL(`../migrations/${filename}`, import.meta.url);
      const sqlContent = fs.readFileSync(fileURLToPath(migrationPath), 'utf8');

      // Acquire advisory lock
      await connection`SELECT pg_advisory_lock(${lockKey})`;
      try {
        await connection.unsafe(sqlContent);
        await connection`
          INSERT INTO schema_migrations (filename) VALUES (${filename})
          ON CONFLICT (filename) DO NOTHING
        `;
        console.log(`[RBAC Migration] Successfully applied ${filename}.`);
      } finally {
        await connection`SELECT pg_advisory_unlock(${lockKey})`;
      }
    }
  } finally {
    connection.release();
  }
}

async function run() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required in environment');
    process.exit(1);
  }

  const sql = postgres(databaseUrl, {
    ssl: { rejectUnauthorized: false },
    max: 1,
    idle_timeout: 10,
    connect_timeout: 30,
  });

  try {
    console.log('[RBAC Migration] Connecting to PostgreSQL database...');
    await applyRbacMigrations(sql);
    console.log('[RBAC Migration] All RBAC v2 migrations applied cleanly.');
  } catch (err) {
    console.error('[RBAC Migration] Fatal error applying migrations:', err);
    process.exit(1);
  } finally {
    await sql.end({ timeout: 5 });
    process.exit(0);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run();
}
