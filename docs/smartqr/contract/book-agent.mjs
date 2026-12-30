// Node 24. Use one existing workforce session per contributor.
// Persist requestId and the immutable source IDs before the first network attempt.
export function bookAgent({ origin, token, pool, book, fetcher = fetch }) {
  const api = new URL(origin);
  if (
    api.protocol !== 'https:' ||
    api.username ||
    api.password ||
    api.origin !== origin ||
    !token ||
    !book ||
    !pool
  )
    throw Error('HTTPS origin, workforce session, pool and book required');
  const base = api.origin + '/api/v1/curriculum/authoring/media/smartqr/v2/pools/' + encodeURIComponent(pool);
  async function call(path, body, requestId) {
    if (body && !requestId) throw Error('Persist a request UUID before sending');
    const response = await fetcher(base + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': requestId } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok || !result.success)
      throw Object.assign(Error(result.code || 'Request denied'), {
        status: response.status,
        counts: result.counts,
      });
    return result.data;
  }
  return {
    read: () => call('?book_id=' + encodeURIComponent(book)),
    claim: (placements, key) =>
      call('/claim', { placements: placements.map((row) => ({ ...row, book_id: book })) }, key),
    csv: (csv, key, snapshot) => call('/csv', { csv, snapshot }, key),
    edit: (row, title, page, key) =>
      call('/metadata', { id: row.id, revision: row.revision, title, page }, key),
    propose: (row, candidate, key) =>
      call('/propose', { ...candidate, id: row.id, revision: row.revision }, key),
    proposeLink: (row, url, key, { format = 'auto', language = 'en', start = 0 } = {}) =>
      call('/propose', { id: row.id, revision: row.revision, url, format, language, start }, key),
    proof: (revision, key, plain = false) => call('/export', { book_id: book, revision, plain }, key),
    reconcile: ({ release_id, manifest_hash, pdf_hash, final_pdf_hash }, key) =>
      call('/reconcile', { release_id, manifest_hash, pdf_hash, final_pdf_hash }, key),
  };
}
