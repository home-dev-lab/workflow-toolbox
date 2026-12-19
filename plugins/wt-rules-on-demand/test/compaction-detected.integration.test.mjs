// Integration: runs the shipped compact-boundary.mjs as the node child the host starts, because what it proves is the scanner's own entry (the direct-run check, argv, the JSON line on stdout, exit 2 with the usage on stderr) that compaction-detected.test.mjs answers in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('../scripts/compact-boundary.mjs', import.meta.url));
const sealed = () => (process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {});

test('the real scanner answers a scan as one JSON line and refuses bad arguments with exit 2', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-scan-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 't.jsonl');
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: '2026-10-16T00:00:00.000Z' };
  await writeFile(file, `${JSON.stringify({ type: 'user', uuid: 'u0' })}\n${JSON.stringify(boundary)}\n`);
  const run = (args) => spawnSync(process.execPath, [scanner, ...args], { encoding: 'utf8', env: sealed() });

  const scan = run(['--transcript', file, '--from', '0', '--budget-ms', '3000']);
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(scan.stderr, '');
  assert.match(scan.stdout, /^\{.*\}\n$/);
  const answer = JSON.parse(scan.stdout);
  assert.deepEqual([answer.boundaries.map((row) => row.uuid), answer.restarted, answer.partial], [['b1'], false, false]);

  const refused = run(['--from', '0']);
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^usage: compact-boundary\.mjs --transcript <file>/);
});
