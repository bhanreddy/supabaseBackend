import { encryptSource, sourceIdentity } from './providers.js';
import { smartVideoLink } from './sourceLinks.js';

import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { z } from 'zod';
import { fail } from './contracts.js';
import { hash, name } from './smartQrInput.js';
import { printHash } from './smartQrPrint.js';

// A private packaging service, separate from the console, signs the exact UTF-8 inventory bytes.
// There is deliberately no operation that turns a public resource into an authorised master.
export const intake = z.strictObject({
  record: z.string().min(1).max(32000),
  signature: z.base64().length(88),
});
const inventory = z.strictObject({
  environment: z.enum(['production', 'staging', 'proof']),
  expires_at: z.iso.datetime(),
  pool_id: z.uuid(),
  asset_id: z.uuid(),
  book_id: name,
  title: z.string().trim().min(1).max(150),
  duration: z.number().int().min(1).max(86400),
  rights_evidence: hash,
  rights_until: z.iso.datetime(),
  private_origin: z.literal(true),
  widevine: z.literal(true),
  fairplay: z.literal(true),
  public_copy: z.literal(false),
  provider: z.literal('private_drm'),
  state: z.enum(['processing', 'ready', 'revoked']),
  sequence: z.number().int().positive(),
});
export function validateIntake(b, env) {
  const denied = () => fail(403, 'INVALID_INTAKE', 'A current signed private packaging record is required.');
  if (!env.SMARTQR_INTAKE_PUBLIC_KEY) throw denied();
  const key = createPublicKey(env.SMARTQR_INTAKE_PUBLIC_KEY);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(b.record), key, Buffer.from(b.signature, 'base64'))
  )
    throw denied();
  let data;
  try {
    data = inventory.parse(JSON.parse(b.record));
  } catch {
    throw denied();
  }
  const remaining = Date.parse(data.expires_at) - Date.now();
  if (
    remaining <= 0 ||
    remaining > 600000 ||
    data.environment !== env.SMARTQR_ENV ||
    (data.state !== 'revoked' && Date.parse(data.rights_until) <= Date.now())
  )
    throw denied();
  return data;
}
export async function ingest(tx, env, pool, b, actor) {
  const a = validateIntake(b, env);
  if (a.pool_id !== pool.id)
    throw fail(403, 'INVALID_INTAKE', 'Packaging record belongs to a different pool.');
  const [book] = await tx`SELECT 1 FROM smartqr_books WHERE pool_id=${pool.id} AND book_id=${a.book_id}`;
  if (!book) throw fail(403, 'NO_ACCESS', 'Register the book first.');
  const [old] = await tx`SELECT * FROM smartqr_assets WHERE asset_id=${a.asset_id} FOR UPDATE`;
  if (old) {
    if (
      old.delivery !== 'private_drm' ||
      old.pool_id !== pool.id ||
      old.book_id !== a.book_id ||
      old.sequence >= a.sequence ||
      old.state === 'revoked' ||
      a.state === 'processing' ||
      (old.state === 'ready' && a.state !== 'revoked')
    )
      throw fail(409, 'STALE_INTAKE', 'Use the next valid provider status.');
    await tx`UPDATE smartqr_assets SET state=${a.state},sequence=${a.sequence},rights_until=${a.rights_until},rights_evidence=${a.rights_evidence}
 WHERE source_id=${old.source_id}`;
    if (a.state === 'revoked')
      await tx`UPDATE media_playback_sessions SET closed_at=now() WHERE source_id=${old.source_id} AND closed_at IS NULL`;
    return { source_id: old.source_id, state: a.state, sequence: a.sequence };
  }
  const [r] =
    await tx`INSERT INTO curriculum_resources(title,resource_type,storage_provider) VALUES(${a.title},'VIDEO','PRIVATE_DRM') RETURNING id`;
  await tx`INSERT INTO media_resources(resource_id,internal_name,duration_seconds,access_policy,created_by_internal_user_id)
 VALUES(${r.id},'SmartQR',${a.duration},'schoolims_scanner_only',${actor})`;
  const [s] =
    await tx`INSERT INTO media_sources(resource_id,version,provider,playback_mode,source_identity,encrypted_source_reference,duration_seconds,reason,created_by_internal_user_id)
 VALUES(${r.id},1,'private_drm','drm',${printHash('drm:' + a.asset_id)},'no-direct-source',${a.duration},'Private packaging',${actor}) RETURNING id`;
  await tx`INSERT INTO smartqr_assets(source_id,asset_id,access_policy,rights_evidence,rights_until,state,private_origin,widevine,fairplay,public_copy,pool_id,book_id,sequence)
 VALUES(${s.id},${a.asset_id},'schoolims_scanner_only',${a.rights_evidence},${a.rights_until},${a.state},true,true,true,false,${pool.id},${a.book_id},${a.sequence})`;
  return { source_id: s.id, state: a.state, sequence: a.sequence };
}

// A link is a candidate for this book, never a conversion of a private master.
// No submitted URL goes to the origin from the API or into the public catalogue.
export async function ingestLink(tx, env, p, body, actor) {
  let link;
  try {
    link = smartVideoLink(body.url, body.format);
  } catch {
    throw fail(422, 'INVALID_VIDEO_URL', 'Use a YouTube video or a direct HTTPS video or playlist link.');
  }
  const [target] = await ingestLinks(tx, env, p.pool_id, [{ placement: p, link }], actor, body);
  return target;
}

// Write each table once, even for a whole book. Only ciphertext, validated
// provider metadata and opaque identities are sent to PostgreSQL.
export async function ingestLinks(tx, env, poolId, changes, actor, options = {}) {
  const records = changes.map(({ placement, link }) => ({
    resource_id: randomUUID(),
    source_id: randomUUID(),
    book_id: placement.book_id,
    title: placement.topic,
    provider: link.provider,
    mode: link.playbackMode || 'youtube',
    identity: sourceIdentity(link),
    encrypted: encryptSource(link, env),
  }));
  const language = options.language ?? 'en';
  await tx`INSERT INTO curriculum_resources(id,title,resource_type,storage_provider,language_code)
    SELECT resource_id,title,'VIDEO','EXTERNAL_URL',${language}
    FROM jsonb_to_recordset(${tx.json(records.map(({ resource_id, title }) => ({ resource_id, title })))}::jsonb) x(resource_id uuid,title text)`;
  await tx`INSERT INTO media_resources(resource_id,internal_name,access_policy,created_by_internal_user_id)
    SELECT unnest(${records.map((r) => r.resource_id)}::uuid[]),'SmartQR URL','schoolims_scanner_only',${actor}`;
  await tx`INSERT INTO media_sources(id,resource_id,version,provider,playback_mode,source_identity,encrypted_source_reference,reason,created_by_internal_user_id)
    SELECT source_id,resource_id,1,provider,mode,identity,encrypted,'SmartQR URL proposal',${actor}
    FROM jsonb_to_recordset(${tx.json(records)}::jsonb) x(source_id uuid,resource_id uuid,provider text,mode text,identity text,encrypted text)`;
  await tx`INSERT INTO smartqr_assets(source_id,asset_id,access_policy,state,private_origin,widevine,fairplay,public_copy,pool_id,book_id,sequence,delivery)
    SELECT source_id,gen_random_uuid(),'schoolims_scanner_only','ready',false,false,false,true,${poolId},book_id,1,'linked'
    FROM jsonb_to_recordset(${tx.json(records.map(({ source_id, book_id }) => ({ source_id, book_id })))}::jsonb) x(source_id uuid,book_id text)`;
  return records.map((r) => ({
    source_id: r.source_id,
    language,
    start: options.start ?? 0,
    evidence_hash: options.evidence_hash ?? r.identity,
    provider: r.provider,
    format: r.mode,
  }));
}

// The same append-only version and guarded pointer update serve both the single
// editor and workbook imports. The published pointer is never touched here.
export async function saveDrafts(tx, drafts, actor) {
  const [mixed] = await tx`SELECT 1 FROM smartqr_placements p
    JOIN jsonb_to_recordset(${tx.json(drafts)}::jsonb) x(id uuid,target jsonb) ON p.id=x.id
    WHERE (p.draft->>'kind'='LEARNING_ACTIVITY' AND coalesce(x.target->>'kind','VIDEO_LESSON')<>'LEARNING_ACTIVITY')
       OR (p.destination IS NOT NULL AND p.destination<>coalesce(x.target->>'kind','VIDEO_LESSON')
       AND NOT (p.slot IS NOT NULL AND p.destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY')
         AND coalesce(x.target->>'kind','VIDEO_LESSON')='LEARNING_ACTIVITY')) LIMIT 1`;
  if (mixed)
    throw fail(409, 'DESTINATION_LOCKED', 'Use the lesson builder for this QR. Check for an existing draft.');
  await tx`INSERT INTO smartqr_versions(placement_id,version,target,source_id,evidence_hash,actor_id,reason)
    SELECT id,version,target,(target->>'source_id')::uuid,target->>'evidence_hash',${actor},reason
    FROM jsonb_to_recordset(${tx.json(drafts)}::jsonb) x(id uuid,version int,target jsonb,reason text)`;
  const updated = await tx`UPDATE smartqr_placements p
    SET draft=x.target || jsonb_build_object('version',x.version),revision=x.version,editor_id=${actor},updated_at=now()
    FROM jsonb_to_recordset(${tx.json(drafts)}::jsonb) x(id uuid,version int,target jsonb)
    WHERE p.id=x.id AND p.revision=x.version-1 AND p.status<>'ARCHIVED' RETURNING p.id`;
  if (updated.length !== drafts.length)
    throw fail(409, 'STALE_REVISION', 'A placement changed. Refresh and review the batch again.');
}
