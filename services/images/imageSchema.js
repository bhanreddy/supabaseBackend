import fs from 'node:fs';
export const IMAGE_MIGRATION = '20261116_image_storage_r2.sql';

export async function checkImageSchema(db) {
  const rows = await db`SELECT c.relname,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('image_storage_objects','image_migration_changes')`;
  const [ledger] = await db`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE filename=${IMAGE_MIGRATION}) AS recorded`;
  if (rows.length !== 2 || rows.some(row => !row.relrowsecurity) || !ledger.recorded) throw new Error('Image storage schema is missing or unprotected');
}

export async function applyImageSchema(db) {
  const source = fs.readFileSync(new URL(`../../migrations/${IMAGE_MIGRATION}`, import.meta.url), 'utf8').replace(/^BEGIN;|^COMMIT;/gm, '');
  await db.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(49301116)`;
    await tx`SET LOCAL lock_timeout='5s'`;
    await tx`SET LOCAL statement_timeout='30s'`;
    await tx.unsafe(source);
    await tx`INSERT INTO schema_migrations(filename) VALUES(${IMAGE_MIGRATION}) ON CONFLICT(filename) DO NOTHING`;
  });
  await checkImageSchema(db);
}
