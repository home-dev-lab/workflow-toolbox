// Integration: the daily job's real rollback-check child restores every literal mirror path end to end (the unit twin fakes that child).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanEnv, managedPolicyArgs } from './clean-env.mjs';
import { migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { dailyRollback } from '../scripts/daily-rollback.mjs';
import { installFixture } from '../test-support/profile-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url));
const id = 'wt-rules-on-demand@local';
const enabled = { enabledPlugins: { [id]: true }, pluginConfigs: { [id]: { options: { enabled: true } } } };
const body = 'Keep this rule.\n';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = join(root, 'primary');
  const managed = join(root, 'managed.json');
  await mkdir(join(primary, 'rules'), { recursive: true });
  await installFixture(primary);
  await writeFile(join(primary, 'rules', 'sample.md'), body);
  await writeFile(join(primary, 'settings.json'), JSON.stringify(enabled));
  const spec = join(root, 'spec.json');
  await writeFile(spec, JSON.stringify({ 'on-demand': { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }] }, compliance: { kind: 'none', reason: 'fixture' } }));
  const run = (...args) => spawnSync(process.execPath, [...managedPolicyArgs, cli, 'migrate', 'sample.md', '--user', '--config-dir', primary, '--spec', spec, '--no-proof', 'fixture', ...args],
    { encoding: 'utf8', env: cleanEnv({ WT_ROD_TEST_MANAGED_SETTINGS: managed, CLAUDE_CONFIG_DIR: primary, CLAUDE_CODE_EXECPATH: '/opt/claude/versions/2.1.287' }) });
  const intact = async () => {
    assert.equal(await readFile(join(primary, 'rules', 'sample.md'), 'utf8'), body);
    assert.equal(await readFile(join(primary, 'rules-on-demand-ledger.jsonl'), 'utf8').catch(() => null), null);
    assert.deepEqual(await readdir(join(primary, 'rules-on-demand')).catch(() => []), []);
  };
  return { root, primary, managed, spec, run, intact };
}

test('daily applied rollback forwards repeated literal mirror paths and restores every mirror', async (t) => {
  const p = await fixture(t);
  const mirrors = [join(p.root, 'team,blue'), join(p.root, 'other')];
  for (const mirror of mirrors) {
    await mkdir(join(mirror, 'rules'), { recursive: true });
    await symlink(join(p.primary, 'rules', 'sample.md'), join(mirror, 'rules', 'sample.md'));
  }
  await migrateRule(p.primary, 'sample.md', { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'check', check: 'agent-model' } },
    { unproven: true }, { scope: 'user', mirrorDirs: mirrors });
  const rulesDir = join(p.primary, 'rules-on-demand');
  const verdictPath = join(p.root, 'verdicts.jsonl');
  const before = new Date(Date.now() - 86400000).toISOString();
  const after = new Date(Date.now() + 1000).toISOString();
  const rows = Array.from({ length: 10 }, (_, line) => [
    { rule: 'sample.md', scope: 'user', rulesDir, phase: 'before', checkVerdict: 'followed', at: before, line },
    { rule: 'sample.md', scope: 'user', rulesDir, verdict: 'not followed', at: after, line: line + 10 },
  ]).flat();
  await writeFile(verdictPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const outcome = await dailyRollback({ configDirs: [p.primary], mirrorDirs: mirrors, apply: true,
    checkQuality: async () => ({ complete: true, coverage: {}, scan: {}, verdictPath, scopes: [{ scope: 'user', rulesDir }] }) });
  assert.equal(outcome.code, 0, JSON.stringify(outcome.result));
  assert.equal(outcome.result.reverted.length, 1, JSON.stringify(outcome.result));
  for (const mirror of mirrors) assert.equal(await readFile(join(mirror, 'rules', 'sample.md'), 'utf8').catch(() => null), body,
    'daily rollback must restore each literal mirror path');
});
