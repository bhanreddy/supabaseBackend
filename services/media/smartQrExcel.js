import XLSX from 'xlsx';
import { Worker } from 'node:worker_threads';
import { ZipArchive } from 'archiver';
import { setImmediate } from 'node:timers/promises';
import { fail } from './contracts.js';
import { printHash, validPayload } from './smartQrPrint.js';
import { title } from './smartQrInput.js';
import { smartVideoLink } from './sourceLinks.js';
import { sourceIdentity } from './providers.js';

const textSlot = (n) => String(n).padStart(3, '0');
const filePart = (s) => s.replace(/[^a-z0-9_-]/gi, '_').slice(0, 36);

function workbook(pool, slots) {
  const subject = pool.subjectLabel;
  const use =
    pool.environment === 'production'
      ? 'Production'
      : pool.environment === 'proof'
        ? 'Proof only'
        : 'Staging only';
  const data = [
    [
      'Slot',
      'QR value',
      'Topic',
      'Page',
      'Designer',
      'Video URL',
      'Chapter ID',
      'Book ID',
      'Status',
      'Use',
      'Class',
      'Subject',
      'Edition',
    ],
    ...slots.map(({ ordinal, payload, status }) => [
      textSlot(ordinal),
      payload,
      null,
      null,
      null,
      null,
      null,
      null,
      !status ? 'Reserved' : ['DISABLED', 'ARCHIVED'].includes(status) ? 'Blocked' : 'Assigned',
      use,
      pool.grade,
      subject,
      pool.edition,
    ]),
  ];
  const sheet = XLSX.utils.aoa_to_sheet(data);
  sheet['!autofilter'] = { ref: sheet['!ref'] };
  const subjectWidth = Math.min(60, Math.max(20, subject.length + 4));
  sheet['!cols'] = [12, 54, 30, 12, 18, 48, 22, 22, 16, 18, 12, subjectWidth, 15].map((wch) => ({ wch }));
  const guide = XLSX.utils.aoa_to_sheet([
    ['SchoolIMS SmartQR', pool.gradeLabel + ' / ' + subject + ' / ' + pool.edition],
    [
      'Use',
      use === 'Production'
        ? 'Production values. Get print approval before printing books.'
        : use + '. Never print these codes in a published book.',
    ],
    [
      'Coordinator',
      'Keep one shared copy. Give each reserved row to one designer and record their name in column E.',
    ],
    [
      'Designer',
      'Use one row per placement. Never reuse assigned or blocked codes for a new topic. Keep the slot with the artwork.',
    ],
    [
      'Create the QR',
      'Choose static plain text. Copy only the 39 characters in column B, with no extra spaces or line breaks.',
    ],
    [
      'Check the QR',
      'Use error correction H and four white modules on every side. Decode it and compare with column B.',
    ],
    [
      'Record the placement',
      'Fill in the topic and page in columns C and D. Leave the page blank until known. Sort entire rows together.',
    ],
    [
      'Video URL',
      'Paste a YouTube or direct HTTPS video URL in F. Leave it blank to skip the row. Only column B goes in the QR.',
    ],
    [
      'Multiple chapters',
      'Use registered chapter IDs in G and book IDs in H for mixed batches. For one chapter, select it in SuperAdmin.',
    ],
    [
      'Return to SuperAdmin',
      'Upload this .xlsx file under Map Excel rows. Check the preview and save the drafts. Each video still needs review.',
    ],
    [
      'Dynamic lessons',
      'For mixed activities leave Video URL empty. Use the exact slot under Placements in SuperAdmin and open the lesson builder.',
    ],
    [
      'Repeat downloads',
      'QR values stay the same. Keep your working copy private. New downloads leave video links and team notes blank.',
    ],
  ]);
  guide['!cols'] = [{ wch: 28 }, { wch: 124 }];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'QR values');
  XLSX.utils.book_append_sheet(book, guide, 'Instructions');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true });
}

function validateSlots(pool, slots, first, last) {
  if (
    slots.length !== last - first + 1 ||
    slots.some((s, i) => s.ordinal !== first + i || !validPayload(s.payload, pool.environment))
  )
    throw fail(409, 'INVENTORY_MISMATCH', 'Check the issued inventory before sharing any values.');
}

function workbookName(pool, first, last, revision) {
  return (
    [
      'SmartQR',
      pool.environment.toUpperCase(),
      filePart(pool.gradeLabel.replace(/ /g, '')),
      filePart(pool.subject),
      filePart(pool.edition),
      textSlot(first),
      textSlot(last),
      'r' + revision,
    ].join('-') + '.xlsx'
  );
}

// Called under the same pool lock as claims. Keep each file bounded without
// setting a ceiling on the pool, or skipping slots between downloads.
export async function exportWorkbook(tx, pool, first) {
  if (first > pool.capacity || first > pool.excel_through + 1)
    throw fail(409, 'EXCEL_RANGE', 'Download earlier rows first. Refresh the pool and retry.');
  const last = Math.min(first + 4999, pool.capacity);
  const slots = await tx`SELECT s.ordinal, s.payload, p.status
 FROM smartqr_slots s LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal
 WHERE s.pool_id=${pool.id} AND s.ordinal BETWEEN ${first} AND ${last} ORDER BY s.ordinal`;
  validateSlots(pool, slots, first, last);
  const changed = last > pool.excel_through;
  if (changed) await tx`UPDATE smartqr_pools SET excel_through=${last} WHERE id=${pool.id}`;
  const revision = pool.revision + Number(changed);
  const filename = workbookName(pool, first, last, revision);
  return {
    changed,
    first,
    last,
    result: { filename, workbook: workbook(pool, slots).toString('base64'), revision },
  };
}

// Plain-text handoff for an external book renderer. One record per permanent
// slot, with no destination, credentials, learner data or media links.
function agentInventory(pools, groups) {
  const { edition, environment } = pools[0];
  const values = pools.flatMap((pool) =>
    groups.get(pool.id).map(({ ordinal, payload, status, anchor, book_id, chapter_id }) => ({
      class_code: pool.gradeCode,
      subject_code: pool.subjectCode,
      slot: textSlot(ordinal),
      payload,
      state: !status ? 'reserved' : ['DISABLED', 'ARCHIVED'].includes(status) ? 'blocked' : 'assigned',
      placement_id: anchor ?? '',
      book_id: book_id ?? '',
      chapter_id: chapter_id ?? '',
    })),
  );
  if (new Set(values.map((r) => r.payload)).size !== values.length)
    throw fail(409, 'INVENTORY_MISMATCH', 'Duplicate QR value.');
  return {
    schema: 1,
    environment,
    edition,
    encoding: 'plain-text',
    error_correction: 'H',
    quiet_zone_modules: 4,
    values,
  };
}
function agentCsv({ edition, environment, values }) {
  const keys = Object.keys(values[0]);
  const cell = (x) =>
    '"' +
    String(x)
      .replace(/^(\s*[=+@-])/, "'$1")
      .replaceAll('"', '""') +
    '"';
  return (
    [
      'environment,edition,' + keys.join(','),
      ...values.map((r) => [environment, edition, ...keys.map((k) => r[k])].map(cell).join(',')),
    ].join('\r\n') + '\r\n'
  );
}
// The preview authorizes only the first target slots. Leave any excess and
// previously exported rows alone. All pools are locked until the ZIP succeeds.
export async function exportWorkbooks(tx, pools, target, actor) {
  const ids = pools.map((p) => p.id);
  const slots = await tx`SELECT s.pool_id,s.ordinal,s.payload,p.status,p.anchor,p.book_id,p.chapter_id
    FROM smartqr_slots s LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal
    WHERE s.pool_id=ANY(${ids}::uuid[]) AND s.ordinal <= ${target} ORDER BY s.pool_id,s.ordinal`;
  const groups = new Map(ids.map((id) => [id, []]));
  for (const slot of slots) groups.get(slot.pool_id).push(slot);
  for (const pool of pools) validateSlots(pool, groups.get(pool.id) || [], 1, target);
  const zip = new ZipArchive({ store: true });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    zip.on('data', (c) => chunks.push(c));
    zip.once('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    zip.once('error', reject);
  });
  const build = async () => {
    const inventory = agentInventory(pools, groups);
    zip.append(JSON.stringify(inventory, null, 2) + '\n', { name: 'Textbook-agent/values.json' });
    zip.append(agentCsv(inventory), { name: 'Textbook-agent/values.csv' });
    zip.append(
      [
        'NexMaxx SmartQR   /   ' + inventory.environment.toUpperCase() + '   /   ' + inventory.edition,
        inventory.environment === 'production'
          ? 'Coordinator and final print approval required.'
          : 'TEST VALUES ONLY. Do not use in printed books.',
        'Use either values.json or values.csv. Both represent the same fixed inventory.',
        'Look up the exact edition, class_code, subject_code and slot. Slots start at 001 in each class and subject.',
        'Encode ONLY the 39 ASCII characters in payload (Excel column B) as static plain text, with no spaces or newlines.',
        'Never add a URL, subject, lesson type or page number. Never generate or substitute a new value.',
        'Use QR error correction H, high contrast and at least four white modules on every side. Keep the symbol square.',
        'Independently decode each QR from the final PDF. Compare it byte for byte against this same row.',
        'Reserved rows need a recorded placement. Assigned rows belong to their existing placement only. Never reuse a blocked row.',
        'Record book ID, chapter ID, page, topic and slot for the coordinator. Configure the exact slot in SuperAdmin.',
      ].join('\n') + '\n',
      { name: 'Textbook-agent/README.txt' },
    );
    for (const [i, pool] of pools.entries()) {
      const revision = pool.revision + Number(pool.excel_through < target);
      // An ordinal prefix keeps even truncated or sanitized filenames unique.
      const folder = filePart(pool.gradeLabel.replace(/ /g, '-'));
      const label = filePart(pool.subjectLabel.replace(/&/g, 'and').replace(/\s+/g, '-'));
      const name =
        folder + '/' + textSlot(i + 1) + '-' + label + '-' + workbookName(pool, 1, target, revision);
      zip.append(workbook(pool, groups.get(pool.id)), { name });
      await setImmediate();
    }
    await zip.finalize();
  };
  const [archive] = await Promise.all([done, build()]);
  await tx`UPDATE smartqr_pools SET excel_through=${target},revision=revision+1
    WHERE id=ANY(${ids}::uuid[]) AND excel_through < ${target}`;
  await tx`INSERT INTO smartqr_audit(pool_id,actor_id,action,change)
    SELECT id,${actor},'workbooks',jsonb_build_object('first',1,'last',${target}::int,'revision',revision)
    FROM smartqr_pools WHERE id=ANY(${ids}::uuid[])`;
  return { archive, files: pools.length, poolIds: ids };
}

const excelAnchor = (poolId, slot) => 'excel-' + poolId.toLowerCase() + '-' + slot;
// The editor can sort, split or return a single chapter. Never infer the
// intended code from the row's position in the pasted spreadsheet.
export function excelItems(poolId, { rows, book_id, chapter_id }) {
  if (new Set(rows.map((r) => r.slot)).size !== rows.length)
    throw fail(422, 'DUPLICATE_SLOT', 'Use each Excel slot once.');
  return rows.map((row) => ({
    ...row,
    book_id,
    chapter_id,
    placement_id: excelAnchor(poolId, row.slot),
  }));
}

export async function checkExcelRows(tx, pool, items, existing) {
  const slots = await tx`SELECT ordinal,payload FROM smartqr_slots
 WHERE pool_id=${pool.id} AND ordinal <= ${pool.excel_through}
 AND ordinal = ANY(${items.map((x) => x.slot)}::int[])`;
  const issued = new Map(slots.map((s) => [s.ordinal, s.payload]));
  const assigned = new Map(existing.map((p) => [p.slot, p]));
  for (const x of items) {
    if (issued.get(x.slot) !== x.payload)
      throw fail(
        409,
        'EXCEL_MISMATCH',
        `Check slot ${x.slot} and its QR value against this pool’s Excel file.`,
      );
    const prior = assigned.get(x.slot);
    if (
      prior &&
      (prior.anchor !== x.placement_id ||
        prior.book_id !== x.book_id ||
        prior.chapter_id !== x.chapter_id ||
        prior.topic !== x.title ||
        (Number(prior.page) || null) !== x.page ||
        ['DISABLED', 'ARCHIVED'].includes(prior.status))
    )
      throw fail(409, 'SLOT_ASSIGNED', `Slot ${x.slot} already has a placement. Check it under Placements.`);
  }
}

export async function readExcelUpload(encoded) {
  const worker = new Worker(new URL('./smartQrWorkbookReader.js', import.meta.url), {
    workerData: encoded,
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  const invalid = () => fail(422, 'INVALID_WORKBOOK', 'Choose a smaller, valid SmartQR .xlsx file.');
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(invalid()), 8000);
      worker.once('error', () => reject(invalid()));
      worker.once('exit', () => reject(invalid()));
      worker.once('message', (data) =>
        data.error ? reject(fail(422, 'INVALID_WORKBOOK', data.error)) : resolve(data),
      );
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

// Resolve every row against the locked registry, including rows already mapped
// through the editor. Do not trust the status or placement metadata in a file.
export async function planVideoImport(tx, pool, body, upload, actor) {
  const books = await tx`SELECT book_id,chapter_id FROM smartqr_books WHERE pool_id=${pool.id}`;
  const numbers = upload.rows
    .map((r) => Number(r.slot))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= pool.excel_through);
  const inventory = await tx`SELECT s.ordinal,s.payload,p.id,p.book_id,p.chapter_id,p.topic,p.page,p.status,
 p.revision,p.destination,p.draft,p.published_version,m.source_identity FROM smartqr_slots s
 LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal
 LEFT JOIN smartqr_versions v ON v.placement_id=p.id AND v.version=p.published_version
 LEFT JOIN media_sources m ON m.id=coalesce((p.draft->>'source_id')::uuid,v.source_id)
 WHERE s.pool_id=${pool.id} AND s.ordinal=ANY(${numbers}::int[])`;
  const bySlot = new Map(inventory.map((i) => [i.ordinal, i]));
  const missing = [],
    changes = [],
    rows = [],
    errors = [];
  const seen = new Set();
  for (const raw of upload.rows) {
    const report = (message) => errors.push(`Row ${raw.row} — ${message}`);
    const slot = Number(raw.slot),
      current = bySlot.get(slot);
    if (!/^\d+$/.test(raw.slot) || !current || current.payload !== raw.payload) {
      report('Check the slot and QR value against this pool.');
      continue;
    }
    if (seen.has(slot)) {
      report('A slot occurs more than once.');
      continue;
    }
    seen.add(slot);
    if (['DISABLED', 'ARCHIVED'].includes(current.status)) {
      report('This placement is blocked.');
      continue;
    }
    if (current.draft?.kind === 'LEARNING_ACTIVITY' || current.destination === 'LEARNING_ACTIVITY') {
      report('This QR has a lesson. Edit videos inside the lesson builder.');
      continue;
    }
    const book = raw.book_id.trim() || current.book_id || body.book_id;
    const chapter = raw.chapter_id.trim() || current.chapter_id || body.chapter_id;
    const matches = books.filter(
      (b) => (!book || b.book_id === book) && (!chapter || b.chapter_id === chapter),
    );
    if (matches.length !== 1) {
      report('Choose a registered chapter or fill in Book ID and Chapter ID.');
      continue;
    }
    const { book_id, chapter_id } = matches[0];
    const topic = title.safeParse(raw.title.trim() || current.topic);
    if (!topic.success) {
      report('Enter a single-line topic of up to 150 characters.');
      continue;
    }
    if (raw.page && (!/^[1-9]\d*$/.test(raw.page) || Number(raw.page) > 2147483647)) {
      report('Enter a positive whole page number or leave it blank.');
      continue;
    }
    const page = Number(raw.page || current.page) || null;
    if (
      current.id &&
      (current.book_id !== book_id ||
        current.chapter_id !== chapter_id ||
        current.topic !== topic.data ||
        (Number(current.page) || null) !== page)
    ) {
      report('This slot already has a different placement. Check its chapter, topic and page.');
      continue;
    }
    let link;
    try {
      link = smartVideoLink(raw.url);
    } catch {
      report('Use a YouTube video or a direct HTTPS video URL.');
      continue;
    }
    const action = !current.id
      ? 'create'
      : sourceIdentity(link) === current.source_identity
        ? 'unchanged'
        : current.draft
          ? 'replace_draft'
          : current.published_version
            ? 'new_version'
            : 'add_video';
    const info = {
      row: raw.row,
      slot,
      title: topic.data,
      page,
      book_id,
      chapter_id,
      provider: link.provider,
      format: link.playbackMode || 'youtube',
      action,
    };
    rows.push(info);
    if (!current.id) {
      const placement_id = excelAnchor(pool.id, slot);
      missing.push({
        slot,
        payload: current.payload,
        book_id,
        chapter_id,
        title: topic.data,
        page,
        placement_id,
        concept_id: placement_id,
      });
    }
    if (action !== 'unchanged') changes.push({ slot, link, placement: current.id ? current : null });
  }
  if (errors.length)
    throw fail(
      422,
      'INVALID_VIDEO_ROWS',
      errors.slice(0, 10).join('\n') +
        (errors.length > 10 ? `\nAnd ${errors.length - 10} more errors.` : '') +
        '\nNo changes were saved.',
    );
  const snapshot = printHash(
    JSON.stringify([
      actor,
      pool.id,
      pool.revision,
      printHash(body.workbook),
      body.book_id,
      body.chapter_id,
      rows,
    ]),
  );
  return {
    missing,
    changes,
    preview: { snapshot, rows, skipped: upload.skipped, drafts: changes.length, created: missing.length },
  };
}
