import { subjectStarters } from './subjectActivities.js';
import { LESSON, validateLesson, editLesson, expansionSeed } from './lessonContent.js';
import { READING, readingChoices, buildReading, checkReading } from '../fluency/readingContent.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ingest, ingestLink, ingestLinks, saveDrafts, intake } from './smartQrIngest.js';
import { fail } from './contracts.js';
import { reserveReceipt } from '../curriculum/authoringReceipt.js';
import {
  gradeCode,
  poolKey,
  primaryCatalog,
  describePool,
  subjectLabel,
} from '../curriculum/primaryCatalog.js';
import { checkNewPool, provision, reserveRanges } from './smartQrProvision.js';
import { schemas, agentActions, collectionActions, csvRows, spreadsheet } from './smartQrInput.js';
import {
  checkExcelRows,
  excelItems,
  exportWorkbook,
  readExcelUpload,
  planVideoImport,
} from './smartQrExcel.js';
import { prefixes, printHash, renderRelease, reconcile } from './smartQrPrint.js';
import { createSmartPlayback, asset, providerReady, linkReady, checkDelivery } from './smartQrPlayback.js';

const deny = () => fail(403, 'NO_ACCESS', 'No access to this book or operation.');
const stale = () => fail(409, 'STALE_REVISION', 'Reload the pool and check the latest revision.');
const frozen = () => fail(409, 'ISSUANCE_BLOCKED', 'Allocation or printing is suspended.');
const conflict = () => fail(409, 'ANCHOR_CONFLICT', 'This anchor belongs to another source or concept.');
// Both automatic claims and Excel mappings bind only identities issued by this
// pool. Match the anchor and the slot again in SQL before accepting any row.
async function insertPlacements(tx, pool, items, actor) {
  const batch = tx.json(
    items.map((x) => ({
      placement_id: x.placement_id,
      book_id: x.book_id,
      chapter_id: x.chapter_id,
      concept_id: x.concept_id,
      title: x.title,
      page: String(x.page ?? ''),
      slot: x.slot,
      payload: x.payload,
      checksum: printHash(x.payload),
    })),
  );
  await tx`INSERT INTO smartqr_anchors(placement_id,book_id,chapter_id,concept_id,created_by)
    SELECT placement_id,book_id,chapter_id,concept_id,${actor}
    FROM jsonb_to_recordset(${batch}::jsonb) x(placement_id text,book_id text,chapter_id text,concept_id text)
    ORDER BY placement_id ON CONFLICT DO NOTHING`;
  const rows =
    await tx`INSERT INTO smartqr_placements(pool_id,slot,code,placement_key,anchor,book_id,chapter_id,book,chapter,edition,class_code,subject,page,topic,language,origin,svg,checksum,editor_id,contributor)
    SELECT s.pool_id,s.ordinal,s.payload,x.placement_id,x.placement_id,x.book_id,x.chapter_id,x.book_id,x.chapter_id,
      ${pool.edition},${pool.grade},${pool.subject},x.page,x.title,'en','','',x.checksum,${actor},${actor}
    FROM jsonb_to_recordset(${batch}::jsonb) x(placement_id text,book_id text,chapter_id text,concept_id text,title text,page text,slot int,payload text,checksum text)
    JOIN smartqr_anchors a USING(placement_id,book_id,chapter_id,concept_id)
    JOIN smartqr_slots s ON s.pool_id=${pool.id} AND s.ordinal=x.slot AND s.payload=x.payload
    RETURNING *`;
  if (rows.length !== items.length) throw conflict();
  return rows;
}
async function transaction(sql, work) {
  for (let n = 0; ; n++) {
    try {
      return await sql.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout='2s'`;
        await tx`SET LOCAL statement_timeout='12s'`;
        return work(tx);
      });
    } catch (e) {
      if (!['40001', '40P01', '55P03'].includes(e.code) || n >= 3) throw e;
      await delay(30 * 2 ** n + Math.random() * 40);
    }
  }
}
const admin = async (tx, actor) => {
  const [r] =
    await tx`SELECT role FROM internal_users WHERE id=${actor.actorId} AND status='ACTIVE' FOR SHARE`;
  if (!r) throw deny();
  return ['FOUNDER', 'SUPER_ADMIN'].includes(r.role);
};
const poolPage = (p, pool, privileged) => ({
  id: p.id,
  placement_id: p.anchor,
  book_id: p.book_id,
  chapter_id: p.chapter_id,
  concept_id: p.concept_id,
  slot: p.slot,
  title: p.topic,
  page: Number(p.page) || null,
  revision: p.revision,
  media_state: p.status === 'DISABLED' ? 'disabled' : p.published_version ? 'published' : 'pending',
  ...(privileged
    ? {
        label: p.slot
          ? [pool.grade, pool.subject, pool.edition, String(p.slot).padStart(3, '0')].join('/')
          : 'Legacy',
        contributor: p.contributor,
        destination: p.destination,
        scannerOrigin: p.scanner_origin || undefined,
        expansion: expansionSeed(p),
        lesson: p.published_target?.kind === LESSON ? p.published_target : undefined,
        readingSources: readingChoices(pool, p.slot ? { ...p, destination: LESSON } : p),
        version: p.published_version,
        published_provider: p.published_provider,
        draft: p.draft,
      }
    : {}),
  ...(pool.environment === 'proof' && p.slot ? { payload: p.code } : {}),
});
async function scoped(tx, pool, actor, privileged, book) {
  const [allowed] = await tx`SELECT 1 FROM smartqr_books b WHERE b.pool_id=${pool.id} AND b.book_id=${book}
 AND (${privileged} OR EXISTS(SELECT 1 FROM smartqr_grants g WHERE g.actor_id=${actor.actorId}
 AND g.pool_id=b.pool_id AND g.book_id=b.book_id)) LIMIT 1`;
  if (!allowed) throw deny();
}
export const operations = { ...schemas, ingest: intake };
export function createSmartQrService(sql, deps = {}) {
  const { env = process.env } = deps;
  const environment = Object.hasOwn(prefixes, env.SMARTQR_ENV) ? env.SMARTQR_ENV : null;
  const ready = () => linkReady(env) || providerReady(deps);
  const validatePublished = async (tx, pool, version, row) => {
    if (row.destination === LESSON) return validateLesson(tx, row, version.target, env, asset);
    if (row.destination === READING) return checkReading(pool, row, version.target);
    const source = version.source_id;
    const current = await asset(tx, source, row, env);
    if (environment === 'production') checkDelivery(current, deps);
  };
  const issuanceEnabled = () =>
    !!environment && env.SMARTQR_ISSUANCE === 'enabled' && (environment !== 'production' || ready());
  const issuing = () => {
    if (!issuanceEnabled()) throw frozen();
  };
  const availability = () => ({
    environment,
    issuanceEnabled: issuanceEnabled(),
    ready: ready(),
    linksReady: linkReady(env),
    drmReady: providerReady(deps),
    linksConfigured: /^[a-f0-9]{64}$/i.test(env.MEDIA_SOURCE_ENCRYPTION_KEY || ''),
  });
  async function list(actor, poolId, book) {
    return transaction(sql, async (tx) => {
      const privileged = await admin(tx, actor);
      if (!poolId) {
        if (!privileged) throw deny();
        const catalog = await primaryCatalog(tx);
        const pools =
          await tx`SELECT b.*,(SELECT count(*)::int FROM smartqr_placements p WHERE p.pool_id=b.id AND p.slot IS NOT NULL) AS used
 FROM smartqr_pools b WHERE environment=${environment} ORDER BY grade,subject,edition`;
        const legacy =
          await tx`SELECT id,book,chapter,placement_key,edition,topic,revision,status FROM smartqr_placements WHERE pool_id IS NULL ORDER BY book,chapter`;
        return {
          ...availability(),
          catalog,
          pools: pools.map((pool) => describePool(pool, catalog)),
          legacy,
        };
      }
      return poolDetail(tx, actor, privileged, poolId, book);
    });
  }
  async function poolDetail(tx, actor, privileged, poolId, book, slot = null) {
    const [pool] =
      await tx`SELECT * FROM smartqr_pools WHERE id=${poolId} AND environment=${environment} FOR SHARE`;
    if (!pool || (!privileged && !book)) throw deny();
    if (book) await scoped(tx, pool, actor, privileged, book);
    const pages =
      await tx`SELECT p.*,a.concept_id,v.target AS published_target,v.target->>'provider' AS published_provider FROM smartqr_placements p JOIN smartqr_anchors a ON a.placement_id=p.anchor
 LEFT JOIN smartqr_versions v ON v.placement_id=p.id AND v.version=p.published_version
 WHERE pool_id=${poolId} AND (${book || null}::text IS NULL OR p.book_id=${book || null}) AND (${slot}::int IS NULL OR p.slot=${slot}) ORDER BY slot`;
    const assignments = pages.map((p) => poolPage(p, pool, privileged));
    if (!privileged) return { revision: pool.revision, assignments, csv: spreadsheet(assignments) };
    // A phone scan only needs this placement, never the other 99 lessons or a CSV.
    const pageId = pages[0]?.id ?? null;
    const history =
      await tx`SELECT action,actor_id,change,created_at FROM smartqr_audit WHERE pool_id=${poolId}
          AND (${slot}::int IS NULL OR change->>'id'=${pageId}::text OR change->'ids' ? ${pageId}::text)
          ORDER BY id DESC`;
    if (pages.some((p) => p.destination === LESSON || p.draft?.kind === LESSON)) {
      const reviewed =
        await tx`SELECT 'lessonApproved' AS action,r.reviewer AS actor_id,r.reviewed_at AS created_at,
          jsonb_build_object('id',p.id,'version',r.version,'revision',r.revision,'enabled',rv.enabled) AS change
          FROM smartqr_reviews r JOIN smartqr_placements p ON p.id=r.placement_id
          JOIN smartqr_reviewers rv ON rv.user_id=r.reviewer AND rv.school_id=r.school_id
          WHERE p.pool_id=${poolId} AND (${slot}::int IS NULL OR p.slot=${slot}) AND (p.destination='LEARNING_ACTIVITY' OR p.draft->>'kind'='LEARNING_ACTIVITY') AND r.reviewed_at IS NOT NULL`;
      history.push(...reviewed);
      history.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    }
    const books =
      slot && pageId
        ? []
        : await tx`SELECT book_id,chapter_id FROM smartqr_books WHERE pool_id=${poolId} ORDER BY book_id,chapter_id`;
    const assets =
      slot && pages[0]?.destination !== 'VIDEO_LESSON'
        ? []
        : await tx`SELECT a.source_id,a.book_id,a.state,a.public_copy,a.rights_until,r.title,a.delivery,s.provider FROM smartqr_assets a JOIN media_sources s ON a.source_id=s.id JOIN curriculum_resources r ON r.id=s.resource_id WHERE a.pool_id=${poolId}
          AND (${slot}::int IS NULL OR (a.book_id=${pages[0]?.book_id || null} AND a.delivery='private_drm'))`;
    if (slot) {
      const [access] = pageId
        ? await tx`SELECT 1 FROM smartqr_entitlements
          WHERE pool_id=${poolId} AND book_id=${pages[0].book_id} LIMIT 1`
        : [];
      return {
        pool,
        hasBookAccess: Boolean(access),
        assignments: assignments.map(({ payload, ...page }) => page),
        books,
        assets,
        history,
        starters: subjectStarters(pool.subject),
      };
    }
    const releases =
      await tx`SELECT r.id,r.book_id,r.revision,r.manifest_hash,r.pdf_hash,a.print_date FROM smartqr_releases r LEFT JOIN smartqr_approvals a ON a.release_id=r.id WHERE r.pool_id=${poolId} ORDER BY created_at DESC`;
    const templates =
      await tx`SELECT id, book_id,name FROM smartqr_lesson_templates WHERE pool_id=${pool.id} ORDER BY name`;
    return {
      pool,
      assignments,
      templates,
      starters: subjectStarters(pool.subject),
      books,
      assets,
      history,
      releases,
      csv: spreadsheet(assignments),
    };
  }
  async function run(op, poolId, input, actor) {
    if (!Object.hasOwn(operations, op) || collectionActions.has(op) !== (poolId == null)) throw deny();
    const b = operations[op].parse(input);
    z.uuid().parse(actor.key);
    const fromExcel = op === 'assignExcel';
    const importing = op === 'importExcel';
    const items = fromExcel
      ? excelItems(poolId, b)
      : op === 'claim'
        ? b.placements
        : op === 'csv'
          ? csvRows(b.csv)
          : null;
    if (items) {
      for (const p of items) p.concept_id ??= p.placement_id;
      if (new Set(items.map((p) => p.placement_id)).size !== items.length)
        throw fail(422, 'DUPLICATE_ANCHOR', 'One row per placement.');
    }
    return transaction(sql, async (tx) => {
      const privileged = await admin(tx, actor);
      if (!privileged && !agentActions.has(op)) throw deny();
      if (op === 'lessonSavePublish' && (!privileged || actor.canPublish !== true)) throw deny();
      // Read-only exact match. No issuance, receipts or raw payloads in responses.
      if (op === 'lookup') {
        const [hit] = await tx`SELECT s.pool_id,s.ordinal AS slot,b.grade,b.subject,b.edition,b.environment,
            p.id AS placement,p.status,p.published_version
          FROM smartqr_slots s JOIN smartqr_pools b ON b.id=s.pool_id AND b.environment=s.environment
          LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal AND p.code=s.payload
          WHERE s.environment=${environment} AND s.payload=${b.payload}`;
        if (!hit) throw fail(404, 'QR_NOT_FOUND', 'This QR is not registered in the current environment.');
        if (!b.editor) return hit;
        if (hit.status === 'ARCHIVED') throw fail(409, 'QR_ARCHIVED', 'This page has been archived.');
        const detail = await poolDetail(tx, actor, privileged, hit.pool_id, null, hit.slot);
        if (
          (detail.assignments[0]?.id ?? null) !== hit.placement ||
          (detail.assignments[0]?.version ?? null) !== hit.published_version
        )
          throw fail(409, 'STALE_REVISION', 'This placement changed. Scan again.');
        return {
          ...hit,
          editor: {
            ...availability(),
            canPublish: actor.canPublish === true && env.SMARTQR_PLAYBACK === 'enabled',
            detail,
          },
        };
      }
      const upload = importing ? await readExcelUpload(b.workbook) : null;
      let pool, p, release;
      const bulk = op === 'provision' || op === 'workbooks';
      if (collectionActions.has(op)) issuing();
      else {
        [pool] =
          await tx`SELECT * FROM smartqr_pools WHERE id=${poolId} AND environment=${environment} FOR UPDATE`;
        if (!pool) throw deny();
        if (op === 'workbook' || fromExcel || importing) {
          issuing();
          if (pool.frozen) throw frozen();
        }
        if (b.id) {
          [p] = await tx`SELECT * FROM smartqr_placements WHERE id=${b.id} FOR UPDATE`;
          if (!p || (op === 'adopt' ? p.pool_id && p.pool_id !== pool.id : p.pool_id !== pool.id))
            throw deny();
        }
        if (b.release_id) {
          [release] =
            await tx`SELECT * FROM smartqr_releases WHERE id=${b.release_id} AND pool_id=${pool.id}`;
          if (!release) throw deny();
        }
        if (items) {
          const valid = await tx`SELECT book_id,chapter_id FROM smartqr_books WHERE pool_id=${poolId}`;
          const grants = privileged
            ? []
            : await tx`SELECT book_id FROM smartqr_grants WHERE pool_id=${poolId} AND actor_id=${actor.actorId}`;
          for (const row of items)
            if (
              !valid.some((v) => v.book_id === row.book_id && v.chapter_id === row.chapter_id) ||
              (!privileged && !grants.some((g) => g.book_id === row.book_id))
            )
              throw deny();
        } else if (op !== 'register' && (b.book_id || p || release))
          await scoped(tx, pool, actor, privileged, b.book_id || p?.book_id || release?.book_id);
      }
      if (!privileged && op === 'export' && environment === 'production') throw deny();
      const dry = (op === 'csv' || importing || op === 'provision') && !b.snapshot;
      const receipt =
        ['review', 'reconcile'].includes(op) || dry
          ? null
          : await reserveReceipt(tx, actor.actorId, 'smartqr.v2', actor.key, {
              privileged,
              ...(bulk ? { environment } : {}),
              poolId: poolId || null,
              op,
              body: b,
            });
      if (receipt?.replay) {
        if (op === 'workbooks') {
          const ids = receipt.replay.poolIds;
          const open = await tx`SELECT id FROM smartqr_pools WHERE id=ANY(${ids}::uuid[])
            AND environment=${environment} AND lower(edition)=${b.edition} AND NOT frozen ORDER BY id FOR SHARE`;
          if (open.length !== ids.length) throw frozen();
        }
        return receipt.replay;
      }
      if (bulk) {
        const result = await provision(tx, environment, actor.actorId, b, op);
        return receipt ? receipt.finish(result) : result;
      }
      if (b.revision && b.revision !== (p || pool).revision) throw stale();
      const finish = async (result, change, bump = true) => {
        if (bump) await tx`UPDATE smartqr_pools SET revision=revision+1 WHERE id=${pool.id}`;
        await tx`INSERT INTO smartqr_audit(pool_id,actor_id,action,change) VALUES(${pool.id},${actor.actorId},${op},${tx.json(change)})`;
        return receipt ? receipt.finish(result) : result;
      };
      if (op === 'create') {
        await checkNewPool(tx, b);
        [pool] = await tx`INSERT INTO smartqr_pools(grade,subject,edition,capacity,environment,created_by)
 VALUES(${b.grade},${b.subject},${b.edition},${b.capacity},${environment},${actor.actorId}) RETURNING *`;
        await reserveRanges(tx, [{ ...pool, first: 1 }]);
        return finish(pool, b, false);
      }
      if (op === 'capacity') {
        if (b.capacity < pool.capacity) throw fail(409, 'CANNOT_SHRINK', 'Issued slots are permanent.');
        if (b.capacity > pool.capacity) {
          issuing();
          await reserveRanges(tx, [{ ...pool, capacity: b.capacity, first: pool.capacity + 1 }]);
        }
        await tx`UPDATE smartqr_pools SET capacity=${b.capacity},frozen=${b.frozen} WHERE id=${pool.id}`;
        return finish(b, { ...b, previous: pool.capacity });
      }
      if (op === 'workbook') {
        const { result, first, last, changed } = await exportWorkbook(
          tx,
          describePool(pool, await primaryCatalog(tx)),
          b.first,
        );
        return finish(result, { first, last, revision: result.revision }, changed);
      }
      if (importing) {
        if (!/^[a-f0-9]{64}$/i.test(env.MEDIA_SOURCE_ENCRYPTION_KEY || ''))
          throw fail(503, 'MEDIA_UNCONFIGURED', 'Configure video link encryption before importing.');
        const { preview, missing, changes } = await planVideoImport(tx, pool, b, upload, actor.actorId);
        if (dry) return preview;
        if (preview.snapshot !== b.snapshot) throw stale();
        if (missing.length) {
          const added = await insertPlacements(tx, pool, missing, actor.actorId);
          const bySlot = new Map(added.map((p) => [p.slot, p]));
          for (const change of changes) change.placement ??= bySlot.get(change.slot);
        }
        const revisions = [];
        if (changes.length) {
          const targets = await ingestLinks(tx, env, pool.id, changes, actor.actorId);
          const drafts = changes.map(({ placement }, i) => ({
            id: placement.id,
            version: placement.revision + 1,
            target: targets[i],
            reason: 'Excel video import',
          }));
          await saveDrafts(tx, drafts, actor.actorId);
          for (const { id, version, target } of drafts)
            revisions.push({ id, version, source_id: target.source_id });
        }
        const result = {
          revision: pool.revision + Number(changes.length > 0),
          created: missing.length,
          drafts: changes.length,
          unchanged: preview.rows.length - changes.length,
          skipped: preview.skipped,
        };
        return finish(result, { ...result, revisions }, changes.length > 0);
      }
      if (op === 'ingest') {
        const result = await ingest(tx, env, pool, b, actor.actorId);
        return finish(result, result);
      }
      if (op === 'register') {
        if (z.uuid().safeParse(b.book_id).success) {
          const [match] =
            await tx`SELECT o.standard_grade_level AS grade, o.canonical_subject_code AS subject FROM curriculum_book_chapters c JOIN curriculum_books k ON k.id=c.book_id
 JOIN curriculum_offerings o ON o.id=k.offering_id WHERE c.book_id=${b.book_id} AND c.master_chapter_id::text=${b.chapter_id}
 AND c.is_active AND lower(k.edition)=lower(${pool.edition})`;
          if (!match || poolKey(match) !== poolKey(pool)) throw deny();
        }
        await tx`INSERT INTO smartqr_books VALUES(${pool.id},${b.book_id},${b.chapter_id})`;
        return finish(b, b);
      }
      if (op === 'grant') {
        if (b.enabled)
          await tx`INSERT INTO smartqr_grants VALUES(${pool.id},${b.book_id},${b.actor_id}) ON CONFLICT DO NOTHING`;
        else
          await tx`DELETE FROM smartqr_grants WHERE pool_id=${pool.id} AND book_id=${b.book_id} AND actor_id=${b.actor_id}`;
        return finish(b, b);
      }
      if (op === 'entitlement') {
        if (b.enabled) {
          const [cl] =
            await tx`SELECT code FROM classes WHERE id=${b.class_id} AND school_id=${b.school_id} AND deleted_at IS NULL`;
          if (!cl || gradeCode(cl.code) !== gradeCode(pool.grade)) throw deny();
          await tx`INSERT INTO smartqr_entitlements VALUES(${pool.id},${b.book_id},${b.school_id},${b.class_id}) ON CONFLICT DO NOTHING`;
        } else
          await tx`DELETE FROM smartqr_entitlements WHERE pool_id=${pool.id} AND book_id=${b.book_id} AND school_id=${b.school_id} AND class_id=${b.class_id}`;
        return finish(b, b);
      }
      async function anchor(x) {
        await tx`INSERT INTO smartqr_anchors VALUES(${x.placement_id},${x.book_id},${x.chapter_id},${x.concept_id},${actor.actorId}) ON CONFLICT DO NOTHING`;
        const [valid] =
          await tx`SELECT 1 FROM smartqr_anchors WHERE placement_id=${x.placement_id} AND book_id=${x.book_id} AND chapter_id=${x.chapter_id} AND concept_id=${x.concept_id}`;
        if (!valid) throw conflict();
      }
      if (op === 'adopt') {
        if (
          p.pool_id ||
          p.edition !== pool.edition ||
          p.status === 'ARCHIVED' ||
          (p.code[3] === 'P') !== (environment === 'production')
        )
          throw conflict();
        await anchor({ ...b, placement_id: p.placement_key });
        await tx`UPDATE smartqr_placements SET pool_id=${pool.id},anchor=placement_key,book_id=${b.book_id},chapter_id=${b.chapter_id},
 contributor=${actor.actorId},published_version=NULL,draft=NULL,status='DISABLED',revision=revision+1 WHERE id=${p.id}`;
        return finish({ id: p.id }, b);
      }
      if (op === 'lessonBind') {
        if (!privileged) throw deny();
        issuing();
        if (pool.frozen || b.last > pool.capacity) throw frozen();
        const [chapter] =
          await tx`SELECT 1 FROM smartqr_books WHERE pool_id=${poolId} AND book_id=${b.book_id} AND chapter_id=${b.chapter_id}`;
        if (!chapter) throw deny();
        // Explicit range binding is also valid for Excel holds. Read the exact
        // values under the pool lock and reject the entire range on a conflict.
        const slots = await tx`SELECT s.ordinal AS slot,s.payload FROM smartqr_slots s
          LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal
          WHERE s.pool_id=${poolId} AND s.ordinal BETWEEN ${b.first} AND ${b.last} AND p.id IS NULL ORDER BY s.ordinal`;
        if (slots.length !== b.last - b.first + 1)
          throw fail(409, 'SLOT_ASSIGNED', 'Choose only unassigned slots in this class and subject.');
        const rows = slots.map((s) => ({
          ...s,
          title: subjectLabel(pool.subject) + ' ' + String(s.slot).padStart(3, '0'),
          page: null,
        }));
        const mapped = excelItems(poolId, { ...b, rows }).map((x) => ({ ...x, concept_id: x.placement_id }));
        const added = await insertPlacements(tx, pool, mapped, actor.actorId);
        const ids = added.map((x) => x.id);
        await tx`UPDATE smartqr_placements SET destination='LEARNING_ACTIVITY' WHERE id=ANY(${ids}::uuid[])`;
        return finish({ count: ids.length }, { ...b, ids });
      }
      if (items) {
        const existing =
          await tx`SELECT p.*,a.concept_id FROM smartqr_placements p JOIN smartqr_anchors a ON a.placement_id=p.anchor WHERE pool_id=${pool.id}`;
        const byAnchor = new Map(existing.map((r) => [r.anchor, r]));
        const missing = items.filter((x) => !byAnchor.has(x.placement_id));
        if (fromExcel) {
          await checkExcelRows(tx, pool, items, existing);
          if (items.some((x) => byAnchor.has(x.placement_id) && byAnchor.get(x.placement_id).slot !== x.slot))
            throw conflict();
        } else if (missing.some((x) => /^excel-[0-9a-f-]{36}-[0-9]+$/i.test(x.placement_id))) {
          throw fail(422, 'EXCEL_ANCHOR', 'Use Map Excel rows for reserved Excel placements.');
        }
        const [bad] =
          await tx`SELECT 1 FROM jsonb_to_recordset(${tx.json(items)}::jsonb) x(placement_id text,book_id text,chapter_id text,concept_id text)
 JOIN smartqr_anchors a USING(placement_id) WHERE (a.book_id,a.chapter_id,a.concept_id)<>(x.book_id,x.chapter_id,x.concept_id) LIMIT 1`;
        if (bad) throw conflict();
        const available =
          pool.capacity - pool.excel_through - existing.filter((r) => r.slot > pool.excel_through).length;
        if (!fromExcel && missing.length > available)
          throw Object.assign(fail(409, 'CAPACITY', 'Insufficient slots. No changes made.'), {
            counts: { requested: missing.length, available, additional: missing.length - available },
          });
        const snapshot = printHash(JSON.stringify([actor.actorId, pool.id, pool.revision, items]));
        if (dry) return { requested: missing.length, available, snapshot, csv: spreadsheet(items) };
        if (b.snapshot && b.snapshot !== snapshot) throw stale();
        if (missing.length) {
          issuing();
          if (pool.frozen) throw frozen();
          const free = fromExcel
            ? missing.map((x) => ({ ordinal: x.slot, payload: x.payload }))
            : await tx`SELECT s.ordinal,s.payload FROM smartqr_slots s LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal
 WHERE s.pool_id=${pool.id} AND s.ordinal > ${pool.excel_through} AND p.id IS NULL ORDER BY s.ordinal LIMIT ${missing.length}`;
          if (free.length !== missing.length) throw frozen();
          const added = await insertPlacements(
            tx,
            pool,
            missing.map((x, i) => ({ ...x, slot: free[i].ordinal, payload: free[i].payload })),
            actor.actorId,
          );
          const concepts = new Map(missing.map((x) => [x.placement_id, x.concept_id]));
          for (const row of added) byAnchor.set(row.anchor, { ...row, concept_id: concepts.get(row.anchor) });
        }
        if (b.learning) {
          if (
            !privileged ||
            items.some((x) => {
              const a = byAnchor.get(x.placement_id);
              return a.destination !== LESSON && !missing.includes(x);
            })
          )
            throw deny();
          const ids = missing.map((x) => byAnchor.get(x.placement_id).id);
          if (ids.length)
            await tx`UPDATE smartqr_placements SET destination='LEARNING_ACTIVITY' WHERE id=ANY(${ids}::uuid[])`;
          for (const x of missing) byAnchor.get(x.placement_id).destination = LESSON;
        }
        const assignments = items.map((x) => poolPage(byAnchor.get(x.placement_id), pool, privileged));
        return finish(
          { assignments, revision: pool.revision + Number(!!missing.length) },
          { assigned: missing.map((x) => byAnchor.get(x.placement_id).id) },
          !!missing.length,
        );
      }
      if (op.startsWith('lesson')) {
        if (!privileged) throw deny();
        const verifyAsset = async (...args) => {
          const a = await asset(...args);
          if (op === 'lessonSavePublish') checkDelivery(a, deps);
          return a;
        };
        return editLesson({ tx, p, pool, op, b, actor: actor.actorId, env, finish, asset: verifyAsset });
      }
      if (op === 'approveMap') {
        const [valid] =
          await tx`SELECT count(*)::int AS n,bool_and(page ~ '^[1-9][0-9]*$' AND status NOT IN ('DISABLED','ARCHIVED')) AS ready
 FROM smartqr_placements WHERE pool_id=${pool.id} AND book_id=${b.book_id} AND slot IS NOT NULL`;
        if (!valid.n || !valid.ready)
          throw fail(409, 'MAP_INCOMPLETE', 'Check every placement and page number.');
        return finish({ approved: true }, b, false);
      }
      if (op === 'export') {
        issuing();
        if (environment === 'production') {
          const [approved] =
            await tx`SELECT 1 FROM smartqr_audit WHERE pool_id=${pool.id} AND action='approveMap'
 AND change->>'book_id'=${b.book_id} AND change->>'revision'=${String(pool.revision)} LIMIT 1`;
          if (!privileged || !approved) throw frozen();
        }
        const rows =
          await tx`SELECT * FROM smartqr_placements WHERE pool_id=${pool.id} AND book_id=${b.book_id} AND slot IS NOT NULL ORDER BY slot`;
        for (const row of rows)
          if (row.status === 'ACTIVE') {
            const [version] =
              await tx`SELECT source_id,target FROM smartqr_versions WHERE placement_id=${row.id} AND version=${row.published_version}`;
            await validatePublished(tx, pool, version, row);
            if (row.destination === LESSON) row.lesson = version.target;
          }
        // An untyped page in an older/ordinary book export must stay a video placement.
        await tx`UPDATE smartqr_placements SET destination='VIDEO_LESSON' WHERE pool_id=${pool.id}
          AND book_id=${b.book_id} AND slot IS NOT NULL AND destination IS NULL AND status<>'ARCHIVED'`;
        const result = await renderRelease(tx, pool, rows, b.plain, actor.actorId);
        return finish(result, { release_id: result.release_id, manifest_hash: result.manifest_hash }, false);
      }
      if (release) {
        const published =
          await tx`SELECT p.*,v.source_id,v.target FROM smartqr_placements p JOIN smartqr_versions v
 ON v.placement_id=p.id AND v.version=p.published_version WHERE p.pool_id=${pool.id} AND p.book_id=${release.book_id} AND p.status='ACTIVE'`;
        for (const row of published) await validatePublished(tx, pool, row, row);
        if (environment === 'production' || op === 'approve') issuing();
        const checked = await reconcile(tx, pool, release, b, actor.actorId);
        if (op === 'approve') {
          return finish(
            checked,
            { release_id: b.release_id, final_pdf_hash: b.final_pdf_hash, print_date: b.print_date },
            false,
          );
        }
        return checked;
      }
      if (p.status === 'ARCHIVED') throw deny();
      const editingLesson = p.destination === LESSON || p.draft?.kind === LESSON;
      if (op === 'metadata') {
        await tx`UPDATE smartqr_placements SET topic=${b.title},page=${String(b.page ?? '')},editor_id=${actor.actorId},updated_at=now(),revision=revision+1 WHERE id=${p.id}`;
        return finish(
          { revision: p.revision + 1 },
          { id: p.id, page: b.page, prior: p.page, title_hash: printHash(b.title), revision: b.revision },
        );
      }
      if (op === 'disable') {
        await tx`UPDATE smartqr_placements SET status='DISABLED',revision=revision+1 WHERE id=${p.id}`;
        if (editingLesson)
          await tx`UPDATE smartqr_lesson_sessions SET closed_at=now() WHERE placement_id=${p.id} AND closed_at IS NULL`;
        if (editingLesson || p.destination === READING)
          await tx`UPDATE smartqr_readings SET closed_at=now() WHERE placement_id=${p.id} AND closed_at IS NULL`;
        await tx`UPDATE media_playback_sessions SET closed_at=now() WHERE placement_id=${p.id} AND closed_at IS NULL`;
        return finish({ disabled: true }, b);
      }
      if (editingLesson && op !== 'review') throw deny();
      if (op.startsWith('reading')) {
        if (p.destination === 'VIDEO_LESSON' || !p.slot) throw deny();
        if (!p.destination) {
          const [printed] = await tx`SELECT 1 FROM smartqr_releases WHERE pool_id=${p.pool_id}
            AND page_map @> jsonb_build_array(jsonb_build_object('placement_id',${p.anchor}::text)) LIMIT 1`;
          if (printed) throw fail(409, 'ALREADY_PRINTED', 'Choose a new placement for Read with Nexy.');
        }
        if (op === 'readingDraft' || op === 'readingRestore') {
          let target;
          if (op === 'readingRestore') {
            const [old] =
              await tx`SELECT target FROM smartqr_versions WHERE placement_id=${p.id} AND version=${b.version}`;
            if (old?.target.kind !== READING) throw deny();
            target = old.target;
          } else target = buildReading(pool, p, b.selection);
          await checkReading(pool, p, target);
          const version = p.revision + 1;
          await saveDrafts(
            tx,
            [{ id: p.id, version, target, reason: b.reason || 'Read with Nexy' }],
            actor.actorId,
          );
          return finish({ version }, { id: p.id, version, digest: target.textDigest, restored: b.version });
        }
        if (p.draft?.kind !== READING) throw stale();
        const { version, ...target } = p.draft;
        await checkReading(pool, p, target);
        const change = { ...b, version, digest: target.textDigest };
        if (op === 'readingApprove') {
          const [draft] =
            await tx`SELECT actor_id FROM smartqr_versions WHERE placement_id=${p.id} AND version=${version}`;
          if (actor.actorId === draft.actor_id)
            throw fail(409, 'SECOND_REVIEW', 'A second editor must review the text and audio.');
          return finish({ approved: true }, change, false);
        }
        const [approved] =
          await tx`SELECT 1 FROM smartqr_audit WHERE pool_id=${pool.id} AND action='readingApprove'
          AND change->>'id'=${p.id} AND change->>'version'=${String(version)}
          AND change->>'revision'=${String(p.revision)} AND change->>'digest'=${target.textDigest}`;
        if (!approved) throw fail(409, 'REVIEW_REQUIRED', 'Approve this revision first.');
        await tx`UPDATE smartqr_placements SET published_version=${version},draft=NULL,status='ACTIVE',revision=revision+1 WHERE id=${p.id}`;
        return finish({ version }, change);
      }
      if (!editingLesson && p.destination === READING) throw deny();
      if (op === 'propose' || op === 'restore') {
        let candidate = op === 'propose' && b.url ? await ingestLink(tx, env, p, b, actor.actorId) : b;
        if (op === 'restore') {
          const [v] =
            await tx`SELECT target FROM smartqr_versions WHERE placement_id=${p.id} AND version=${b.version} AND source_id IS NOT NULL`;
          if (!v) throw deny();
          candidate = v.target;
        }
        const { source_id, language, start, evidence_hash } = candidate;
        const a = await asset(tx, source_id, p, env);
        if (op === 'restore' && a.provider !== candidate.provider) throw deny();
        if (a.duration_seconds && start >= a.duration_seconds)
          throw fail(422, 'OFFSET', 'Start must precede the end.');
        const target = {
          kind: 'VIDEO_LESSON',
          source_id,
          language,
          start,
          evidence_hash,
          provider: a.provider,
          format: a.playback_mode,
        };
        const version = p.revision + 1;
        await saveDrafts(tx, [{ id: p.id, version, target, reason: b.reason || 'proposal' }], actor.actorId);
        return finish(
          { revision: version },
          { id: p.id, source_id, version, provider: a.provider, restored: b.version, reason: b.reason },
        );
      }
      if (editingLesson) {
        if (!privileged || !p.draft?.version || (p.school_id && p.school_id !== b.school_id)) throw deny();
      } else {
        if (!p.draft?.source_id) throw stale();
        const draftAsset = await asset(tx, p.draft.source_id, p, env);
        if (draftAsset.provider !== p.draft.provider) throw deny();
        checkDelivery(draftAsset, deps);
      }
      if (op === 'review') {
        const token = 'SIMS1R-' + randomBytes(16).toString('hex').toUpperCase();
        const [row] =
          await tx`INSERT INTO smartqr_reviews(digest,placement_id,version,revision,reviewer,school_id,issued_by)
 VALUES(${printHash(token)},${p.id},${p.draft.version},${p.revision},${b.reviewer},${b.school_id},${actor.actorId}) RETURNING expires_at`;
        return finish({ token, expires_at: row.expires_at }, { id: p.id, revision: p.revision }, false);
      }
      if (op !== 'publish') throw deny();
      const [review] =
        await tx`SELECT r.reviewer FROM smartqr_reviews r JOIN smartqr_reviewers rv ON rv.user_id=r.reviewer AND rv.school_id=r.school_id AND rv.enabled WHERE r.placement_id=${p.id} AND version=${p.draft.version} AND revision=${p.revision} AND reviewed_at IS NOT NULL`;
      if (!review) throw fail(409, 'REVIEW_REQUIRED', 'Review the current draft inside SchoolIMS.');
      await tx`UPDATE smartqr_placements SET published_version=${p.draft.version},draft=NULL,status='ACTIVE',revision=revision+1 WHERE id=${p.id}`;
      return finish(
        { version: p.draft.version },
        { ...b, version: p.draft.version, reviewer: review.reviewer },
      );
    });
  }
  return { list, run, ...createSmartPlayback(sql, deps) };
}
