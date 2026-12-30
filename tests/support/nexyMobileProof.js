import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// The React Native test runs in a child process. Only these proof services are reachable.
// No listening port, auth bypass in app code, QR file, or connection to the live API.
export async function mobileProof({ service, parent, payload, history, scope, learning = false }) {
  const cwd = fileURLToPath(new URL('../../../SchoolIMS-Frontend/', import.meta.url));
  const { NODE_TEST_CONTEXT, ...environment } = process.env;
  assert.ok(NODE_TEST_CONTEXT);
  const child = fork(
    'node_modules/jest/bin/jest.js',
    ['--runInBand', '--watchman=false', '--testMatch=**/nexy.proof.tsx', '--testTimeout=20000'],
    {
      cwd,
      execArgv: [],
      timeout: 60000,
      env: {
        ...environment,
        NODE_ENV: 'test',
        PROOF_ACTIVITY: learning === 'subjects' ? 'subjects' : learning ? 'smart' : 'reader',
        EXPO_PUBLIC_SMARTQR_ENV: 'proof',
        EXPO_PUBLIC_SMARTQR_PROJECT: '123',
      },
    },
  );
  const calls = [];
  let sessionId, placement, revision;
  const respond = async (path, body) => {
    if (path === 'fixture') return { child: parent.learnerId, payload };
    const action = path.split('/').at(-1);
    assert.ok(path.startsWith('/media/smartqr/'));
    assert.doesNotMatch(JSON.stringify(body), /transcript|audio|Aarav|helmet|passage/);
    calls.push(action === 'lesson' ? body.command.op : action);
    if (action === 'challenges') return service.challenge(body, parent);
    if (action === 'enrol') return service.act('enrol', body, parent);
    if (learning && action === 'lesson') return service.act('lesson', body, parent);
    if (action === 'scans') {
      const grant = await service.act('scan', body, parent);
      sessionId = grant.sessionId;
      placement = grant.placement;
      revision = grant.version;
      return grant;
    }
    assert.equal(path, '/media/smartqr/sessions/' + sessionId + '/summary');
    return service.act('summary', body, parent, sessionId);
  };
  child.on('message', async ({ id, path, body }) => {
    try {
      const data = await respond(path, body);
      if (process.env.NEXY_MEASURE === '1' && path !== 'fixture') {
        const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
        console.info(path.split('/').at(-1), bytes(body), bytes(data));
      }
      if (child.connected) child.send({ id, data });
    } catch (err) {
      if (child.connected) child.send({ id, error: err.code || 'TEST_FAILURE' });
    }
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, 'Mobile proof failed');
  if (learning === 'subjects') {
    assert.deepEqual(
      calls.filter((op) => op !== 'challenges'),
      ['enrol', 'scans', 'select', 'complete', 'list', 'open', 'select', 'complete', 'select', 'complete'],
    );
    return;
  }
  if (learning) {
    assert.deepEqual(
      calls.filter((op) => op !== 'challenges'),
      [
        'enrol',
        'scans',
        'select',
        'complete',
        'select',
        'complete',
        'list',
        'open',
        'select',
        'complete',
        'complete',
      ],
    );
    return;
  }
  assert.deepEqual(calls, [
    'challenges',
    'enrol',
    'challenges',
    'scans',
    'challenges',
    'summary',
    'challenges',
    'summary',
  ]);
  const { items } = await history.history(scope);
  const saved = items
    .map((item) => item.result)
    .filter((r) => r.contentId === placement && r.contentVersion === String(revision));
  assert.equal(new Set(saved.map((s) => s.clientSessionId)).size, 2);
  assert.deepEqual(saved.map((s) => s.metrics.reached.value).sort(), [2, 3]);
  assert.ok(
    saved.every(
      (s) => s.modelVersion === 'none' && s.metrics.parentProgress.quality === 'tap' && !s.metrics.accuracy,
    ),
  );
  assert.doesNotMatch(JSON.stringify(saved), /Aarav|helmet|passage|transcript|audio/);
}
