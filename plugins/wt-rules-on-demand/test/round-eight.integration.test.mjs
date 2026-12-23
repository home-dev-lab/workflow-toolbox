// Real revert defaults (lock owner and ledger clock) are intentionally exercised here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontmatter } from '../scripts/rule-lifecycle-lib.mjs';
import { runScript } from './script-run.mjs';
import { guardOwnedWrites } from './round-six-owned-paths.mjs';

async function rollbackFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-summary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  guardOwnedWrites(t, root);
  const config = join(root, 'config'), rulesDir = join(root, '.claude/rules-on-demand');
  await mkdir(rulesDir, { recursive: true });
  await mkdir(config);
  const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }],
    compliance: { kind: 'check', check: 'agent-model' } };
  await writeFile(join(rulesDir, 'sample.md'), frontmatter(spec) + 'Body\n');
  await writeFile(join(root, '.claude/rules-on-demand-ledger.jsonl'),
    JSON.stringify({ action: 'migrate', rule: 'sample.md', time: '2026-01-01T00:00:00.000Z' }) + '\n');
  const store = join(root, 'store.json'), verdicts = join(root, 'verdicts.jsonl');
  await writeFile(store, '{}');
  const before = { rule: 'sample.md', scope: 'project', rulesDir, phase: 'before',
    verdict: 'static baseline', checkVerdict: 'followed', at: '2025-12-01T00:00:00.000Z' };
  const after = { rule: 'sample.md', scope: 'project', rulesDir, verdict: 'not followed', at: '2026-01-02T00:00:00.000Z' };
  await writeFile(verdicts, [...Array(5).fill(before), ...Array(5).fill(after)].map((row) => JSON.stringify(row)).join('\n') + '\n');
  return { root, config, store, verdicts };
}

test('rollback summary uses the private script environment data folder', async (t) => {
  const f = await rollbackFixture(t), data = join(f.root, 'private-data');
  const result = await runScript(new URL('../scripts/rollback-check.mjs', import.meta.url),
    ['--project', f.root, '--store', f.store, '--verdicts', f.verdicts, '--json'], {
      cwd: f.root, now: () => new Date('2026-01-03T00:00:00.000Z'), env: {
        CLAUDE_CONFIG_DIR: f.config, CLAUDE_PLUGIN_DATA: data,
        CLAUDE_PLUGIN_ROOT: fileURLToPath(new URL('..', import.meta.url)),
      },
    });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout)[0].action, 'reverted');
  const files = await readdir(join(data, 'quality'));
  assert.equal(files.filter((name) => /^rollback-project-.*-latest\.json$/.test(name)).length, 1,
    'private environment must receive the rollback summary');
  assert.equal(await readFile(join(f.root, '.claude/rules/sample.md'), 'utf8'), 'Body\n');
});
