import { imageError } from './imagePolicy.js';

const INTERNAL = new Set(['image_storage_objects', 'image_migration_changes', 'schema_migrations', 'avatar_object_cleanup']);
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
// Identifiers originate in PostgreSQL's catalog, never request/manifest input.
export const quoteIdentifier = value => {
  if (!IDENTIFIER.test(value)) throw new Error('Unsupported database identifier');
  return `"${value}"`;
};

export async function referenceCatalog(db) {
  const columns = await db`SELECT c.table_name,c.column_name,c.data_type,c.udt_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
    WHERE c.table_schema='public' AND t.table_type='BASE TABLE' ORDER BY c.table_name,c.ordinal_position`;
  const primary = await db`SELECT tc.table_name,kcu.column_name FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON kcu.constraint_schema=tc.constraint_schema AND kcu.constraint_name=tc.constraint_name
      AND kcu.table_name=tc.table_name WHERE tc.table_schema='public' AND tc.constraint_type='PRIMARY KEY'
    ORDER BY tc.table_name,kcu.ordinal_position`;
  const tables = new Map();
  for (const col of columns) {
    if (INTERNAL.has(col.table_name)) continue;
    if (!tables.has(col.table_name)) tables.set(col.table_name, { name: col.table_name, columns: [], keys: [], school: false, updatedAt: false,
      immutable: /(^|_)audit(?:_|$)/.test(col.table_name) });
    const table = tables.get(col.table_name);
    if (col.column_name === 'school_id') table.school = true;
    if (col.column_name === 'updated_at' && ['timestamp with time zone','timestamp without time zone'].includes(col.data_type)) table.updatedAt = true;
    if (['text', 'character varying', 'json', 'jsonb'].includes(col.data_type) || col.udt_name === '_text') table.columns.push(col);
  }
  for (const key of primary) tables.get(key.table_name)?.keys.push(key.column_name);
  return [...tables.values()].filter(table => table.columns.length);
}

/** Keyset traversal across operator-selected public tables. No production writes. */
export async function* referenceRows(db, table, schoolId, searchTerms = []) {
  const quote = quoteIdentifier;
  const keys = table.keys.map(quote).join(',');
  let cursor; let offset = 0;
  while (true) {
    const params = []; const where = [];
    if (searchTerms.length) {
      const searchable = table.columns.filter(col => !col.column_name.endsWith('storage_path'));
      if (!searchable.length) return;
      const terms = searchTerms.map(term => { params.push(`%${term.replaceAll('\\','\\\\').replaceAll('%','\\%').replaceAll('_','\\_')}%`); return `$${params.length}`; });
      where.push('('+searchable.flatMap(col => terms.map(term => `${quote(col.column_name)}::text LIKE ${term}`)).join(' OR ')+')');
    }
    if (schoolId != null && table.school) { params.push(Number(schoolId)); where.push(`"school_id"=$${params.length}`); }
    if (cursor) {
      const placeholders = cursor.map(value => { params.push(value); return `$${params.length}`; });
      where.push(`(${keys}) > (${placeholders.join(',')})`);
    }
    let selected = [...new Set([...table.keys, ...(table.school ? ['school_id'] : []), ...table.columns.map(c => c.column_name)])].map(name => `image_row.${quote(name)}`).join(',');
    if (table.name === 'user_access_contexts' && table.columns.some(col => col.column_name === 'photo_url')) {
      // Resolve owner photos in the same query, rather than one network request
      // per context during inventory/preflight. Apply still locks/rechecks owners.
      selected += `,(SELECT jsonb_build_object('id',p.id,'photo_url',p.photo_url) FROM persons p
        WHERE p.school_id=image_row.school_id AND (
          (image_row.student_id IS NOT NULL AND EXISTS(SELECT 1 FROM students s WHERE s.id=image_row.student_id AND s.school_id=image_row.school_id AND s.person_id=p.id))
          OR (image_row.student_id IS NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=image_row.user_id AND u.school_id=image_row.school_id AND u.person_id=p.id))) LIMIT 1) AS __image_owner`;
    }
    const order = table.keys.length ? `ORDER BY ${keys} LIMIT 100` : `LIMIT 100 OFFSET ${offset}`;
    const rows = await db.unsafe(`SELECT ${selected} FROM public.${quote(table.name)} AS image_row${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ${order}`, params);
    if (!rows.length) return;
    for (const row of rows) yield row;
    if (table.keys.length) cursor = table.keys.map(key => rows.at(-1)[key]);
    else offset += rows.length;
  }
}

const identity = (bucket, path) => `${bucket}\0${path}`;
export function createReferenceRewriter(objects, supabaseUrl, { nonImages = new Set(), scopeSchool, scopeBucket } = {}) {
  const sourceOrigin = new URL(supabaseUrl).origin;
  objects = objects.filter(row => (!scopeBucket || row.logical_bucket === scopeBucket)
    && (scopeSchool == null || Number(row.school_id) === Number(scopeSchool)));
  // Active pointers win over copy-only versions, regardless of database order.
  const ordered = [...objects].sort((a,b) => Number(a.status === 'active')-Number(b.status === 'active')
    || String(a.updated_at || '').localeCompare(String(b.updated_at || '')));
  const byIdentity = new Map(ordered.map(row => [identity(row.logical_bucket, row.logical_path), row]));
  const byRelative = new Map(ordered.map(row => [`${row.logical_bucket}/${row.logical_path}`, row]));
  const byUrl = new Map(objects.filter(row => row.public_url).map(row => [row.public_url, row]));
  const unresolved = new Set();
  const unresolvedLocations = new Map();
  const noteUnresolved = (reference, context = {}) => {
    unresolved.add(reference);
    const location = { reference, table: context.table, column: context.column, rowKey: context.rowKey };
    unresolvedLocations.set(JSON.stringify(location), location);
  };
  const find = (ref, schoolId, { table, column, rowKey } = {}) => {
    let bucket, path;
    if (byUrl.has(ref)) {
      const found = byUrl.get(ref);
      if (schoolId != null && Number(found.school_id) !== Number(schoolId)) throw imageError(409, 'IMAGE_REFERENCE_TENANT_MISMATCH', 'Reference points to a different school');
      return found;
    }
    try {
      const url = new URL(ref);
      if (url.origin !== sourceOrigin || url.username || url.password) return null;
      const match = url.pathname.match(/^\/storage\/v1\/(?:object\/(?:public|sign|authenticated)|render\/image\/(?:public|sign|authenticated))\/([^/]+)\/(.+)$/);
      if (!match) return null;
      bucket = decodeURIComponent(match[1]); path = decodeURIComponent(match[2]);
      // Transform URLs need their original rendering behavior, not a silent
      // switch to full-size bytes. They remain an explicit cutover blocker.
      if (url.pathname.includes('/render/image/')) {
        const owner = bucket === 'avatars' && path.startsWith('school-assets/') ? path.split('/')[1] : path.split('/')[0];
        if ((!scopeBucket || bucket === scopeBucket) && (scopeSchool == null || owner === String(scopeSchool))) noteUnresolved(`${bucket}/${path}:image-transform`, {table,column,rowKey});
        return null;
      }
    } catch {
      const found = byRelative.get(ref.replace(/^\//, ''));
      if (found) {
        if (schoolId != null && Number(found.school_id) !== Number(schoolId)) throw imageError(409, 'IMAGE_REFERENCE_TENANT_MISMATCH', 'Reference points to a different school');
        return found;
      }
      // Bare private keys stay intact; signing resolves the provider by registry.
      if ((table === 'admission_documents' && ['storage_path','file_url'].includes(column))
        || (table === 'anecdote_evidence' && column === 'storage_path')) return null;
      return null;
    }
    if (scopeBucket && bucket !== scopeBucket) return null;
    const owner = bucket === 'avatars' && path.startsWith('school-assets/') ? path.split('/')[1] : path.split('/')[0];
    if (scopeSchool != null && owner !== String(scopeSchool)) return null;
    const object = byIdentity.get(identity(bucket, path));
    if (!object) {
      if (!nonImages.has(`${bucket}/${path}`) && !/\.(?:pdf|mp3|m4a|mp4|wav|webm|aac|ogg|txt|zip|docx?|xlsx?)$/i.test(path)) noteUnresolved(`${bucket}/${path}`, {table,column,rowKey});
      return null;
    }
    if (schoolId != null && Number(object.school_id) !== Number(schoolId)) throw imageError(409, 'IMAGE_REFERENCE_TENANT_MISMATCH', 'Reference points to a different school');
    return object;
  };
  const rewrite = (value, schoolId, context = {}) => {
    const ids = new Set();
    const visit = (item, field = context.column) => {
      if (Array.isArray(item)) return item.map(child => visit(child, field));
      if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key,val]) => [key, visit(val, key)]));
      if (typeof item !== 'string') return item;
      // storage_path is a stable logical identity, not a URL.
      if (field?.endsWith('storage_path')) return item;
      const fieldContext = { ...context, column: field };
      const object = find(item, schoolId, fieldContext);
      if (object) {
        if (object.visibility === 'public' && object.public_url) { ids.add(object.id); return object.public_url; }
        // Private URLs must be regenerated after authorization, never persisted.
        if (field === 'file_url') { ids.add(object.id); return object.logical_path; }
        noteUnresolved(`${object.logical_bucket}/${object.logical_path}:private-url-consumer`, fieldContext);
        return item;
      }
      // JSON stored in TEXT and rich HTML are handled as exact trusted URLs.
      if (/^[\[{]/.test(item.trim())) {
        try {
          let unsafe = false;
          const parsed = JSON.parse(item, (key, value) => { if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) unsafe = true; return value; });
          if (!unsafe) {
            const changed = visit(parsed, field);
            return JSON.stringify(changed) === JSON.stringify(parsed) ? item : JSON.stringify(changed);
          }
        } catch { /* plain text */ }
      }
      return item.replace(/https?:\/\/[^\s"'<>\\)\]]+/g, url => {
        const asset = find(url, schoolId, fieldContext);
        if (asset?.visibility === 'public' && asset.public_url) { ids.add(asset.id); return asset.public_url; }
        return url;
      });
    };
    const next = visit(value);
    return { value: next, objectIds: [...ids], changed: JSON.stringify(next) !== JSON.stringify(value) };
  };
  return { rewrite, unresolved, unresolvedLocations, searchTerms: [...new Set([new URL(supabaseUrl).hostname, ...objects.map(row => `${row.logical_bucket}/`)])] };
}

export async function changeReference(tx, { table, column, row, next, objectIds, runId }) {
  const q = quoteIdentifier;
  if (!table.columns.some(c => c.column_name === column) || !table.keys.length) throw new Error('Reference column is outside the live catalog');
  const params = [tx.json(next), tx.json(row[column])];
  const key = Object.fromEntries(table.keys.map(name => [name, row[name]]));
  const where = [`to_jsonb(${q(column)}) IS NOT DISTINCT FROM $2::jsonb`];
  for (const name of table.keys) { params.push(row[name]); where.push(`${q(name)}=$${params.length}`); }
  if (table.school) { params.push(row.school_id); where.push(`school_id=$${params.length}`); }
  // jsonb_populate_record preserves the actual column type (TEXT, JSON, JSONB,
  // or TEXT[]) and avoids stringifying JSON into an existing structured field.
  const [updated] = await tx.unsafe(`UPDATE public.${q(table.name)} SET ${q(column)}=(jsonb_populate_record(NULL::public.${q(table.name)},jsonb_build_object($${params.length + 1}::text,$1::jsonb))).${q(column)}${table.updatedAt ? ', updated_at=now()' : ''}
    WHERE ${where.join(' AND ')} RETURNING 1`, [...params, column]);
  if (!updated) throw imageError(409, 'IMAGE_REFERENCE_CHANGED', 'Reference changed during migration');
  await tx`INSERT INTO image_migration_changes(run_id,object_ids,school_id,table_name,column_name,row_key,before_value,after_value)
    VALUES (${runId},${objectIds},${row.school_id || null},${table.name},${column},${tx.json(key)},${tx.json(row[column])},${tx.json(next)})`;
}

export async function rollbackReferences(db, runId, catalog, schoolId) {
  const tables = new Map(catalog.map(table => [table.name, table]));
  let cursor = '9223372036854775807'; let restored = 0; let conflicted = 0;
  while (true) {
    const rows = schoolId == null
      ? await db`SELECT * FROM image_migration_changes WHERE run_id=${runId} AND id<${cursor} AND restored_at IS NULL ORDER BY id DESC LIMIT 100`
      : await db`SELECT * FROM image_migration_changes WHERE run_id=${runId} AND school_id=${Number(schoolId)} AND id<${cursor} AND restored_at IS NULL ORDER BY id DESC LIMIT 100`;
    if (!rows.length) break;
    for (const row of rows) {
      const table = tables.get(row.table_name);
      if (!table || !table.columns.some(c => c.column_name === row.column_name)) throw new Error('Rollback schema differs from live catalog');
      const q = quoteIdentifier;
      const success = await db.begin(async tx => {
        const params = [tx.json(row.before_value), tx.json(row.after_value)];
        const where = [`to_jsonb(${q(row.column_name)}) IS NOT DISTINCT FROM $2::jsonb`];
        for (const name of table.keys) { params.push(row.row_key[name]); where.push(`${q(name)}=$${params.length}`); }
        if (table.school) { params.push(row.school_id); where.push(`school_id=$${params.length}`); }
        const [changed] = await tx.unsafe(`UPDATE public.${q(table.name)} SET ${q(row.column_name)}=(jsonb_populate_record(NULL::public.${q(table.name)},jsonb_build_object($${params.length + 1}::text,$1::jsonb))).${q(row.column_name)}${table.updatedAt ? ', updated_at=now()' : ''}
          WHERE ${where.join(' AND ')} RETURNING 1`, [...params, row.column_name]);
        if (changed) await tx`UPDATE image_migration_changes SET restored_at=now() WHERE id=${row.id} AND run_id=${runId}`;
        return Boolean(changed);
      });
      success ? restored++ : conflicted++;
    }
    cursor = rows.at(-1).id;
  }
  return { restored, conflicted };
}

export async function migrateImageReferences({ db: sql, catalog, rewriter, schoolId, apply, runId, counts, append = () => {}, report = error => { throw error; } }) {
  // Persons first so linked portal contexts can be changed in the same transaction.
  catalog.sort((a,b) => Number(b.name === 'persons')-Number(a.name === 'persons'));
  const contexts = catalog.find(t => t.name === 'user_access_contexts');
  for (const table of catalog) {
    for await (const row of referenceRows(sql, table, schoolId, rewriter.searchTerms)) {
      for (const col of table.columns) {
        // Audit payloads describe the original event and are append-only. Their
        // source objects are copied by inventory, but evidence is never rewritten.
        if (table.immutable) {
          const value = JSON.stringify(row[col.column_name] ?? null);
          if (rewriter.searchTerms.some(term => value.includes(term))) {
            counts.auditReferences = (counts.auditReferences || 0) + 1;
            append({status:'retained-audit-reference',table:table.name,column:col.column_name,
              rowKey:Object.fromEntries(table.keys.map(key => [key,row[key]]))});
          }
          continue;
        }
        // Reconcile legacy context photos against the current person, including
        // a profile replaced between copy and reference cutover.
        if (table.name === 'user_access_contexts' && col.column_name === 'photo_url') {
          const original = rewriter.rewrite(row.photo_url, row.school_id, {table:table.name,column:'photo_url',rowKey:{id:row.id}});
          if (!original.objectIds.length) continue;
          const ownerPhoto = async (tx, lock = false) => {
            if (!lock && row.__image_owner !== undefined) {
              if (!row.__image_owner) throw imageError(409,'IMAGE_CONTEXT_OWNER_MISSING','Image context has no current owner');
              return rewriter.rewrite(row.__image_owner.photo_url,row.school_id,{table:'persons',column:'photo_url'}).value;
            }
            let [person] = await tx`SELECT p.id,p.photo_url FROM persons p JOIN user_access_contexts c ON c.school_id=p.school_id
              WHERE c.id=${row.id} AND c.school_id=${row.school_id} AND (
                (c.student_id IS NOT NULL AND EXISTS(SELECT 1 FROM students s WHERE s.id=c.student_id AND s.school_id=${row.school_id} AND s.person_id=p.id))
                OR (c.student_id IS NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=c.user_id AND u.school_id=${row.school_id} AND u.person_id=p.id)))
              `;
            if (!person) throw imageError(409,'IMAGE_CONTEXT_OWNER_MISSING','Image context has no current owner');
            if (lock) [person] = await tx`SELECT photo_url FROM persons WHERE id=${person.id} AND school_id=${row.school_id} FOR SHARE`;
            if (!person) throw imageError(409,'IMAGE_CONTEXT_OWNER_MISSING','Image context owner changed');
            return rewriter.rewrite(person.photo_url,row.school_id,{table:'persons',column:'photo_url'}).value;
          };
          const next = await ownerPhoto(sql);
          if (next === row.photo_url) continue;
          counts.references++;
          append({status:apply?'reference-intent':'reference-inventory',table:table.name,column:'photo_url',rowKey:{id:row.id},objectIds:original.objectIds});
          if (apply) {
            try {
              await sql.begin(async tx => {
                const current = await ownerPhoto(tx, true);
                if (current !== row.photo_url) await changeReference(tx,{table,column:'photo_url',row,next:current,objectIds:original.objectIds,runId});
              });
            } catch (error) { report(error,{table:table.name,column:'photo_url'}); }
          }
          continue;
        }
        const result = rewriter.rewrite(row[col.column_name], row.school_id ?? (table.name === 'schools' ? row.id : null),
          {table:table.name,column:col.column_name,rowKey:Object.fromEntries(table.keys.map(key => [key,row[key]]))});
        if (!result.changed) continue;
        if (!table.keys.length) throw new Error(`Image reference table ${table.name} needs a primary key before cutover`);
        counts.references++;
        append({ status:apply?'reference-intent':'reference-inventory',table:table.name,column:col.column_name,
          rowKey:Object.fromEntries(table.keys.map(k=>[k,row[k]])),objectIds:result.objectIds });
        if (!apply) continue;
        try {
          await sql.begin(async tx => {
            await changeReference(tx, { table,column:col.column_name,row,next:result.value,objectIds:result.objectIds,runId });
            if (table.name === 'persons' && col.column_name === 'photo_url' && contexts) {
              const linked = await tx`SELECT c.* FROM user_access_contexts c WHERE c.school_id=${row.school_id} AND (
                (c.student_id IS NOT NULL AND EXISTS(SELECT 1 FROM students s WHERE s.id=c.student_id AND s.school_id=${row.school_id} AND s.person_id=${row.id}))
                OR (c.student_id IS NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=c.user_id AND u.school_id=${row.school_id} AND u.person_id=${row.id})))`;
              for (const context of linked) {
                if (context.photo_url !== result.value) await changeReference(tx, {table:contexts,column:'photo_url',row:context,next:result.value,objectIds:result.objectIds,runId});
              }
            }
          });
        } catch (error) { report(error,{table:table.name,column:col.column_name}); }
      }
    }
  }
}

