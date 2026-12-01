/**
 * Runner for content document revisions and the approved workforce actor repair.
 * Tracks schema_migrations and does not modify existing school route behavior.
 */
import fs from 'node:fs';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import 'dotenv/config';

dns.setDefaultResultOrder('ipv4first');

import { authoringMigrationFiles } from './nexmaxx/migrationRegistry.js';
import { applyRegisteredMigrations, verifyAuthoringCatalog } from './nexmaxx/migrationPipeline.js';
export async function applyContentDocumentMigration(db) {
  await applyRegisteredMigrations(db, authoringMigrationFiles);
  await verifyAuthoringCatalog(db);
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('[ERROR] DATABASE_URL environment variable is required');
    process.exit(1);
  }
  const sql = postgres(databaseUrl, {
    ssl: process.env.NODE_ENV === 'production' ? 'require' : { rejectUnauthorized: false },
    prepare: false,
    max: 1,
  });
  try {
    await applyContentDocumentMigration(sql);
  } catch (err) {
    console.error('[FAILED]', err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  main();
}
