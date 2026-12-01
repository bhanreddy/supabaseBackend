import fs from 'node:fs';
import sql from '../db.js';

const filename = '20260930_avatar_r2_cleanup.sql';
try {
  if (process.argv.includes('--apply')) {
    const source = fs.readFileSync(new URL(`../migrations/${filename}`, import.meta.url),'utf8').replace(/^BEGIN;|^COMMIT;/gm,'');
    await sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(49300930)`;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      await tx.unsafe(source);
      await tx`INSERT INTO schema_migrations(filename) VALUES(${filename}) ON CONFLICT(filename) DO NOTHING`;
    });
  } else if (!process.argv.includes('--check')) { throw new Error('Usage: node scripts/migrate_avatar_schema.js --apply | --check'); }
  const [row] = await sql`SELECT c.relrowsecurity AS rls, EXISTS(SELECT 1 FROM schema_migrations WHERE filename=${filename}) AS recorded
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='avatar_object_cleanup'`;
  if (!row?.rls || !row.recorded) throw new Error('Avatar cleanup migration is missing');
  console.log('Avatar cleanup schema is installed, recorded, and protected by RLS.');
} catch(error) { console.error(error.message); process.exitCode=1; }
finally { await sql.end({timeout:5}); }
