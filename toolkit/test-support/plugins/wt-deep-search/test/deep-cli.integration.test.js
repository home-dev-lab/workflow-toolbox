// Integration: runs the real bin/deep.mjs as a node child, because what it proves is the entry's own wiring (the store from the process environment, stdout, stderr, the exit code, the real clock) that the in-process tests replace.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../bin/deep.mjs', import.meta.url));

// A sealed environment: the private state root and nothing of the caller's HOME or XDG directories.
function sealedEnv(root, extra = {}) {
  const windows = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  return { ...windows, XDG_STATE_HOME: root, ...extra };
}

test('the real entry starts a run under the no-worker seam, reports it, and refuses an unknown command with exit 1', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'deep-cli-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = sealedEnv(root, { DEEP_SEARCH_NO_WORKER: '1', EXA_API_KEY: 'fixture-provider-key' });
  const started = spawnSync(process.execPath, [cli, 'start', '--mode', 'deep', '--question', 'anything', '--json'], { env, encoding: 'utf8' });
  assert.equal(started.status, 0, started.stderr);
  const { handle } = JSON.parse(started.stdout);
  const record = JSON.parse(await readFile(join(root, 'deep-search', `${handle}.json`), 'utf8'));
  assert.deepEqual([record.status, record.engine, record.question], ['running', 'exa', 'anything']);

  const status = spawnSync(process.execPath, [cli, 'status', handle], { env, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^running exa \d+ms\n$/);

  const refused = spawnSync(process.execPath, [cli, 'frobnicate'], { env, encoding: 'utf8' });
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', 'Unknown deep-search command: frobnicate\n']);
});

test('the real entry lists the records of the state root its environment names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'deep-cli-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'deep-search');
  await mkdir(directory);
  await writeFile(join(directory, 'deep-one.json'), JSON.stringify({ handle: 'deep-one', status: 'done', engine: 'exa', createdAt: 10, updatedAt: 25 }));
  const listed = spawnSync(process.execPath, [cli, 'list'], { env: sealedEnv(root), encoding: 'utf8' });
  assert.deepEqual([listed.status, listed.stdout, listed.stderr], [0, 'deep-one done exa\n', '']);
});
