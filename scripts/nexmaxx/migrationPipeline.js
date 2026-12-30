import fs from 'node:fs';
import crypto from 'node:crypto';
import { authoringCatalog,authoringMigrationFiles } from './migrationRegistry.js';

export function migrationSource(filename) {
  if (!/^[a-zA-Z0-9_.-]+\.sql$/.test(filename)) throw new Error('Invalid migration filename');
  const body = fs.readFileSync(new URL(`../../migrations/${filename}`, import.meta.url), 'utf8');
  return { body, checksum: crypto.createHash('sha256').update(body).digest('hex') };
}

/** Each file, its register entry and checksum commit together. Never adopt
 * historical checksums automatically: a filename alone cannot prove its bytes. */
export async function applyRegisteredMigrations(db, files) {
  const connection = await db.reserve();
  try {
    await connection`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    await connection`ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum_sha256 char(64)`;
    for (const filename of files) {
      const { body, checksum } = migrationSource(filename);
      await connection.unsafe('BEGIN');
      try {
        await connection`SELECT pg_advisory_xact_lock(20260930)`;
        await connection`SET LOCAL lock_timeout='5s'`;
        await connection`SET LOCAL statement_timeout='5min'`;
        const [existing] = await connection`SELECT checksum_sha256 FROM public.schema_migrations WHERE filename=${filename}`;
        if (existing && existing.checksum_sha256 !== checksum) {
          throw Object.assign(new Error(`Migration ${filename} has a missing or mismatched historical checksum. Reconcile against deployment evidence before applying.`),
            { code: 'MIGRATION_CHECKSUM_UNVERIFIED' });
        }
        if (!existing) {
          await connection.unsafe(body.replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '').trim());
          await connection`INSERT INTO public.schema_migrations(filename,checksum_sha256) VALUES(${filename},${checksum})`;
        }
        await connection.unsafe('COMMIT');
      } catch (error) {
        await connection.unsafe('ROLLBACK');
        throw error;
      }
    }
  } finally { connection.release(); }
}

/** Read-only deployment gate. Examine catalogs, not merely registration. */
export async function verifyAuthoringCatalog(db) {
  // Expected trigger/index names come from the checked-in migration bytes, so
  // the verifier covers every invariant added to this ordered registry.
  const sources=authoringMigrationFiles.map(file=>migrationSource(file).body).join('\n');
  for (const [table, required] of Object.entries(authoringCatalog)) {
    const [access] = await db`SELECT c.relrowsecurity AS rls FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${table}`;
    if (!access?.rls) throw new Error(`Missing or unsafe curriculum table ${table}`);
    const columns = await db`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=${table}`;
    for (const column of required) if (!columns.some(row=>row.column_name===column)) throw new Error(`Missing ${table}.${column}`);
    const [badIndex] = await db`SELECT count(*)::int AS count FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${table} AND NOT i.indisvalid`;
    if (badIndex.count) throw new Error(`Invalid index on ${table}`);
    const [badConstraint] = await db`SELECT count(*)::int AS count FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${table} AND NOT k.convalidated`;
    if (badConstraint.count) throw new Error(`Unvalidated constraint on ${table}`);
    const [primary]=await db`SELECT count(*)::int AS count FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${table} AND k.contype='p'`;
    if(primary.count!==1)throw new Error(`Missing primary key on ${table}`);
    const [foreign]=await db`SELECT count(*)::int AS count FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=${table} AND k.contype='f'`;
    if(table!=='curriculum_platform_outbox'&&!foreign.count)throw new Error(`Missing foreign keys on ${table}`);
  }
  // A dynamic trigger name on public.%I must not consume the next statement's
  // ON clause. Check its concrete SmartQR targets separately.
  const immutableTargets=['smartqr_quarantine','smartqr_slots','smartqr_books','smartqr_anchors','smartqr_audit','smartqr_releases','smartqr_approvals'];
  const checks = [...sources.matchAll(/CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+(\w+)\s+(?:BEFORE|AFTER)[^;]*?\bON\s+public\.(\w+)/gi)];
  for (const [,name,table] of [...checks,...immutableTargets.map(t=>['','immutable',t])]) {
    const [trigger] = await db`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE t.tgname=${name} AND c.relname=${table} AND n.nspname='public' AND NOT t.tgisinternal`;
    if (!trigger || !['O','A'].includes(trigger.tgenabled)) throw new Error(`Missing or disabled curriculum trigger ${name}`);
  }
  for(const match of sources.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi)){
    const name=match[1];const [row]=await db`SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname=${name} AND n.nspname='public'`;
    if(!row?.indisvalid)throw new Error(`Missing or invalid curriculum index ${name}`);
  }
  const exposure = await db`SELECT r.rolname,c.relname FROM pg_roles r CROSS JOIN pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE r.rolname IN ('anon','authenticated') AND n.nspname='public'
    AND c.relname=ANY(${Object.keys(authoringCatalog)}::text[])
    AND has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE')`;
  if (exposure.length) throw new Error('Curriculum canonical tables expose direct client privileges');
  return { tables: Object.keys(authoringCatalog).length, catalogVerified: true };
}
