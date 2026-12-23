import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './clean-env.mjs';

// Integration on purpose: only a real Node start resolves a linked entry path to its physical module URL.
test('the command runs through a symlinked plugin path: usage text and exit 2', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'onboard-linked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const linked = join(root, 'plugin');
  await symlink(fileURLToPath(new URL('..', import.meta.url)), linked, process.platform === 'win32' ? 'junction' : 'dir');
  const result = spawnSync(process.execPath, [join(linked, 'scripts', 'onboard-project.mjs')],
    { encoding: 'utf8', env: cleanEnv({ HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config') }) });
  assert.match(result.stderr, /usage: onboard-project\.mjs propose/);
  assert.equal(result.status, 2);
});
