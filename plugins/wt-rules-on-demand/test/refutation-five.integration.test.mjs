// Integration: times the actual bounded regex matcher, which runs in its own worker process; that real worker and its bound are the purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scripts = (name) => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
async function sandbox(t) { const root = await mkdtemp(join(tmpdir(), 'rod-refute-')); t.after(() => rm(root, { recursive: true, force: true })); return root; }
const ruleText = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: true\n  compliance:\n    kind: 'tool-input'\n    tool: '^Agent$'\n    require-input-regex: 'approved'\n    window: 1\n    on-close: not applicable\n---\nbody\n`;

test('check-rules audits prompt triggers and times the actual bounded matcher', async (t) => {
  const root = await sandbox(t), corpus = join(root, 'corpus.json');
  await writeFile(join(root, 'slow.md'), `---\non-demand:\n  triggers:\n    - kind: prompt\n      regex: '^a*a*a*a*a*a*a*a*c$'\n  compliance:\n    kind: none\n    reason: fixture\n---\nbody`);
  await writeFile(join(root, 'fast.md'), ruleText);
  await writeFile(corpus, JSON.stringify(['a'.repeat(60) + '!']));
  // Failure-only outer bound: four patterns, each allowed the separate startup and work backstops.
  const result = spawnSync(process.execPath, [scripts('rules'), 'check-rules', '--dir', root, '--corpus', corpus, '--time-bound-ms', '1000'], { encoding: 'utf8', timeout: 10_000 + 4 * (30_000 + 5_000) });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split('\n').some((line) => line.startsWith('ok\t') && line.endsWith('slow.md')));
  assert.ok(result.stdout.split('\n').some((line) => line.startsWith('ok\t') && line.endsWith('fast.md')));
});
