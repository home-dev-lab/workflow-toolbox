// Proves: dailyRollback runs the real rollback-check process end to end and files its outcomes (one-miss gap within noise; explicit temporary project covered).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { scanTranscripts } from '../scripts/transcript-verdicts.mjs';
import { dailyRollback } from '../scripts/daily-rollback.mjs';

const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'tool-input', tool: '^Agent$', 'require-input-regex': 'yes', window: 1, 'on-close': 'not applicable' } };

// dailyRollback spawns rollback-check with this process's environment, and the child resolves its config dir from
// CLAUDE_CONFIG_DIR. Pointing it at the fixture keeps every read off the real home (a real-home scan took 120 s to 17 min).
function useConfigDir(t, config) {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
}

test('daily rollback files a one-miss gap as within noise', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-converge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  await migrateRule(root, 'sample.md', spec, {}, { configDir: config });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const row = JSON.parse((await readFile(ledger, 'utf8')).trim());
  assert.deepEqual(row.profiles, [config]);
  await writeFile(ledger, JSON.stringify({ ...row, state: undefined, time: '2026-01-01T00:00:00Z' }) + '\n');
  await writeFile(join(config, 'rules-on-demand/followed-projects.json'), JSON.stringify([{ root, addedAt: '2026-01-01T00:00:00Z', by: 'test' }]));
  const rulesDir = join(root, '.claude/rules-on-demand');
  const verdicts = join(root, 'verdicts.jsonl');
  const dated = (verdict, phase, index) => ({ rule: 'sample.md', scope: 'project', rulesDir, verdict, phase,
    at: phase === 'before' ? '2025-12-01T00:00:00Z' : '2026-06-01T00:00:00Z', line: index + 1, file: 'fixture' });
  const rows = [...Array(5).fill('followed').map((v, i) => ({ ...dated('static baseline', 'before', i), checkVerdict: v })),
    ...[...Array(4).fill('followed'), 'not followed'].map((v, i) => dated(v, 'after', i))];
  await writeFile(verdicts, rows.map((v) => JSON.stringify(v)).join('\n') + '\n');
  useConfigDir(t, config);
  const daily = await dailyRollback({ configDirs: [config], projectsDirs: [], project: root, dataDir: join(root, 'quality'), apply: true,
    afterQualityCheck: () => assert.equal(process.env.CLAUDE_CONFIG_DIR, config),
    checkQuality: async () => ({ complete: true, verdictPath: verdicts, scan: { filesFailed: 0, badLines: 0, linesRead: rows.length },
      coverage: { missingTimestamps: 0 }, scopes: [{ scope: 'project', projectRoot: root, rulesDir }] }) });
  assert.equal(daily.code, 0, daily.result.error);
  assert.deepEqual(daily.result.failed, []);
  assert.deepEqual(daily.result.reverted, []);
  assert.equal(daily.result.withinNoise.length, 1);
  assert.match(daily.result.withinNoise[0].reason, /not significant/);
  assert.ok(daily.result.withinNoise[0].pValue > 0.05);
  assert.match(await readFile(join(rulesDir, 'sample.md'), 'utf8'), /Body/);
});

test('explicit temporary project counts as covered and daily rollback proceeds', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), projects = join(config, 'projects');
  await mkdir(join(root, '.claude/rules'), { recursive: true }); await mkdir(projects, { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  await migrateRule(root, 'sample.md', spec, {}, { configDir: config });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const row = JSON.parse((await readFile(ledger, 'utf8')).trim());
  assert.deepEqual(row.profiles, [config]);
  const migrated = new Date(Date.now() - 2 * 86400000).toISOString(), at = new Date(Date.now() - 86400000).toISOString();
  await writeFile(ledger, JSON.stringify({ ...row, time: migrated }) + '\n');
  const records = [
    { type: 'attachment', cwd: root, timestamp: at, attachment: { type: 'hook_additional_context', content: '<rule name="sample.md">Body</rule>', toolUseID: 'call-context' } },
    { type: 'assistant', cwd: root, timestamp: at, message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { prompt: 'yes' } }] } },
    { type: 'system', subtype: 'compact_boundary', cwd: root, timestamp: at },
    { type: 'user', cwd: root, timestamp: at, message: { content: 'next turn' } },
  ];
  await writeFile(join(projects, 'session.jsonl'), records.map(JSON.stringify).join('\n') + '\n');
  const scope = { scope: 'project', projectRoot: root, rulesDir: join(root, '.claude/rules-on-demand'), ledgerRoots: [root] };
  const scan = await scanTranscripts({ projectsDirs: [projects], scopes: [scope], migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(scan.rows.length, 1);
  assert.equal(scan.complete, true, JSON.stringify(scan.coverage));
  const discovered = await scanTranscripts({ projectsDirs: [projects], scopes: [], discoverProjects: true, skipCwdPrefixes: [],
    migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(discovered.rows.length, 1);
  assert.deepEqual(discovered.stats.projects, []);
  assert.equal(discovered.stats.tmpProjectsSkipped, 1);
  await mkdir(join(config, 'rules-on-demand'));
  await writeFile(join(config, 'rules-on-demand/followed-projects.json'), JSON.stringify([{ root, addedAt: migrated, by: 'test' }]));
  useConfigDir(t, config);
  const daily = await dailyRollback({ configDirs: [config], projectsDirs: [projects], project: root, dataDir: join(root, 'quality'),
    afterQualityCheck: () => assert.equal(process.env.CLAUDE_CONFIG_DIR, config) });
  assert.equal(daily.code, 0, daily.result.error);
});
