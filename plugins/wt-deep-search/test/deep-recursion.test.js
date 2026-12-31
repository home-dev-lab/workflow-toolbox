import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { runDeepCli } from '../src/deep/cli.js';
import { createHandleStore } from '../src/deep/handle.js';
import { startOpencode } from '../src/deep/opencode.js';
import { continueDeepResearch } from '../src/deep/runner.js';
import { ProviderFailure } from '../src/provider-failure.js';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

// ⚠ Measured 2026-09-21 00:39 +01:00, on the first REAL run. Exa refused, the availability door
// launched `opencode run --auto --dir <the plugin's own directory>`, and the agent — doing exactly
// what an agent does — read the plugin it found there, ran `bin/deep.mjs start` itself with a
// reworded question, and each child did the same. Seven runs in two minutes before they were
// killed by hand. Nothing in the code said "do not recurse", and nothing bounded it.

async function stateRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'deep-recursion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// The CLI in-process: the state root and environment are the test's, every spawn attempt is recorded.
async function startInProcess(root, env, args, cwd = root) {
  const spawns = [];
  const output = { stdout: '', stderr: '' };
  const status = await runDeepCli(args, {
    env,
    store: createHandleStore({ env, now: () => 1_000 }),
    spawn: (...call) => { spawns.push(call); return { unref() {} }; },
    fetch: async () => { throw new Error('no network in this test'); },
    now: () => 1_000,
    cwd: () => cwd,
    execPath: '/fixture/bin/node',
    scriptPath: '/fixture/plugin/bin/deep.mjs',
    stdout: outputWriter(output, 'stdout'),
    stderr: outputWriter(output, 'stderr'),
  });
  return { status: status ?? 0, spawns, ...output };
}

test('a deep-search worker refuses to start another deep-search run', async (t) => {
  const root = await stateRoot(t);
  const env = { XDG_STATE_HOME: root, DEEP_SEARCH_WORKER: '1', EXA_API_KEY: 'fixture-provider-key' };
  const result = await startInProcess(root, env, ['start', '--mode', 'deep-lite', '--question', 'anything']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already inside a deep-search run/i);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.spawns, []);
});

test('the opencode child carries the marker that makes recursion refusable', () => {
  let seen = null;
  startOpencode(
    { prompt: 'a full brief', dir: '/work', logPath: '/work/run.log' },
    {
      env: { PATH: '/usr/bin', HOME: '/home/fixture', DEEP_SEARCH_WORKER: '0' },
      closeSync() {},
      openSync: () => 8,
      setTimeout: () => 7,
      spawn: (_command, _args, options) => { seen = options; return { pid: 1, once() {}, unref() {} }; },
    },
  );
  assert.equal(seen?.env?.DEEP_SEARCH_WORKER, '1');
  assert.deepEqual(seen.env, { PATH: '/usr/bin', HOME: '/home/fixture', DEEP_SEARCH_WORKER: '1' }, 'the marker overrides an inherited value');
});

test('an agentic run never works inside the plugin that launched it', async (t) => {
  const root = await stateRoot(t);
  // DEEP_SEARCH_NO_WORKER keeps `start` from detaching a worker. Without it this test launched a
  // REAL opencode run on every suite run — see the note at the seam in src/deep/cli.js.
  // Provider detection is part of start validation; this synthetic key is never used because the worker seam is off.
  const env = { XDG_STATE_HOME: root, DEEP_SEARCH_NO_WORKER: '1', EXA_API_KEY: 'fixture-provider-key' };
  const result = await startInProcess(root, env, ['start', '--mode', 'agentic', '--question', 'anything', '--json'], pluginRoot);
  assert.equal(result.status, 0, result.stderr);
  const { handle } = JSON.parse(result.stdout);
  const record = JSON.parse(await readFile(join(root, 'deep-search', `${handle}.json`), 'utf8'));
  assert.equal(record.dir.startsWith(join(root, 'deep-search')), true, `dir was ${record.dir}`);
  assert.equal(record.dir, join(root, 'deep-search', 'work'));
});

// The spawn boundary is the injected spawner: a removed no-worker guard is observable without launching a worker.
test('start does not spawn a worker when the no-worker seam is set', async (t) => {
  const root = await stateRoot(t);
  const env = { XDG_STATE_HOME: root, DEEP_SEARCH_NO_WORKER: '1', EXA_API_KEY: 'fixture-provider-key' };
  const result = await startInProcess(root, env, ['start', '--mode', 'agentic', '--question', 'anything', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.spawns, [], 'starting a run under the no-worker seam must attempt no child spawn');
  for (const value of ['', '0', 'true']) {
    const scheduled = await startInProcess(root, { ...env, DEEP_SEARCH_NO_WORKER: value }, ['start', '--mode', 'agentic', '--question', 'anything', '--json']);
    assert.equal(scheduled.spawns.length, 1, `DEEP_SEARCH_NO_WORKER=${JSON.stringify(value)} is not the seam: the worker is spawned`);
  }
  const withoutSeam = { ...env };
  delete withoutSeam.DEEP_SEARCH_NO_WORKER;
  assert.equal((await startInProcess(root, withoutSeam, ['start', '--mode', 'agentic', '--question', 'anything'])).spawns.length, 1, 'unset: spawned');
});

test('the Exa failure that opened the availability door is recorded', async () => {
  const updates = [];
  const store = {
    directory: '/state/deep-search',
    update: async (handle, patch) => { updates.push(patch); return { handle, ...patch }; },
  };
  await continueDeepResearch('deep-1', { mode: 'deep', question: 'q', dir: '/work' }, {
    store,
    exa: {
      run: async () => {
        throw new ProviderFailure('Exa refused: 402 insufficient credit', {
          provider: 'exa',
          classification: 'exhausted',
          status: 402,
        });
      },
    },
    opencode: { start: async () => ({ logPath: '/state/deep-search/deep-1.log', pid: 7 }) },
  });
  const switched = updates.find((patch) => patch.door === 'availability');
  assert.equal(switched.exaError, 'Exa refused: 402 insufficient credit');
  assert.equal(switched.exaClassification, 'exhausted');
});
import { outputWriter } from './captured-output.js';
