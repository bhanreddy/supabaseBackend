import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import sql from '../db.js';
import { createAvatarObjectStore, supabaseAvatarPath } from '../services/avatarObjectStore.js';
import { updatePhotoReferences } from '../services/profilePhotoService.js';
import { rollbackCandidates } from '../services/avatarMigrationManifest.js';

const args = process.argv.slice(2);
const value = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
const apply = args.includes('--apply');
const copyOnly = args.includes('--copy-only');
const rollback = args.includes('--rollback');
const school = value('--school');
const manifestPath = path.resolve(value('--manifest') || `backups/avatar-r2-${process.env.NEXMAXX_ENVIRONMENT || 'unknown'}.jsonl`);
const counts = { scanned: 0, eligible: 0, copied: 0, migrated: 0, restored: 0, alreadyR2: 0, skipped: 0, conflicted: 0, failed: 0 };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function readBounded(response, max = 1024 * 1024) {
  if (!response.ok) throw Object.assign(new Error(`Storage read returned ${response.status}`), { code: `HTTP_${response.status}` });
  if (Number(response.headers.get('content-length')) > max) { await response.body?.cancel(); throw new Error('Legacy avatar exceeds 1 MiB'); }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length; if (size > max) { throw new Error('Legacy avatar exceeds 1 MiB'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function sourceBytes(objectPath) {
  const url = `${process.env.SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/avatars/${objectPath}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` }, signal: AbortSignal.timeout(20000) });
      return await readBounded(response);
    } catch (error) {
      if (attempt === 2 || ['HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_404'].includes(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function append(record) {
  fs.appendFileSync(manifestPath, JSON.stringify({ at: new Date().toISOString(), environment: process.env.NEXMAXX_ENVIRONMENT, ...record }) + '\n', { mode: 0o600 });
}

async function main() {
  if (args.includes('--help')) {
    console.log('Dry-run: node scripts/migrate_avatar_photos.js [--school ID] [--manifest FILE]\nCopy and verify only: --copy-only\nChange references: --apply --health-url https://simsapi.nexsyrus.com/api/v1/healthz\nRestore unchanged migrated references: --rollback --apply --manifest FILE');
    return;
  }
  const known = new Set(['--apply','--copy-only','--rollback','--school','--manifest','--health-url']);
  for (let i=0;i<args.length;i++) { if (!known.has(args[i])) throw new Error(`Unknown option: ${args[i]}`); if (['--school','--manifest','--health-url'].includes(args[i]) && (!args[++i] || args[i].startsWith('--'))) throw new Error('Missing option value'); }
  if (school && !/^[1-9]\d*$/.test(school)) throw new Error('School must be a positive integer');
  if (copyOnly && (apply || rollback)) throw new Error('Choose copy-only or apply/rollback');
  const store = createAvatarObjectStore();
  if (apply && !rollback) {
    const healthUrl = value('--health-url');
    if (!healthUrl || !healthUrl.startsWith('https://')) throw new Error('Apply requires --health-url for the deployed backend');
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(15000) });
    const health = await response.json();
    if (!response.ok || health.avatar_storage !== 'r2' || health.avatar_delivery !== store.config.publicBase) throw new Error('Backend R2 write cutover is not verified; use --copy-only until deployed');
  }
  if (apply || copyOnly) { fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 }); }
  if (rollback) {
    if (!fs.existsSync(manifestPath)) throw new Error('Rollback manifest does not exist');
    const records = fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const record of rollbackCandidates(records, school)) {
      if (record.environment !== process.env.NEXMAXX_ENVIRONMENT || !store.keyForUrl(record.next, record.schoolId, record.personId)
        || !supabaseAvatarPath(record.previous, record.schoolId, record.personId, process.env.SUPABASE_URL)) throw new Error('Invalid rollback record');
      counts.scanned++;
      if (!apply) { counts.eligible++; continue; }
      const original = await sourceBytes(supabaseAvatarPath(record.previous, record.schoolId, record.personId, process.env.SUPABASE_URL));
      if (sha(original) !== record.checksum) { counts.conflicted++; continue; }
      const updated = await sql.begin(async tx => {
        const [row] = await tx`UPDATE persons SET photo_url = ${record.previous}, updated_at = now()
          WHERE school_id = ${record.schoolId} AND id = ${record.personId} AND photo_url = ${record.next} RETURNING id`;
        if (row) {
          await updatePhotoReferences(tx, record.schoolId, record.personId, record.previous);
          await tx`UPDATE school_stories SET author_photo_url = ${record.previous} WHERE school_id = ${record.schoolId} AND author_photo_url = ${record.next}`;
        }
        return row;
      });
      counts[updated ? 'restored' : 'conflicted']++;
      append({ ...record, status: updated ? 'restored' : 'rollback-conflict' });
    }
    return;
  }
  // Trusted operator traversal across tenants; every row update includes its school.
  let cursor = '00000000-0000-0000-0000-000000000000';
  while (true) {
    const rows = school
      ? await sql`SELECT id, school_id, photo_url, updated_at::text AS photo_version FROM persons WHERE id > ${cursor} AND school_id = ${Number(school)} AND photo_url IS NOT NULL AND photo_url <> '' ORDER BY id LIMIT 100`
      : await sql`SELECT id, school_id, photo_url, updated_at::text AS photo_version FROM persons WHERE id > ${cursor} AND photo_url IS NOT NULL AND photo_url <> '' ORDER BY id LIMIT 100`;
    if (!rows.length) break;
    for (let start = 0; start < rows.length; start += 4) {
      await Promise.all(rows.slice(start, start + 4).map(async row => {
        counts.scanned++;
        if (store.keyForUrl(row.photo_url, row.school_id, row.id)) { counts.alreadyR2++; return; }
        const sourcePath = supabaseAvatarPath(row.photo_url, row.school_id, row.id, process.env.SUPABASE_URL);
        if (!sourcePath) { counts.skipped++; if(apply || copyOnly) append({ schoolId: row.school_id, personId: row.id, status: 'unsupported-reference' }); return; }
        counts.eligible++;
        if (!apply && !copyOnly) return;
        const record = { schoolId: row.school_id, personId: row.id, previous: row.photo_url };
        try {
          const bytes = await sourceBytes(sourcePath);
          const meta = await sharp(bytes).metadata();
          if (meta.format !== 'jpeg') throw new Error('Legacy avatar is not a JPEG');
          const checksum = sha(bytes);
          const next = store.url(row.school_id, row.id, checksum);
          append({ ...record, next, checksum, status: 'copy-intent' });
          const object = await store.put(row.school_id, row.id, bytes, { version: checksum, legacy: true });
          if (sha(await store.read(object.url, row.school_id, row.id)) !== checksum) throw new Error('R2 checksum mismatch');
          if (sha(await readBounded(await fetch(object.url, { signal: AbortSignal.timeout(20000), cache: 'no-store' }))) !== checksum) throw new Error('Delivery checksum mismatch');
          counts.copied++;
          Object.assign(record, { next, checksum, size: bytes.length, legacyOversize: bytes.length > 100 * 1024 });
          if (copyOnly) { append({ ...record, status: 'copied' }); return; }
          // A second source read detects legacy overwrites during transfer.
          if (sha(await sourceBytes(sourcePath)) !== checksum) { counts.conflicted++; append({ ...record, status: 'source-changed' }); return; }
          const updated = await sql.begin(async tx => {
            const [person] = await tx`UPDATE persons SET photo_url = ${next}, updated_at = now() WHERE school_id = ${row.school_id} AND id = ${row.id}
              AND photo_url = ${row.photo_url} AND updated_at::text = ${row.photo_version} RETURNING id`;
            if (person) {
              await updatePhotoReferences(tx, row.school_id, row.id, next);
              await tx`DELETE FROM avatar_object_cleanup WHERE school_id = ${row.school_id} AND person_id = ${row.id} AND photo_url = ${next}`;
              await tx`UPDATE school_stories SET author_photo_url = ${next} WHERE school_id = ${row.school_id} AND author_photo_url = ${row.photo_url}`;
            }
            return person;
          });
          counts[updated ? 'migrated' : 'conflicted']++;
          append({ ...record, status: updated ? 'migrated' : 'database-conflict' });
        } catch (error) {
          counts.failed++;
          append({ ...record, status: 'failed', error: String(error.code || error.message).slice(0, 180) });
        }
      }));
    }
    cursor = rows.at(-1).id;
    console.log(JSON.stringify({ mode: apply ? 'apply' : copyOnly ? 'copy-only' : 'dry-run', ...counts }));
  }
}

try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
finally { console.log(JSON.stringify({ final: true, ...counts })); await sql.end({ timeout: 5 }); if (counts.failed || counts.conflicted) process.exitCode = 1; }
