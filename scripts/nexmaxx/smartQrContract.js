import { copyFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { operations } from '../../services/media/smartQrService.js';
import { agentActions, collectionActions } from '../../services/media/smartQrInput.js';
import { device, actions } from '../../services/media/smartQrPlayback.js';
const admin = '/curriculum/authoring/media/smartqr/v2/pools';
const mobile = '/media/smartqr';
const spec = {
  openapi: '3.1.0',
  info: { title: 'SchoolIMS SmartQR', version: '2.7.0' },
  servers: [{ url: '/api/v1' }],
  paths: {},
  components: {
    securitySchemes: {
      workforce: { type: 'http', scheme: 'bearer' },
      school: { type: 'http', scheme: 'bearer' },
    },
    schemas: {},
  },
};
const schemas = spec.components.schemas;
const string = { type: 'string' },
  uuid = { type: 'string', format: 'uuid' },
  integer = { type: 'integer' };
const hash = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const ref = (k) => ({ $ref: '#/components/schemas/' + k });
const list = (items) => ({ type: 'array', items });
const choice = object({ code: string, label: string });
schemas.PrimaryCatalog = object({ grades: list(choice), subjects: list(choice), target: integer });
schemas.PoolSummary = object({
  id: uuid,
  grade: string,
  gradeCode: string,
  gradeLabel: string,
  subject: string,
  subjectCode: string,
  subjectLabel: string,
  edition: string,
  capacity: integer,
  used: integer,
  revision: integer,
  frozen: { type: 'boolean' },
  excel_through: integer,
});
schemas.Assignment = object(
  {
    id: uuid,
    placement_id: string,
    book_id: string,
    chapter_id: string,
    concept_id: string,
    slot: { type: ['integer', 'null'] },
    revision: integer,
    page: { type: ['integer', 'null'] },
    title: string,
    media_state: { enum: ['pending', 'disabled', 'published'] },
    destination: { enum: ['LEARNING_ACTIVITY', 'VIDEO_LESSON', 'ENGLISH_FLUENCY', null] },
    scannerOrigin: {
      enum: ['VIDEO_LESSON', 'ENGLISH_FLUENCY'],
      description: 'Original scanner-only audience retained after expansion',
    },
    expansion: {
      type: 'object',
      description:
        'Private editor seed for an eligible standalone slot. Save with lessonDraft and expand=true.',
    },
    payload: { type: 'string', pattern: '^SIMS1T-[A-F0-9]{32}$', description: 'Proof deployments only' },
  },
  ['id', 'placement_id', 'book_id', 'chapter_id', 'revision', 'title', 'slot', 'page', 'media_state'],
);
const batch = object({ assignments: list(ref('Assignment')), revision: integer });
const grantFields = {
  state: { const: 'ready' },
  sessionId: uuid,
  source: uuid,
  placement: uuid,
  version: integer,
  expires_at: string,
  title: string,
  position: { type: 'number' },
  watched: { type: 'number' },
  review: { type: 'boolean' },
};
const reading = object({
  state: { const: 'reading' },
  kind: { const: 'ENGLISH_FLUENCY' },
  sessionId: uuid,
  child: uuid,
  placement: uuid,
  version: integer,
  units: list({ type: 'object' }),
});
const lesson = object({
  state: { const: 'lesson' },
  kind: { const: 'LEARNING_ACTIVITY' },
  sessionId: uuid,
  subject: string,
  subjectLabel: string,
  placement: uuid,
  version: integer,
  child: { type: ['string', 'null'] },
  expires_at: string,
  review: { type: 'boolean' },
  title: string,
  layout: { enum: ['grid', 'cards', 'steps', 'page'] },
  elements: list(
    object({ id: string, type: string, icon: string, title: string, done: { type: 'boolean' } }),
  ),
});
const result = {
  pools: object({
    catalog: ref('PrimaryCatalog'),
    pools: list(ref('PoolSummary')),
    issuanceEnabled: { type: 'boolean' },
    environment: { type: ['string', 'null'] },
  }),
  provision: object({
    catalog: ref('PrimaryCatalog'),
    edition: string,
    environment: string,
    snapshot: hash,
    pools: integer,
    created: integer,
    extensions: list(object({ label: string, previous: integer, added: integer })),
    unchanged: integer,
    added: integer,
    total: integer,
    frozen: list(string),
    excelRows: integer,
    newExcelHolds: integer,
  }),
  workbooks: object({
    files: integer,
    poolIds: list(uuid),
    archive: { type: 'string', contentEncoding: 'base64', contentMediaType: 'application/zip' },
  }),
  workbook: object({
    workbook: {
      type: 'string',
      contentEncoding: 'base64',
      contentMediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
    filename: string,
    revision: integer,
  }),
  lookup: object(
    {
      pool_id: uuid,
      slot: integer,
      grade: string,
      subject: string,
      edition: string,
      environment: string,
      placement: { type: ['string', 'null'] },
      status: { type: ['string', 'null'] },
      published_version: { type: ['integer', 'null'] },
      editor: {
        type: 'object',
        description: 'Only on editor=true. Availability and a single slot with book choices or editing data.',
      },
    },
    [
      'pool_id',
      'slot',
      'grade',
      'subject',
      'edition',
      'environment',
      'placement',
      'status',
      'published_version',
    ],
  ),
  lessonBind: object({ count: integer }),
  lessonDraft: object({ version: integer }),
  lessonSavePublish: object({ version: integer }),
  lessonCancelExpansion: object({ cancelled: { const: true } }),
  lessonRestore: object({ version: integer }),
  lessonApply: object({ count: integer }),
  lesson: {
    oneOf: [
      object({
        items: list(
          object({
            subject: string,
            subjectLabel: string,
            slot: integer,
            placement: uuid,
            title: string,
            book: string,
            chapter: string,
            page: { type: ['integer', 'null'] },
            total: integer,
            done: integer,
          }),
        ),
      }),
      lesson,
      reading,
      object({ ...grantFields }),
      object({ state: { const: 'content' }, data: { type: 'object' } }),
      object({ correct: { type: 'boolean' }, explanation: string }, ['correct']),
      object({ reviewed: { const: true } }),
    ],
  },
  assignExcel: batch,
  importExcel: {
    oneOf: [
      object({
        snapshot: hash,
        created: integer,
        drafts: integer,
        skipped: integer,
        rows: list(
          object({
            row: integer,
            slot: integer,
            title: string,
            page: { type: ['integer', 'null'] },
            book_id: string,
            chapter_id: string,
            provider: { enum: ['youtube', 'direct_url'] },
            format: { enum: ['youtube', 'mp4', 'hls', 'dash'] },
            action: { enum: ['create', 'add_video', 'replace_draft', 'new_version', 'unchanged'] },
          }),
        ),
      }),
      object({ revision: integer, created: integer, drafts: integer, unchanged: integer, skipped: integer }),
    ],
  },
  claim: batch,
  csv: { oneOf: [batch, object({ requested: integer, available: integer, snapshot: hash, csv: string })] },
  metadata: object({ revision: integer }),
  propose: object({ revision: integer }),
  export: object({
    archive: { type: 'string', contentEncoding: 'base64', contentMediaType: 'application/zip' },
    release_id: uuid,
    manifest_hash: hash,
    pdf_hash: hash,
  }),
  reconcile: object({ matches: { type: 'boolean' }, approved: { type: 'boolean' } }),
  review: object({ svg: string, expires_at: string }),
  challenge: object({ id: uuid, context: hash, expires_at: string }),
  scan: {
    oneOf: [
      object({ state: { const: 'pending' } }),
      reading,
      lesson,
      {
        ...object(grantFields),
        additionalProperties: false,
        description: 'Private DRM. Requires a separate licence.',
      },
      {
        ...object({
          ...grantFields,
          start: integer,
          link: {
            oneOf: [
              {
                ...object({
                  provider: { const: 'youtube' },
                  videoId: { type: 'string', pattern: '^[A-Za-z0-9_-]{11}$' },
                }),
                additionalProperties: false,
              },
              {
                ...object({
                  provider: { const: 'direct_url' },
                  playbackMode: { enum: ['mp4', 'hls', 'dash'] },
                  url: { type: 'string', format: 'uri', pattern: '^https://' },
                }),
                additionalProperties: false,
              },
            ],
          },
        }),
        additionalProperties: false,
        description: 'External video, visible to the authorised player. No DRM licence.',
      },
    ],
  },
  licence: object({ licence: { type: 'string', contentEncoding: 'base64' }, deadline: integer }),
};
const content = (schema) => ({ 'application/json': { schema } });
function add(path, method, op, body, output, summary) {
  const workforce = path.startsWith(admin);
  const parameters = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    in: 'path',
    name: m[1],
    required: true,
    schema: uuid,
  }));
  if (method === 'post' && workforce)
    parameters.push({ in: 'header', name: 'Idempotency-Key', required: true, schema: uuid });
  if (op === 'assignments')
    parameters.push({
      in: 'query',
      name: 'book_id',
      required: false,
      description: 'Required for a scoped contributor.',
      schema: string,
    });
  const operation = {
    operationId: op,
    summary,
    security: [{ [workforce ? 'workforce' : 'school']: [] }],
    parameters,
    responses: {
      200: {
        description: 'Private, no-store',
        content: content(object({ success: { const: true }, data: output || { type: 'object' } })),
      },
      409: {
        description: 'Revision, idempotency, approval or capacity conflict',
        content: content(
          object(
            {
              code: string,
              error: string,
              counts: object({ requested: integer, available: integer, additional: integer }),
            },
            ['code', 'error'],
          ),
        ),
      },
      default: { description: 'Denied, invalid, throttled or unavailable. Fail closed.' },
    },
  };
  if (body) {
    const schema = z.toJSONSchema(body, { io: 'input', unrepresentable: 'any' });
    if (op === 'provision')
      schema.properties.snapshot.description =
        'Omit to preview the whole primary catalog. Resubmit with this snapshot to create or extend in one transaction. Preview again after a change.';
    if (op === 'workbooks')
      schema.properties.snapshot.description =
        'Use a fresh provision preview with zero additions and no frozen pools. Permanently reserve the first target rows in every pool for Excel and return one ZIP.';
    if (op === 'lessonBind')
      schema.description =
        'Bind an inclusive range of 1 to 100 unassigned slots to a registered chapter. Any conflict rejects the whole request.';
    if (op === 'lessonDraft')
      schema.properties.expand.description =
        'Set true only on the first explicit expansion of a scanner-only placement. Access stays scanner-only after review.';
    if (op === 'assignExcel')
      schema.properties.learning.description =
        'Use true to explicitly allow both Scan Book and E-Content on new placements.';
    if (op === 'importExcel') {
      schema.properties.workbook.contentMediaType =
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      schema.properties.workbook.contentEncoding = 'base64';
      schema.properties.snapshot.description =
        'Omit to preview. Send the same file and defaults with the returned snapshot to save drafts in one transaction.';
    }
    delete schema.$schema;
    schemas[op + 'Request'] = schema;
    operation.requestBody = { required: true, content: content(ref(op + 'Request')) };
  }
  (spec.paths[path] ??= {})[method] = operation;
}
add(
  admin,
  'get',
  'pools',
  null,
  result.pools,
  'SuperAdmin primary catalog, pool usage and legacy remediation',
);
add(
  admin + '/{pool}',
  'get',
  'assignments',
  null,
  {
    oneOf: [
      batch,
      object({
        pool: { type: 'object' },
        assignments: list(ref('Assignment')),
        books: list({ type: 'object' }),
        starters: list({ type: 'object' }),
        templates: list({ type: 'object' }),
        csv: string,
      }),
    ],
  },
  'Read a granted book, including the current registry revision',
);
for (const [op, schema] of Object.entries(operations)) {
  add(
    op === 'create' ? admin : collectionActions.has(op) ? admin + '/' + op : admin + '/{pool}/' + op,
    'post',
    op,
    schema,
    result[op],
    (agentActions.has(op) ? 'Book-scoped' : 'SuperAdmin') + ' · ' + op,
  );
}
add(mobile + '/challenges', 'post', 'challenge', device, result.challenge, 'Prepare one protected action');
for (const [op, body] of Object.entries(actions)) {
  const path =
    op === 'scan' ? '/scans' : ['enrol', 'lesson'].includes(op) ? '/' + op : '/sessions/{id}/' + op;
  add(
    mobile + path,
    'post',
    'native_' + op,
    body,
    op === 'review' ? null : op === 'renew' ? result.licence : result[op],
    'App proof required · ' + op,
  );
}
add(mobile + '/sessions/{id}', 'delete', 'close', null, null, 'Revoke future use for this account');
writeFileSync(
  new URL('../../docs/smartqr/contract/openapi.json', import.meta.url),
  JSON.stringify(spec, null, 2) + '\n',
);
copyFileSync(
  new URL('../../services/media/contract/manifest.schema.json', import.meta.url),
  new URL('../../docs/smartqr/contract/manifest.schema.json', import.meta.url),
);
