// Integration: the check-rules CLI times each regex in a real worker thread against the wall clock; real timing through the real entry is the purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('check-rules measures every trigger and compliance regex against a supplied corpus', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rod-census-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'sample.md'), `---\non-demand:\n  triggers:\n    - kind: bash\n      regex: '^a*a*a*a*c$'\n  compliance:\n    kind: bash-command\n    act-regex: '^a*a*a*a*c$'\n    require-regex: '^a'\n    window: 1\n    on-close: not applicable\n---\nbody`);
  const corpus = join(dir, 'corpus.json');
  await writeFile(corpus, JSON.stringify([{ command: 'a'.repeat(35) + 'b' }, 'a'.repeat(35) + 'b']));
  // Failure-only outer bound: three patterns, each with separate 30 s startup and 5 s work backstops.
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url)), 'check-rules', '--dir', dir, '--corpus', corpus, '--time-bound-ms', '0.000001'], { encoding: 'utf8', timeout: 10_000 + 3 * (30_000 + 5_000) });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /slow\s+sample\.md\s+trigger-0-regex\s+[\d.]+/);
  assert.match(result.stdout, /slow\s+sample\.md\s+compliance-act\s+[\d.]+/);
  assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('slow sample.md ')).length, 3, 'one trigger and two compliance patterns are timed');
});

test('check-rules times capture fields with their actual iterator and reports budget errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rod-capture-timing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'sample.md'), `---\non-demand:\n  triggers:\n    - kind: bash\n      regex: ^Write$\n  compliance:\n    kind: tool-input\n    tool: ^Write$\n    input-field: content\n    match-block-regex: '(?:[a]{1024}){4}(b)'\n    require-input-regex: b\n    window: 1\n    on-close: not applicable\n---\nbody`);
  const corpus = join(dir, 'corpus.json');
  await writeFile(corpus, JSON.stringify(['a'.repeat(16384)]));
  // Failure-only outer bound for all four patterns, including their separate startup and work backstops.
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/rules.mjs', import.meta.url)), 'check-rules', '--dir', dir, '--corpus', corpus, '--time-bound-ms', '500', '--json'], { encoding: 'utf8', timeout: 10_000 + 4 * (30_000 + 5_000) });
  assert.equal(result.status, 1, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.match(rows.find((row) => row.patternId === 'compliance-matchBlock')?.reason, /regex iteration work budget exceeded; verdict unresolved/);
});
