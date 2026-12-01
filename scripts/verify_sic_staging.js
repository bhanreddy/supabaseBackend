import assert from 'node:assert/strict';

const { SIC_STAGING_ORIGIN, SIC_STAGING_A_TOKEN, SIC_STAGING_B_TOKEN, SIC_STAGING_DENIED_TOKEN,
  SIC_STAGING_A_SCHOOL, SIC_STAGING_B_SCHOOL } = process.env;

if (![SIC_STAGING_ORIGIN, SIC_STAGING_A_TOKEN, SIC_STAGING_B_TOKEN, SIC_STAGING_DENIED_TOKEN,
  SIC_STAGING_A_SCHOOL, SIC_STAGING_B_SCHOOL].every(Boolean) || SIC_STAGING_A_SCHOOL === SIC_STAGING_B_SCHOOL) {
  throw new Error('Supply an authorized staging origin, three account tokens, and two distinct school IDs.');
}

const origin = new URL(SIC_STAGING_ORIGIN);
if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('Use an HTTPS staging origin without a path or credentials.');
}

async function request(token, path, method = 'GET', data) {
  const response = await fetch(new URL(`/api/v1/intelligence${path}`, origin), {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: response.status, payload: await response.json() };
}

const a = SIC_STAGING_A_TOKEN;
const b = SIC_STAGING_B_TOKEN;
const ask = (token, text, fields = {}) => request(token, '/query', 'POST', { text, ...fields });

let conversation;
try {
  const caps = await request(a, '/capabilities');
  assert.equal(caps.status, 200);
  assert.equal(String(caps.payload.school_id), SIC_STAGING_A_SCHOOL);
  const denied = await request(SIC_STAGING_DENIED_TOKEN, '/capabilities');
  assert.ok([401, 403].includes(denied.status), 'Restricted account reached SIC capabilities');

  const start = await request(a, '/conversations', 'POST', {});
  assert.equal(start.status, 201);
  conversation = start.payload.data.id;
  assert.equal((await request(b, `/conversations/${conversation}`)).status, 404);
  assert.equal((await ask(b, 'attendance summary yesterday', { conversation_id: conversation })).status, 404);

  const queryA = await ask(a, 'attendance summary yesterday', { school_id: SIC_STAGING_B_SCHOOL });
  const queryB = await ask(b, 'attendance summary yesterday', { school_id: SIC_STAGING_A_SCHOOL });
  for (const [response, school] of [[queryA, SIC_STAGING_A_SCHOOL], [queryB, SIC_STAGING_B_SCHOOL]]) {
    assert.equal(response.status, 200);
    assert.equal(response.payload.data.status, 'answer');
    assert.equal(String(response.payload.school_id), school);
  }

  // Each account remains below the verified-actor rate limit.
  for (const [name, phrase, targetMs] of [
    ['simple', 'attendance summary yesterday', 3_000],
    ['cross-module', 'list absent students yesterday with overdue school fees', 5_000],
  ]) {
    const elapsed = [];
    for (let round = 0; round < 10; round++) {
      await Promise.all([a, b].map(async token => {
        const started = performance.now();
        const answer = await ask(token, phrase);
        assert.equal(answer.status, 200, `${name} HTTP status`);
        assert.equal(answer.payload.data.status, 'answer', `${name} answer status`);
        elapsed.push(performance.now() - started);
      }));
    }
    elapsed.sort((left, right) => left - right);
    const p95 = elapsed[Math.ceil(elapsed.length * 0.95) - 1];
    console.log(`${name}: p95 ${p95.toFixed(1)} ms (${elapsed.length} requests, concurrency 2)`);
    assert.ok(p95 < targetMs, `${name} latency exceeded target`);
  }

  console.log('Staging tenant, role, conversation, and latency smoke checks passed.');
} finally {
  if (conversation) {
    const closed = await request(a, `/conversations/${conversation}`, 'DELETE');
    if (closed.status !== 200) console.warn('Could not close the staging test conversation.');
  }
}
