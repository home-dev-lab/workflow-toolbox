// Integration: runs the real compliance-report.mjs as a node child, because what it proves is the entry's own wiring (arguments, environment and working directory from the process, console output, exit 2 and an uncaught refusal) that the in-process tests replace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const cli = fileURLToPath(new URL('../scripts/compliance-report.mjs', import.meta.url));
// A sealed environment: only what the case names, never the caller's HOME or config directory.
// Windows refills a missing USERPROFILE from the caller when it starts a child, so there it is sealed as an empty value.
const hostSeal = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: '' } : {};
const sealed = (extra) => ({ ...hostSeal, ...extra });

test('the real entry reports from its environment\'s config directory, refuses an unknown option with 2, and an unresolvable config with 1', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-report-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'store.json');
  await writeFile(store, JSON.stringify({ served: { 'r.md': { count: 3 } }, 'compliance-verdicts-jsonl': JSON.stringify({ rule: 'r.md', verdict: 'followed' }) }));
  const run = (args, env) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: sealed(env), cwd: root });

  const json = run(['--store', store, '--json'], { CLAUDE_CONFIG_DIR: join(root, 'config') });
  assert.equal(json.status, 0, json.stderr);
  const row = JSON.parse(json.stdout)['r.md'];
  assert.deepEqual([row.served, row.injections, row.followRate, row.check], [3, 1, 1, 'declared']);
  assert.match(run(['--store', store], { CLAUDE_CONFIG_DIR: join(root, 'config') }).stdout, /^r\.md\t3\tdeclared\t1\t1\t0\t0\t0\t0\t100\.0%\t/m);

  const unknown = run(['--bogus'], {});
  assert.deepEqual([unknown.status, unknown.stdout, unknown.stderr], [2, '', 'unknown option: --bogus\n']);

  const refused = run(['--store', store], {});
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Error: HOME or USERPROFILE required to locate config directory/);
});
