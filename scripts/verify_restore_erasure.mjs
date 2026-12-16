#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { assertRestoreTarget, databaseIdentity } from '../jobs/backup/src/restoreTargetGuard.js';

const studentUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/i;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

class EvidenceError extends Error {}

function databaseConnection(value, name) {
  try {
    const url = new URL(value);
    const identity = databaseIdentity(value);
    if (!identity.database || !url.hostname || !url.username || url.hostname.includes(',') || url.hash ||
      [...url.searchParams.keys()].some((key) => key !== 'sslmode')) {
      throw new Error('unsupported connection parameters');
    }
    return { url, identity, fingerprint: sha256(identity.physical) };
  } catch {
    throw new EvidenceError(`${name} must identify a single PostgreSQL host, database and user. Only sslmode is accepted as a URL parameter.`);
  }
}

function evidenceTime(value, label) {
  const parsed = new Date(value);
  if (typeof value === 'string' && Number.isFinite(parsed.getTime())) {
    const canonical = parsed.toISOString();
    if (value === canonical || value === canonical.replace('.000Z', 'Z')) return parsed;
  }
  throw new EvidenceError(`${label} must be a valid UTC timestamp in ISO 8601 format.`);
}

function validateManifest(manifest, sourceFingerprint, requiredThrough) {
  if (manifest?.version !== 1 || manifest.sourceFingerprint !== sourceFingerprint ||
    !Array.isArray(manifest.entries) || manifest.entryCount !== manifest.entries.length) {
    throw new EvidenceError('Manifest version, source database or entry count could not be verified.');
  }

  const capturedAt = evidenceTime(manifest.capturedAt, 'Manifest capture time');
  if (capturedAt < requiredThrough || capturedAt > new Date()) {
    throw new EvidenceError('Manifest capture time must be at or after the required purge cutoff and cannot be in the future.');
  }

  const seen = new Set();
  for (const entry of manifest.entries) {
    const { schoolId, studentId } = entry ?? {};
    if (!Number.isInteger(schoolId) || schoolId < 1 || schoolId > 2_147_483_647 ||
      typeof studentId !== 'string' || !studentUuid.test(studentId)) {
      throw new EvidenceError('Manifest contains an invalid school or student identifier.');
    }
    const pair = `${schoolId}:${studentId}`;
    if (seen.has(pair)) throw new EvidenceError('Manifest contains a duplicate school/student entry.');
    seen.add(pair);
  }
  return manifest;
}

export function readPurgeManifest(bytes, { expectedDigest, sourceFingerprint, requiredThrough }) {
  if (typeof expectedDigest !== 'string' || !sha256Hex.test(expectedDigest) ||
    sha256(bytes) !== expectedDigest.toLowerCase()) {
    throw new EvidenceError('Manifest SHA-256 must match the value recorded by the incident owner.');
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new EvidenceError('Manifest is not valid JSON.');
  }
  return validateManifest(manifest, sourceFingerprint, evidenceTime(requiredThrough, 'Required purge cutoff'));
}

async function readSnapshot(connection, read) {
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(connection.identity.host);
  const sslMode = connection.url.searchParams.get('sslmode') ?? (local ? 'disable' : 'verify-full');
  const sql = postgres(connection.url.href, {
    port: Number(connection.url.port || 5432),
    ssl: sslMode === 'disable' ? false : sslMode,
    max: 1,
    prepare: false,
    connect_timeout: 10,
    connection: { statement_timeout: '30000' },
  });
  try {
    return await sql.begin('isolation level repeatable read read only', async (tx) => {
      // An RLS-filtered query could otherwise report a false pass.
      await tx`SET LOCAL row_security = off`;
      const [snapshot] = await tx`SELECT current_database() AS database, transaction_timestamp() AS "capturedAt"`;
      if (snapshot.database !== connection.identity.database) throw new EvidenceError('Connected database differs from the specified database.');
      return read(tx, snapshot);
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function captureManifest(source, file) {
  const manifest = await readSnapshot(source, async (tx, snapshot) => {
    const entries = await tx`
      SELECT DISTINCT school_id AS "schoolId", lower(reference) AS "studentId"
      FROM public.privacy_request_events
      WHERE action = 'STUDENT_DATABASE_PURGED'
      ORDER BY 1, 2
    `;
    return validateManifest({
      version: 1,
      sourceFingerprint: source.fingerprint,
      capturedAt: snapshot.capturedAt.toISOString(),
      entryCount: entries.length,
      entries,
    }, source.fingerprint, new Date(0));
  });
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  return { capturedAt: manifest.capturedAt, entryCount: manifest.entryCount, sha256: sha256(bytes) };
}

async function resurrectedStudents(target, entries) {
  return readSnapshot(target, async (tx) => {
    const matches = [];
    // Query even an empty manifest to validate that the table is readable without RLS.
    for (let offset = 0; offset < Math.max(entries.length, 1); offset += 1000) {
      const batch = tx.json(entries.slice(offset, offset + 1000));
      matches.push(...await tx`
        SELECT s.school_id AS "schoolId", s.id AS "studentId"
        FROM public.students AS s
        JOIN jsonb_to_recordset(${batch}::jsonb) AS p("schoolId" integer, "studentId" uuid)
          ON p."schoolId" = s.school_id AND p."studentId" = s.id
        ORDER BY s.school_id, s.id
      `);
    }
    return matches;
  });
}

async function main([mode, file, digest, cutoff, ...extra], env) {
  if (!file || extra.length || (mode === 'capture' && digest !== undefined) ||
    (mode === 'verify' && !cutoff) || !['capture', 'verify'].includes(mode)) {
    throw new EvidenceError('Usage: verify_restore_erasure.mjs capture <new-manifest.json> | verify <manifest.json> <sha256> <required-purge-cutoff-UTC>');
  }
  const source = databaseConnection(env.PURGE_SOURCE_DATABASE_URL, 'PURGE_SOURCE_DATABASE_URL');
  if (mode === 'capture') return captureManifest(source, file);

  const bytes = await readFile(file).catch(() => { throw new EvidenceError('Could not read the external purge manifest.'); });
  const manifest = readPurgeManifest(bytes, {
    expectedDigest: digest, sourceFingerprint: source.fingerprint, requiredThrough: cutoff,
  });
  const target = databaseConnection(env.RESTORE_TEST_DATABASE_URL, 'RESTORE_TEST_DATABASE_URL');
  try {
    assertRestoreTarget(source.url.href, target.url.href, env.RESTORE_TARGET_DISPOSABLE === 'true');
  } catch (error) {
    throw new EvidenceError(error.message);
  }
  const resurrected = await resurrectedStudents(target, manifest.entries);
  return { success: resurrected.length === 0, capturedAt: manifest.capturedAt, checkedStudents: manifest.entryCount, resurrected };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const report = await main(process.argv.slice(2), process.env);
    console.log(JSON.stringify(report, null, 2));
    if (report.success === false) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof EvidenceError ? error.message : 'Could not capture or verify purge evidence. Check database access, schema, and manifest output path.';
    console.error(message);
    process.exitCode = 1;
  }
}
