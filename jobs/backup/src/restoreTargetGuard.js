/** Credentials never participate in identity comparison and never appear in errors. */
export function databaseIdentity(value) {
  let url;
  try { url=new URL(value); } catch { throw new Error('A valid PostgreSQL connection URL is required'); }
  if (!['postgres:','postgresql:'].includes(url.protocol)) throw new Error('Only PostgreSQL connection URLs are accepted');
  const host=url.hostname.toLowerCase();
  const database=decodeURIComponent(url.pathname.slice(1));
  const user=decodeURIComponent(url.username);
  // Supabase direct and pooled hosts can identify the same physical project.
  const directProject=host.match(/^db\.([^.]+)\.supabase\.co$/)?.[1];
  const pooledProject=host.endsWith('.pooler.supabase.com') ? user.match(/^postgres\.(.+)$/)?.[1] : undefined;
  return { host, database, project: directProject || pooledProject, physical: `${directProject || pooledProject || host}:${database}` };
}
export function assertRestoreTarget(sourceUrl,targetUrl,disposable) {
  const source=databaseIdentity(sourceUrl),target=databaseIdentity(targetUrl);
  if (source.physical===target.physical) throw new Error('Restore source and target identify the same database');
  if (source.project && source.project===target.project) throw new Error('Restore target must use a separate Supabase project');
  if (disposable!==true) throw new Error('RESTORE_TARGET_DISPOSABLE=true is required for a destructive restore rehearsal');
  if (/prod|production|simsapi/i.test(`${target.host}:${target.database}`)) throw new Error('Production restore targets are prohibited');
  return target;
}
