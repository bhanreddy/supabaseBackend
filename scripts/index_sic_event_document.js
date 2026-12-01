import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { z } from 'zod';

const [schoolId, documentId, version, path] = process.argv.slice(2);
const target = z.tuple([
  z.coerce.number().int().positive().max(2147483647),
  z.uuid(),
  z.coerce.number().int().positive().max(2147483647),
  z.string().min(1),
]).safeParse([schoolId, documentId, version, path]);

const connectionString = process.env.SIC_INDEX_DATABASE_URL;
if (!target.success || !connectionString) {
  console.error('Usage: SIC_INDEX_DATABASE_URL=<indexer connection> node scripts/index_sic_event_document.js <school ID> <document UUID> <version> <authorized local PDF or DOCX>');
  process.exit(1);
}

const [school, document, revision, source] = target.data;
const sql = postgres(connectionString, { max: 1, connect_timeout: 5, onnotice: () => {} });
try {
  const extractor = fileURLToPath(new URL('./extract_sic_event_document.py', import.meta.url));
  const pages = z.array(z.object({
    location_kind: z.enum(['page', 'section']),
    page_number: z.number().int().min(1).max(200),
    body: z.string().min(1).max(20000),
  })).max(200).parse(JSON.parse(execFileSync('python3', [extractor, source], {
    encoding: 'utf-8', timeout: 45_000, maxBuffer: 25 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })));

  await sql.begin(async tx => {
    await tx`SET LOCAL lock_timeout = '3s'`;
    await tx`SET LOCAL statement_timeout = '20s'`;
    const [match] = await tx`
      SELECT d.id
      FROM event_documents d
      JOIN events e ON e.id = d.event_id AND e.school_id = d.school_id AND e.deleted_at IS NULL
      WHERE d.id = ${document} AND d.school_id = ${school} AND d.version = ${revision} AND d.deleted_at IS NULL
      FOR UPDATE OF d
    `;
    if (!match) throw new Error('Document or version does not belong to the school');
    await tx`DELETE FROM sic_event_document_pages WHERE school_id = ${school} AND document_id = ${document}`;
    if (pages.length) {
      const rows = pages.map(page => ({ ...page, school_id: school, document_id: document, document_version: revision }));
      await tx`INSERT INTO sic_event_document_pages ${tx(rows)}`;
    }
  });
  console.log(pages.length ? `Indexed ${pages.length} locations` : 'No extractable text. The document can still be found by title.');
} catch {
  console.error('Indexing failed. Check the source format, school, version, database permissions, and migration.');
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
