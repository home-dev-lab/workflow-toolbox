// Integration: runs the real `rules.mjs migrate --user` process to prove its wiring (profile refusal stops the migration, acceptance migrates); the verdicts themselves are unit cases in mods-default.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanEnv, managedPolicyArgs } from './clean-env.mjs';
import { installFixture } from '../test-support/profile-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url));
const ruleName = 'sample-rule.md';
const spec = { 'on-demand': { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }] }, compliance: { kind: 'none', reason: 'fixture' } };
const OLD = { CLAUDE_CODE_EXECPATH: '/opt/claude/versions/2.1.286' };
const NEW = { CLAUDE_CODE_EXECPATH: '/opt/claude/versions/2.1.287' };
const enabled = { enabledPlugins: { 'wt-rules-on-demand@local': true }, pluginConfigs: { 'wt-rules-on-demand@local': { options: { enabled: true } } } };

async function profile(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-mods-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  await mkdir(join(config, 'rules'), { recursive: true });
  await installFixture(config);
  await writeFile(join(config, 'rules', ruleName), 'Sample rule body.\n');
  const specPath = join(root, 'spec.json');
  await writeFile(specPath, JSON.stringify(spec));
  await writeFile(join(config, 'settings.json'), JSON.stringify(enabled));
  const migrate = (env) => spawnSync(process.execPath, [...managedPolicyArgs, cli, 'migrate', ruleName, '--user', '--config-dir', config, '--spec', specPath, '--no-proof', 'fixture'],
    { encoding: 'utf8', env: cleanEnv({ CLAUDE_CONFIG_DIR: config, HOME: root, USERPROFILE: root, ...env }) });
  const migrated = async () => (await readdir(join(config, 'rules-on-demand')).catch(() => [])).includes(ruleName);
  return { migrate, migrated };
}

test('CLI: a refused profile check exits non-zero with its reason and migrates nothing', async (t) => {
  const p = await profile(t);
  const refused = p.migrate(OLD);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^rules: profile .*Function Hooks not known to be on: Claude Code 2\.1\.286/m);
  assert.equal(await p.migrated(), false);
});

test('CLI: an accepted profile check migrates the rule', async (t) => {
  const p = await profile(t);
  const run = p.migrate(NEW);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`^migrated ${ruleName} to `, 'm'));
  assert.equal(await p.migrated(), true);
});
