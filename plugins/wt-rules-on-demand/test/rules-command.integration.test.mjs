// Integration: runs the real rules.mjs entry so its process host (argv, env, cwd, console, exit code, default managed-policy path) stays wired; unit files inject that host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanEnv, managedPolicyArgs } from './clean-env.mjs';
import { managedSettingsPath } from '../scripts/managed-policy.mjs';

const cli = fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url));
const spec = { 'on-demand': { triggers: [{ kind: 'bash', regex: '^runner run', 'command-head': true }] }, compliance: { kind: 'none', reason: 'fixture' } };

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rod-rules-entry-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude', 'rules'), { recursive: true });
  await mkdir(join(root, 'transcripts'));
  await writeFile(join(root, '.claude', 'rules', 'sample.md'), 'Body\n');
  await writeFile(join(root, 'spec.json'), JSON.stringify(spec));
  return root;
}

test('the entry prints usage on stderr and exits 2', () => {
  const run = spawnSync(process.execPath, [cli], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(run.status, 2);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /^ {7}rules\.mjs check-rules --dir/);
  assert.match(run.stderr, /rules\.mjs retire <rule\.md \| wt\/rule\.md> --reason/);
});

test('the entry writes the proof report on stdout and exits 1 without matches', async (t) => {
  const root = await project(t);
  const run = spawnSync(process.execPath, [cli, 'prove-triggers', 'sample.md', '--project', root, '--spec', join(root, 'spec.json'), '--transcripts', join(root, 'transcripts')], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).matches, 0);
  assert.equal(run.stderr, '');
});

test('the entry migrates relative to its working directory and logs the destination', async (t) => {
  const root = await project(t);
  const run = spawnSync(process.execPath, [cli, 'migrate', 'sample.md', '--spec', join(root, 'spec.json'), '--no-proof', 'fixture', '--project', '.'], { cwd: root, encoding: 'utf8', env: cleanEnv() });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `migrated sample.md to ${join(root, '.claude', 'rules-on-demand', 'sample.md')}\n`);
  assert.match(await readFile(join(root, '.claude', 'rules-on-demand', 'sample.md'), 'utf8'), /Body/);
});

test('the entry checks the platform managed policy and the process environment profile', async (t) => {
  const root = await project(t);
  const profile = join(root, 'profile');
  await mkdir(join(profile, 'rules'), { recursive: true });
  await writeFile(join(profile, 'rules', 'sample.md'), 'Body\n');
  const managed = join(root, 'managed-settings.json');
  await writeFile(managed, '{invalid');
  const run = spawnSync(process.execPath, [...managedPolicyArgs, cli, 'migrate', 'sample.md', '--user', '--spec', join(root, 'spec.json'), '--no-proof', 'fixture'],
    { encoding: 'utf8', env: cleanEnv({ CLAUDE_CONFIG_DIR: profile, WT_ROD_TEST_MANAGED_SETTINGS: managed }) });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, `rules: managed settings ${managedSettingsPath()}: invalid JSON; Cannot read --settings or launch flags --safe-mode, --bare, --setting-sources (which may exclude user settings); other managed sources (MDM, registry, server-delivered policy) are unexamined. Verify the effective settings of each intended launch.\n`);
  assert.equal(await readFile(join(profile, 'rules', 'sample.md'), 'utf8'), 'Body\n');
});
