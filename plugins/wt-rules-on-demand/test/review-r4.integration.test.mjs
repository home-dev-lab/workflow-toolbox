import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qualityDataDir, readSpec } from '../scripts/rule-lifecycle-lib.mjs';
import { externalTest } from './external-test.mjs';
import { runScript } from './script-run.mjs';

// Integration: the subject is the actual set of shipped adjacent trigger specifications.
const specsTest = externalTest('../../../plugin/rules/', import.meta.url);
specsTest('all shipped adjacent trigger specs compile', async (_t, url) => {
  const dir = fileURLToPath(url);
  const names = (await readdir(dir)).filter((name) => name.endsWith('.spec.json'));
  assert.ok(names.length > 0);
  assert.equal(names.length, 19);
  for (const name of names) assert.ok(await readSpec(join(dir, name)), name);
});

// Integration: ownership must resolve the installed plugin's physical root, not a fake path.
test('own plugin data dir is honored for the installed plugin root', () => {
  const env = { CLAUDE_PLUGIN_DATA: '/fixture/owned', CLAUDE_PLUGIN_ROOT: fileURLToPath(new URL('..', import.meta.url)) };
  assert.equal(qualityDataDir('/fixture-config', env), resolve('/fixture/owned', 'quality'));
});

// Integration: real mirrored and dangling symlinks are the subject; discovery also walks ancestor rule roots.
test('startup follows mirrored files and reports dangling links', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const project = join(root, 'project');
  await mkdir(join(project, '.git'), { recursive: true });
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await mkdir(join(project, '.claude/rules/wt'), { recursive: true });
  await writeFile(join(root, 'sample.md'), "---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n      before-first-act: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'fixture'\n---\nFollow this rule.\n");
  await symlink(join(root, 'sample.md'), join(config, 'rules-on-demand/sample.md'));
  await symlink(join(root, 'sample.md'), join(project, '.claude/rules/wt/sample.md'));
  await symlink(join(root, 'missing.md'), join(config, 'rules-on-demand/missing.md'));
  const run = await runScript(new URL('../hooks/session-start.mjs', import.meta.url), [], {
    cwd: project, now: () => new Date('2026-01-02T12:00:00.000Z'),
    env: { HOME: root, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1', CLAUDE_PLUGIN_OPTION_ENABLED: 'false' },
    host: {
      stdin: async function* () { yield JSON.stringify({ source: 'startup', cwd: project }); },
      spawn: () => { assert.fail('disabled startup must not launch quality workers'); },
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /same name, different rule: .*sample.md and .*sample.md/);
  assert.match(run.stdout, /dangling symlink .*missing.md/);
  assert.deepEqual(await readdir(config), ['rules-on-demand']);
});
