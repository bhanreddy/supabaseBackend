import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const migrations = [
  '20261117_paperforge_reusable_banks.sql',
  '20261120_paperforge_templates.sql',
  '20261122_paperforge_exam_year.sql',
  '20261123_paperforge_bank_passages.sql',
];

export async function applyPaperForgeMigrations(db) {
  const files = await Promise.all(migrations.map(async filename => {
    const body = await readFile(new URL(`../migrations/${filename}`, import.meta.url), 'utf8');
    return { filename, body, checksum: createHash('sha256').update(body).digest('hex') };
  }));
  await db.begin(async tx => {
    await tx`SET LOCAL lock_timeout='5s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('paperforge-bank-schema'))`;
    await tx`CREATE TABLE IF NOT EXISTS public.schema_migrations(filename text PRIMARY KEY,applied_at timestamptz DEFAULT now())`;
    await tx`ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum_sha256 text`;
    for (const { filename, body, checksum } of files) {
      const [prior] = await tx`SELECT checksum_sha256 FROM public.schema_migrations WHERE filename=${filename}`;
      if (prior) {
        if (prior.checksum_sha256 !== checksum) throw new Error(`Migration checksum mismatch for ${filename}`);
      } else {
        await tx.unsafe(body);
        await tx`INSERT INTO public.schema_migrations(filename,checksum_sha256) VALUES(${filename},${checksum})`;
      }
    }
  });
}
