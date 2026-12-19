// Integration: proves a real child's NODE_OPTIONS preload cannot activate the explicit --import policy redirect (execArgv vs NODE_OPTIONS is process-level behaviour).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanEnv } from './clean-env.mjs';
import { managedSettingsPath } from '../scripts/profile-check.mjs';
import { installFixture } from '../test-support/profile-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url));
const id = 'wt-rules-on-demand@local';
const enabled = { enabledPlugins: { [id]: true }, pluginConfigs: { [id]: { options: { enabled: true } } } };
async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'rod-policy-r3-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const managed = join(root, 'managed-settings.json');
  const spec = join(root, 'spec.json');
  await fs.mkdir(join(profile, 'rules'), { recursive: true });
  await installFixture(profile);
  await fs.writeFile(join(profile, 'rules', 'sample.md'), 'Keep this rule.\n');
  await fs.writeFile(spec, JSON.stringify({ 'on-demand': { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }] }, compliance: { kind: 'none', reason: 'fixture' } }));
  await fs.writeFile(join(profile, 'settings.json'), JSON.stringify(enabled));
  const args = [cli, 'migrate', 'sample.md', '--user', '--config-dir', profile, '--spec', spec, '--no-proof', 'fixture'];
  const env = cleanEnv({ WT_ROD_TEST_MANAGED_SETTINGS: managed, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_EXECPATH: '/v/2.1.287' });
  const intact = async () => {
    assert.equal(await fs.readFile(join(profile, 'rules', 'sample.md'), 'utf8'), 'Keep this rule.\n');
    assert.equal(await fs.readFile(join(profile, 'rules-on-demand-ledger.jsonl'), 'utf8').catch(() => null), null);
    assert.deepEqual(await fs.readdir(join(profile, 'rules-on-demand')).catch(() => []), []);
  };
  return { root, profile, managed, intact, args, env };
}

test('NODE_OPTIONS preload plus fixture variable cannot redirect ordinary migration policy', async (t) => {
  const p = await fixture(t);
  await fs.writeFile(p.managed, '{}');
  // Simulate a readable production prohibition without accessing host policy.
  const file = managedSettingsPath();
  const mock = `import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
    const read=fs.readFile;fs.readFile=(p,...a)=>p===${JSON.stringify(file)}?Promise.resolve('{"disableAllHooks":true}'):read(p,...a);
    const list=fs.readdir;fs.readdir=(p,...a)=>p===${JSON.stringify(join(dirname(file), 'managed-settings.d'))}?Promise.resolve([]):list(p,...a);
    syncBuiltinESMExports();`;
  const preload = fileURLToPath(new URL('../test-support/managed-policy-fixture.mjs', import.meta.url));
  const run = spawnSync(process.execPath, p.args, { encoding: 'utf8', env: { ...p.env,
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(mock)} --import=${pathToFileURL(preload).href}`,
  } });
  assert.notEqual(run.status, 0, 'ordinary NODE_OPTIONS preload must not bypass production policy');
  assert.match(run.stderr, /disableAllHooks/);
  assert.ok(run.stderr.includes(file), run.stderr);
  await p.intact();
});
