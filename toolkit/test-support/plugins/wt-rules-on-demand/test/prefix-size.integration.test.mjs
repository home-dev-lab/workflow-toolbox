// Integration on purpose: the shipped prefix-size command as a real process, with its real home, clock, output and exit code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './clean-env.mjs';

test('the prefix-size command measures its own home by default, prints one line per check and exits 4 over the limit', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'rod-prefix-command-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.claude'), project = join(home, 'project');
  await mkdir(config);
  await mkdir(project);
  await writeFile(join(config, 'CLAUDE.md'), 'Home instructions\n');
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/prefix-size.mjs', import.meta.url)), '--project', project, '--limit', '1'],
    { encoding: 'utf8', cwd: home, env: cleanEnv({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config }) });
  assert.equal(run.status, 4, run.stderr);
  assert.equal(run.stderr, '');
  const lines = run.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2, run.stdout);
  for (const line of lines) assert.match(line, /^over: \d+ chars in \d+ files.*, limit 1 — /);
  for (const root of [home, project]) assert.equal(lines.filter((line) => line.includes(` — ${config} at ${root}; largest: `)).length, 1, run.stdout);
});
