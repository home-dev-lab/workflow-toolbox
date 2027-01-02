import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRulesCli } from '../test-support/rules-run.mjs';

// The measurement runs in-process through the rules CLI body on a private directory, the clock frozen.
async function proofTree(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rules = join(root, '.claude', 'rules');
  const transcripts = join(root, 'transcripts');
  await mkdir(rules, { recursive: true });
  await mkdir(transcripts);
  await writeFile(join(rules, 'sample.md'), 'Synthetic body.\n');
  const spec = join(root, 'sample.spec.json');
  await writeFile(spec, JSON.stringify({ 'on-demand': { triggers: [
    { kind: 'bash', regex: 'deploy' },
    { kind: 'tool', tool: '^Agent$', 'input-regex': 'sonnet' },
  ] }, compliance: { kind: 'none', reason: 'synthetic' } }));
  const row = (id, name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const real = join(root, 'source.jsonl');
  await writeFile(real, [row('mention', 'Bash', { command: 'grep deploy README.md' }), row('act', 'Bash', { command: 'deploy staging' }), row('agent', 'Agent', { model: 'sonnet' })].join('\n') + '\n');
  await symlink(real, join(transcripts, 'linked.jsonl'));
  return { root, rules, transcripts, spec };
}

const prove = (tree, overrides = {}) => runRulesCli(['prove-triggers', 'sample.md', '--project', tree.root, '--spec', tree.spec,
  '--transcripts', overrides.transcripts ?? tree.transcripts], { env: { CLAUDE_CONFIG_DIR: join(tree.root, 'absent-config') }, cwd: tree.root });

test('prove-triggers counts every trigger, ignores mentions, follows transcript symlinks', async (t) => {
  const tree = await proofTree(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const run = await prove(tree);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.byTrigger.map((entry) => entry.matches), [1, 1]);
  assert.equal(report.inspected, 3);
  assert.equal(report.matches, 2);
  assert.equal(report.skipped, 0);
  assert.equal(run.stderr, '');
  assert.equal(report.generatedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(await readFile(join(tree.rules, 'sample.md'), 'utf8'), 'Synthetic body.\n');
  const missing = await prove(tree, { transcripts: join(tree.root, 'absent') });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /transcripts directory does not exist/);
});
