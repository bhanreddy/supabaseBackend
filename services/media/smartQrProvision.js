import { randomBytes } from 'node:crypto';
import { fail } from './contracts.js';
import { prefixes, printHash } from './smartQrPrint.js';
import { name } from './smartQrInput.js';
import { describePool, poolKey, primaryCatalog } from '../curriculum/primaryCatalog.js';
import { exportWorkbooks } from './smartQrExcel.js';

// Shared by individual reservations, manual extensions and the whole catalog.
// Retry only ordinals whose random payload collided. All chunks share one transaction.
export async function reserveRanges(tx, ranges) {
  let pending = [];
  async function flush() {
    for (let tries = 0; pending.length && tries < 4; tries++) {
      const batch = pending.map((slot) => ({
        ...slot,
        payload: prefixes[slot.environment] + randomBytes(16).toString('hex').toUpperCase(),
      }));
      const done = await tx`INSERT INTO smartqr_slots(pool_id,environment,ordinal,payload)
        SELECT pool_id,environment,ordinal,payload FROM jsonb_to_recordset(${tx.json(batch)}::jsonb)
        AS x(pool_id uuid,environment text,ordinal int,payload text)
        ON CONFLICT(payload) DO NOTHING RETURNING pool_id,ordinal`;
      const saved = new Set(done.map((r) => r.pool_id + '/' + r.ordinal));
      pending = pending.filter((r) => !saved.has(r.pool_id + '/' + r.ordinal));
    }
    if (pending.length) throw fail(409, 'ISSUANCE_BLOCKED', 'Failed to reserve unique slots. Retry.');
  }
  for (const { id, environment, first, capacity } of ranges) {
    if (capacity - first >= 5000)
      throw fail(422, 'EXTENSION_TOO_LARGE', 'Add up to 5,000 slots per pool at a time.');
    for (let ordinal = first; ordinal <= capacity; ordinal++) {
      pending.push({ pool_id: id, environment, ordinal });
      if (pending.length === 2000) await flush();
    }
  }
  await flush();
}

// An absent pool has no row to lock. Serialize both creation paths by edition
// before checking old, immutable aliases such as maths and GRADE_5.
async function lockEdition(tx, edition) {
  await tx`SELECT pg_advisory_xact_lock(hashtext('smartqr.pools'), hashtext(${edition}))`;
}

export async function checkNewPool(tx, input) {
  await lockEdition(tx, input.edition);
  const catalog = await primaryCatalog(tx);
  if (
    catalog.grades.some((g) => g.code === input.grade) &&
    !catalog.subjects.some((s) => s.code === input.subject)
  )
    throw fail(
      422,
      'UNKNOWN_SUBJECT',
      'Choose a catalog subject or add a primary curriculum offering first.',
    );
  const existing = await tx`SELECT grade,subject FROM smartqr_pools WHERE lower(edition)=${input.edition}`;
  if (existing.some((row) => poolKey(row) === poolKey(input)))
    throw fail(
      409,
      'POOL_EXISTS',
      'This class, subject and edition already exist. Extend the existing pool.',
    );
}

async function plan(tx, environment, actor, { edition, snapshot }) {
  if (snapshot) await lockEdition(tx, edition);
  const catalog = await primaryCatalog(tx);
  const { grades, subjects, target } = catalog;
  if (subjects.some((s) => !name.safeParse(s.code).success))
    throw fail(
      409,
      'INVALID_SUBJECT_CODE',
      'Correct the invalid primary curriculum subject code before reserving.',
    );
  const pools = snapshot
    ? await tx`SELECT * FROM smartqr_pools WHERE lower(edition)=${edition} ORDER BY id FOR UPDATE`
    : await tx`SELECT * FROM smartqr_pools WHERE lower(edition)=${edition} ORDER BY id`;
  const byKey = new Map();
  for (const pool of pools) {
    const key = poolKey(pool);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(pool);
  }
  const rows = [];
  for (const g of grades)
    for (const s of subjects) {
      const pair = { grade: g.code, subject: s.code };
      const matches = byKey.get(poolKey(pair)) || [];
      const label = g.label + ' / ' + s.label;
      const [pool] = matches;
      if (matches.length > 1 || (pool && pool.environment !== environment))
        throw fail(
          409,
          'POOL_CONFLICT',
          'Check duplicate aliases or environment for ' + label + ' in this edition.',
        );
      const previous = pool?.capacity ?? 0;
      const added = Math.max(0, target - previous);
      if (added && pool?.frozen)
        throw fail(409, 'ISSUANCE_BLOCKED', label + ' is frozen. Review it in Access before extending.');
      rows.push({ ...pair, pool, previous, added, label });
    }
  const ids = rows.filter((r) => r.pool).map((r) => r.pool.id);
  if (ids.length) {
    const [bad] = await tx`SELECT p.id FROM smartqr_pools p LEFT JOIN smartqr_slots s ON s.pool_id=p.id
      WHERE p.id=ANY(${ids}::uuid[]) GROUP BY p.id
      HAVING count(s.ordinal) <> p.capacity OR max(s.ordinal) <> p.capacity LIMIT 1`;
    if (bad)
      throw fail(409, 'INVENTORY_MISMATCH', 'Check issued slot counts and ordinals before continuing.');
  }
  const digest = printHash(
    JSON.stringify([
      actor,
      environment,
      edition,
      catalog,
      rows.map(({ pool }) =>
        pool ? [pool.id, pool.revision, pool.capacity, pool.frozen, pool.excel_through] : null,
      ),
    ]),
  );
  if (snapshot && snapshot !== digest)
    throw fail(409, 'STALE_REVISION', 'The catalog or inventory changed. Preview this edition again.');
  const extensions = rows
    .filter((r) => r.previous && r.added)
    .map(({ label, previous, added }) => ({ label, previous, added }));
  const summary = {
    edition,
    environment,
    catalog,
    snapshot: digest,
    pools: rows.length,
    created: rows.filter((r) => !r.pool).length,
    extensions,
    unchanged: rows.filter((r) => !r.added).length,
    added: rows.reduce((n, r) => n + r.added, 0),
    total: rows.reduce((n, r) => n + r.previous + r.added, 0),
    frozen: rows.filter((r) => r.pool?.frozen).map((r) => r.label),
    excelRows: rows.length * target,
    newExcelHolds: rows.reduce((n, r) => n + Math.max(0, target - (r.pool?.excel_through || 0)), 0),
  };
  return { rows, summary };
}

export async function provision(tx, environment, actor, body, op) {
  const { rows, summary } = await plan(tx, environment, actor, body);
  const { edition, catalog, added, frozen } = summary;
  const { target } = catalog;
  if (op === 'workbooks') {
    if (added || frozen.length)
      throw fail(
        409,
        'ISSUANCE_BLOCKED',
        'All pools must be open and fully reserved before exporting this edition.',
      );
    return exportWorkbooks(
      tx,
      rows.map((r) => describePool(r.pool, catalog)),
      target,
      actor,
    );
  }
  if (!body.snapshot || !added) return summary;
  const missing = rows.filter((r) => !r.pool).map(({ grade, subject }) => ({ grade, subject }));
  const inserted = await tx`INSERT INTO smartqr_pools(grade,subject,edition,capacity,environment,created_by)
    SELECT grade,subject,${edition},${target},${environment},${actor}
    FROM jsonb_to_recordset(${tx.json(missing)}::jsonb) AS x(grade text,subject text)
    RETURNING id,grade,subject`;
  const newIds = new Map(inserted.map((pool) => [poolKey(pool), pool.id]));
  const ranges = rows
    .filter((r) => r.added)
    .map((r) => ({
      id: r.pool?.id ?? newIds.get(poolKey(r)),
      environment,
      first: r.previous + 1,
      capacity: target,
    }));
  await reserveRanges(tx, ranges);
  const extensions = ranges.filter((r) => r.first > 1).map((r) => r.id);
  if (extensions.length)
    await tx`UPDATE smartqr_pools SET capacity=${target},revision=revision+1 WHERE id=ANY(${extensions}::uuid[])`;
  await tx`INSERT INTO smartqr_audit(pool_id,actor_id,action,change)
    SELECT id,${actor},'provision',jsonb_build_object('first',first,'last',capacity,'previous',first-1)
    FROM jsonb_to_recordset(${tx.json(ranges)}::jsonb) AS r(id uuid,first int,capacity int)`;
  return summary;
}
