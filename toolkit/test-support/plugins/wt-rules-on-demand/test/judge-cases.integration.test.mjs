// Integration: the real command-line entry of judge-cases.mjs is the purpose here. The unit files run its exported
// main in process; only a real node process proves the bottom-of-file entry check, its "judge-cases: " prefix and exit 1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './clean-env.mjs';

const script = fileURLToPath(new URL('../scripts/judge-cases.mjs', import.meta.url));

test('the CLI entry prints a refusal with its prefix and exits 1, and prints a score and exits 0', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'judge-cli-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const judges = join(root, 'judges.jsonl'), labels = join(root, 'labels.jsonl'), duplicated = join(root, 'duplicated.jsonl');
  await writeFile(judges, JSON.stringify({ caseId: 'a', rule: 'a.md', verdict: 'followed' }) + '\n');
  await writeFile(duplicated, [JSON.stringify({ caseId: 'a', rule: 'a.md', verdict: 'followed' }), JSON.stringify({ caseId: 'a', rule: 'a.md', verdict: 'not followed' })].join('\n'));
  await writeFile(labels, [JSON.stringify({ caseId: 'a', label: 'followed', labeller: 'one' }), JSON.stringify({ caseId: 'a', label: 'followed', labeller: 'two' })].join('\n'));
  const run = (file) => spawnSync(process.execPath, [script, 'score', '--judges', file, '--labels', labels], { encoding: 'utf8', env: cleanEnv() });
  const refused = run(duplicated);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^judge-cases: duplicate judge case/);
  const scored = run(judges);
  assert.equal(scored.status, 0, scored.stderr);
  assert.match(scored.stdout, /labeller agreement/);
});
