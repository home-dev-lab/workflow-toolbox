import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScript } from './script-run.mjs';
import { runRulesCli } from '../test-support/rules-run.mjs';
import { readSpec, migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { scanTranscripts } from '../scripts/transcript-verdicts.mjs';

const NOW = Date.UTC(2026, 8, 28, 12);
beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(performance, 'now', () => 0);
});
const runRollback = (root, args) => runScript(new URL('../scripts/rollback-check.mjs', import.meta.url),
  ['--project', root, ...args, '--dry-run', '--json'],
  { cwd: root, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') }, now: () => new Date(NOW) });
const spec = `on-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Grep$'\n      detector: 'lsp-symbol-grep'\n      before-first-act: true\ncompliance:\n  kind: 'next-call'\n  tool: '^(?:LSP|Grep)$'\n  require-tool: '^LSP$'\n  window: '3'\n  on-close: 'not applicable'\n`;

test('lifecycle spec accepts detector and proof reports it as environment-dependent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-lsp-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'spec.yaml'), transcripts = join(root, 'sessions');
  await mkdir(join(root, '.claude/rules'), { recursive: true }); await mkdir(transcripts);
  await writeFile(file, spec); await writeFile(join(root, '.claude/rules/lsp.md'), 'Use LSP.\n');
  await writeFile(join(transcripts, 'session.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'buildEnvelope', path: '/repo/a.ts' } }] } }) + '\n');
  assert.equal((await readSpec(file)).triggers[0].detector, 'lsp-symbol-grep');
  const run = await runRulesCli(['prove-triggers', 'lsp.md', '--project', root, '--spec', file, '--transcripts', transcripts],
    { cwd: root, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /not provable from transcripts \(environment-dependent detector\)/);
});

test('transcript scan labels next-call unmeasured and never fabricates verdicts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-lsp-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, '.claude/rules-on-demand'), transcripts = join(root, 'sessions');
  await mkdir(dir, { recursive: true }); await mkdir(transcripts);
  await writeFile(join(dir, 'lsp.md'), `---\n${spec.replace(/^compliance:/m, '  compliance:').replace(/^ {2}(kind|tool|require-tool|window|on-close):/gm, '    $1:')}---\nUse LSP.\n`);
  // The scan's clock is injected: both calls sit one second before it, inside its seven-day window.
  const now = Date.UTC(2026, 8, 28, 12, 0, 0);
  const at = new Date(now - 1000).toISOString();
  await writeFile(join(transcripts, 'session.jsonl'), [
    { type: 'assistant', cwd: root, timestamp: at, message: { content: [{ type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'buildEnvelope', path: '/repo/a.ts' } }] } },
    { type: 'assistant', cwd: root, timestamp: at, message: { content: [{ type: 'tool_use', id: 'l', name: 'LSP', input: {} }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  const scan = await scanTranscripts({ projectsDirs: [transcripts], scopes: [{ scope: 'project', projectRoot: root, rulesDir: dir }], now, migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(scan.stats.skippedOutsideWindow, 0, 'both calls are inside the injected clock\'s window');
  assert.deepEqual(scan.rows, []);
  assert.match(scan.coverage.unmeasuredRules[0].reason, /next-call.*store verdicts/);
});

// Exercise the default Date.now path under the mocked clock, rather than supplying scan.now.
test('transcript scan without an injected clock dates its window from the mocked clock', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-lsp-default-clock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, '.claude/rules-on-demand'), transcripts = join(root, 'sessions');
  await mkdir(dir, { recursive: true }); await mkdir(transcripts);
  await writeFile(join(dir, 'lsp.md'), 'Use LSP.\n');
  await writeFile(join(transcripts, 'session.jsonl'), JSON.stringify({ type: 'assistant', cwd: root, timestamp: '2000-01-01T00:00:00.000Z', message: { content: [{ type: 'tool_use', id: 'g', name: 'Grep', input: {} }] } }) + '\n');
  const scan = await scanTranscripts({ projectsDirs: [transcripts], scopes: [{ scope: 'project', projectRoot: root, rulesDir: dir }], migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(scan.stats.skippedOutsideWindow, 1);
  t.mock.timers.setTime(Date.parse('2000-01-01T00:00:01.000Z'));
  const nearby = await scanTranscripts({ projectsDirs: [transcripts], scopes: [{ scope: 'project', projectRoot: root, rulesDir: dir }], migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(nearby.stats.skippedOutsideWindow, 0, 'the default window follows the mocked Date clock');
});

test('rollback computes next-call rate from live store verdicts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-lsp-rate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/lsp.md'), 'Use LSP.\n');
  const yaml = join(root, 'spec.yaml'); await writeFile(yaml, spec);
  await migrateRule(root, 'lsp.md', await readSpec(yaml), {}, { configDir: join(root, 'config') });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const entry = JSON.parse((await readFile(ledger, 'utf8')).trim());
  // These verdict joins characterize the legacy compliance path.
  await writeFile(ledger, `${JSON.stringify({ ...entry, state: undefined, time: '2025-01-01T00:00:00Z' })}\n`);
  const store = join(root, 'store.json'), identity = `project:${join(root, '.claude/rules-on-demand')}:lsp.md`;
  await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': ['followed', 'not followed'].map((verdict) => JSON.stringify({ rule: 'lsp.md', ruleIdentity: identity, verdict, decidedAt: '2026-09-28T00:00:00Z' })).join('\n') + '\n' }));
  const run = await runRollback(root, ['--store', store]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout)[0].applicable, 2);
  assert.equal(JSON.parse(run.stdout)[0].followed, 1);
});

test('rollback counts a duplicate window verdict once toward applicable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-joined-rate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/lsp.md'), 'Use LSP.\n');
  const yaml = join(root, 'spec.yaml'); await writeFile(yaml, spec);
  await migrateRule(root, 'lsp.md', await readSpec(yaml), {}, { configDir: join(root, 'config') });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const entry = JSON.parse((await readFile(ledger, 'utf8')).trim());
  await writeFile(ledger, `${JSON.stringify({ ...entry, state: undefined, time: '2025-01-01T00:00:00Z' })}\n`);
  const store = join(root, 'store.json'), identity = `project:${join(root, '.claude/rules-on-demand')}:lsp.md`;
  const delivery = { rule: 'lsp.md', ruleIdentity: identity, deliveryId: 't-10', deliverySeq: 10, servingSeq: 9, at: '2026-01-01T00:00:00Z' };
  const row = { ...delivery, sessionId: 's', verdictId: 't-12', actSeq: 12, verdict: 'followed', decidedAt: '2026-09-28T00:00:00Z' };
  await writeFile(store, JSON.stringify({ sessions: { s: { contexts: { 0: { complianceInjected: [delivery] } } } }, 'compliance-verdicts-jsonl': [row, { ...row, verdictId: 't-13', actSeq: 13 }].map(JSON.stringify).join('\n') }));
  const run = await runRollback(root, ['--store', store]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout)[0].applicable, 1, 'two claims on one delivery must count once');
  assert.match(run.stderr, /delivery join dropped 0 copies, 1 duplicate and 0 discarded/);
});

test('rollback merges shared-session stores before matching null-session duplicate claims', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-merged-rate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/lsp.md'), 'Use LSP.\n');
  const yaml = join(root, 'spec.yaml'); await writeFile(yaml, spec);
  await migrateRule(root, 'lsp.md', await readSpec(yaml), {}, { configDir: join(root, 'config') });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const entry = JSON.parse((await readFile(ledger, 'utf8')).trim());
  await writeFile(ledger, `${JSON.stringify({ ...entry, state: undefined, time: '2025-01-01T00:00:00Z' })}\n`);
  const identity = `project:${join(root, '.claude/rules-on-demand')}:lsp.md`;
  const delivery = { rule: 'lsp.md', ruleIdentity: identity, deliveryId: 't-10', deliverySeq: 10, servingSeq: 9, at: '2026-01-01T00:00:00Z' };
  const row = { ...delivery, sessionId: null, verdictId: 't-12', actSeq: 12, verdict: 'followed', decidedAt: '2026-09-28T00:00:00Z' };
  const storeA = join(root, 'a.json'), storeB = join(root, 'b.json'), files = [storeA, storeB];
  await writeFile(storeA, JSON.stringify({ sessions: { s: { contexts: { 0: { complianceInjected: [delivery] } } } }, 'compliance-verdicts-jsonl': JSON.stringify(row) }));
  await writeFile(storeB, JSON.stringify({ sessions: { s: { contexts: { 0: { complianceInjected: [{ ...delivery, deliveryId: 't-20', deliverySeq: 20 }] } } } }, 'compliance-verdicts-jsonl': JSON.stringify({ ...row, sessionId: 's', verdictId: 't-13', actSeq: 13, verdict: 'not followed' }) }));
  for (const order of [files, [...files].reverse()]) {
    const run = await runRollback(root, order.flatMap((file) => ['--store', file]));
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout)[0].applicable, 1, 'merged journal joins both session-compatible claims to one delivery');
    assert.equal(JSON.parse(run.stdout)[0].followed, 1);
  }
});
