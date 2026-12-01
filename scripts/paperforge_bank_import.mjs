#!/usr/bin/env node
// Dry-run is the default and never loads environment files or connects to a DB.
import fs from 'node:fs/promises';
import { z } from 'zod';
import { adaptBundle, readBundleZip } from '../services/questionBank/bundleReader.js';
import { importPaperForgeBank } from '../services/paperforge/bankImport.js';
import { createPaperForgeObjectStore } from '../services/paperforge/objectStore.js';
import { applyPaperForgeMigrations } from './paperforge_migrations.mjs';

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const file = args.find(arg => !arg.startsWith('--'));
const bankId = option('map-bank');
if (Boolean(bankId) === Boolean(file)) {
  throw new Error('Supply a review bundle ZIP or --map-bank=UUID with --school=ID --class=UUID --subject=UUID.');
}
const mapping = bankId ? z.object({
  bankId: z.uuid(), schoolId: z.coerce.number().int().positive(), classId: z.uuid(), subjectId: z.uuid(),
}).parse({ bankId, schoolId: option('school'), classId: option('class'), subjectId: option('subject') }) : null;
const files = file ? readBundleZip(await fs.readFile(file)) : null;
const bundle = files ? await adaptBundle(files) : null;
if (!args.includes('--apply')) {
  console.log(JSON.stringify({ writes: false, target: 'Admin Question Paper Generator', ...(mapping || bundle.preview) }, null, 2));
  process.exit(0);
}
const operator = option('operator')?.trim();
const expected = option('expected-database');
const database = process.env.PAPERFORGE_IMPORT_DATABASE_URL;
if (!operator || !expected || !database || (!mapping && !args.includes('--all-schools'))) {
  throw new Error('Apply requires --operator, --expected-database, PAPERFORGE_IMPORT_DATABASE_URL and an explicit school scope.');
}
if (process.env.NEXMAXX_ENVIRONMENT === 'production' && !args.includes('--production-authorized')) {
  throw new Error('Production authorization flag required');
}
if (new URL(database).pathname.slice(1) !== expected) throw new Error('Database identity mismatch');
const { default: postgres } = await import('postgres');
const db = postgres(database, { ssl: 'require', prepare: false, max: 1, connect_timeout: 10,
  connection: { application_name: 'paperforge_authorized_bank_import', statement_timeout: 30000 } });
try {
  await applyPaperForgeMigrations(db);
  if (mapping) {
    const [result] = await db`UPDATE public.paperforge_school_banks a
      SET class_id=${mapping.classId}, subject_id=${mapping.subjectId}, assigned_by=${operator}
      FROM public.classes c, public.subjects s, public.schools school
      WHERE a.school_id=${mapping.schoolId} AND a.bank_id=${mapping.bankId} AND a.active
        AND school.id=a.school_id AND school.is_active
        AND c.id=${mapping.classId} AND c.school_id=a.school_id AND c.deleted_at IS NULL
        AND s.id=${mapping.subjectId} AND s.school_id=a.school_id AND s.deleted_at IS NULL
      RETURNING a.school_id,a.bank_id,a.class_id,a.subject_id,a.assigned_by`;
    if (!result) throw new Error('Active assignment, class, or subject not found in that school.');
    console.log(JSON.stringify(result, null, 2));
  } else {
    const schoolIds = (await db`SELECT id FROM public.schools WHERE is_active=true ORDER BY id`).map(row => Number(row.id));
    const result = await importPaperForgeBank({ sql: db, store: createPaperForgeObjectStore(), bundle, files, operator, schoolIds });
    console.log(JSON.stringify({ target: 'Admin Question Paper Generator', ...result, schoolIds }, null, 2));
  }
} finally {
  await db.end({ timeout: 5 });
}
