// Integration: real processes are the purpose: the argv notification command run on stdin, the nightly pipeline's rollback-check child and git log date lookup,
// the enforced limits of that child, what it leaves in the journal when it dies, and the shipped command itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dailyRollback } from '../scripts/daily-rollback.mjs';
import { checkRollbackScope } from '../scripts/daily-provisional.mjs';
import { migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { cleanEnv } from './clean-env.mjs';

// The notification command is a real argv process reading the payload on its stdin.
test('daily rollback invokes argv notification command with JSON on stdin', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T10:00:00.000Z') });
  const dir = await mkdtemp(join(tmpdir(), 'rod-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'received.json');
  const options = { configDirs: [dir], projectsDirs: [], project: dir, dataDir: join(dir, 'quality'), notifyCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],require("node:fs").readFileSync(0))', output],
    checkQuality: async () => ({ complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] }),
    afterQualityCheck: async () => writeFile(join(dir, 'quality', 'rollback-journal.jsonl'), JSON.stringify({ action: 'reverted', at: '2026-10-01T10:00:01.000Z', rule: 'example.md', scope: 'user' }) + '\n') };
  const { result } = await dailyRollback(options);
  assert.deepEqual(result.notificationsFailed, []);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).rule, 'example.md');
});

// The whole nightly pipeline: quality-check spawns rollback-check and reads rule dates through git log; the children
// read the real clock, so the fixture dates stay relative to it.
async function nightlyHome(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'rod-home-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.claude'), projects = join(config, 'projects');
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await mkdir(projects);
  await writeFile(join(config, 'rules-on-demand', 'sample.md'), `---
on-demand:
  triggers:
    - kind: tool
      tool: '^Agent$'
      unconditional: true
  compliance:
    kind: tool-input
    tool: '^Agent$'
    require-input-regex: 'yes'
    window: 1
    on-close: not applicable
---
Body\n`);
  const migrated = new Date(Date.now() - 2 * 86400000).toISOString();
  const at = new Date(Date.now() - 86400000).toISOString();
  await writeFile(join(config, 'rules-on-demand-ledger.jsonl'), JSON.stringify({ action: 'migrate', rule: 'sample.md', time: migrated }) + '\n');
  const workspace = join(home, 'workspace');
  const records = [
    { type: 'attachment', cwd: workspace, timestamp: at, attachment: { type: 'hook_additional_context', content: '<rule name="sample.md">Body</rule>', toolUseID: 'call-context' } },
    { type: 'assistant', cwd: workspace, timestamp: at, message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { prompt: 'yes' } }] } },
    { type: 'system', subtype: 'compact_boundary', cwd: workspace, timestamp: at },
    { type: 'user', cwd: workspace, timestamp: at, message: { content: 'next turn' } },
  ];
  await writeFile(join(projects, 'session.jsonl'), records.map(JSON.stringify).join('\n') + '\n');
  return { home, config, projects };
}

test('daily rollback does not count the user config rules as a project at the home root', async (t) => {
  const { home, config, projects } = await nightlyHome(t);
  const { result, code } = await dailyRollback({ configDirs: [config], projectsDirs: [projects], project: home, dataDir: join(home, 'quality') });
  assert.equal(code, 0, result.error);
  assert.deepEqual(result.reverted, []);
});

test('the daily-rollback command runs as a real process: arguments, home, children, output and exit code', async (t) => {
  const { home, config, projects } = await nightlyHome(t);
  await writeFile(join(config, 'CLAUDE.md'), 'Home instructions\n');
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/daily-rollback.mjs', import.meta.url)), '--projects-dir', projects,
    '--project', home, '--data-dir', join(home, 'quality'), '--prefix-limit', '1', '--json'],
  { encoding: 'utf8', cwd: home, env: cleanEnv({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config }) });
  assert.equal(run.status, 4, run.stderr || run.stdout);
  const result = JSON.parse(run.stdout);
  assert.equal(result.error, undefined);
  assert.equal(result.ok, true);
  assert.equal(result.staticPrefix.limit, 1);
  assert.deepEqual(result.staticPrefix.checks.map((check) => [check.configDir, check.root, check.status]), [[config, home, 'over']]);
});

// Node itself enforces both limits: the first child outlives its limit fifty times over, the second writes past the buffer.
for (const [mode, source, options, cause] of [
  ['timeout', 'setTimeout(() => {}, 10000)', { timeout: 200 }, /ETIMEDOUT/],
  ['overflow', 'process.stdout.write("x".repeat(20000))', { maxBuffer: 1024 }, /ENOBUFS/],
]) test(`a rollback child past its ${mode} limit is stopped and named failed`, () => {
  const buckets = { provisional: [], confirmed: [], reverted: [], wouldRevert: [], attention: [], refused: [], withinNoise: [], failed: [] };
  assert.notEqual(checkRollbackScope(buckets, { scope: 'user', root: '/profile' }, ['-e', source], options), 0);
  assert.match(buckets.failed[0].error, cause);
});

// A rule migrated before migrations carried a state, no longer followed since, whose static place is taken again.
async function blockedRestoration(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rod-blocked-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), rules = join(config, 'rules'), rulesDir = join(config, 'rules-on-demand');
  await mkdir(rules, { recursive: true });
  await writeFile(join(rules, 'sample.md'), 'Keep this instruction available.\n');
  const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }],
    compliance: { kind: 'tool-input', tool: '^Agent$', 'require-input-regex': 'yes', window: 1, 'on-close': 'not applicable' } };
  await migrateRule(config, 'sample.md', spec, {}, { scope: 'user', configDir: config });
  const ledger = join(config, 'rules-on-demand-ledger.jsonl');
  const migration = JSON.parse((await readFile(ledger, 'utf8')).trim());
  await writeFile(ledger, JSON.stringify({ ...migration, state: undefined, time: '2020-01-01T00:00:00.000Z' }) + '\n');
  await writeFile(join(rules, 'sample.md'), 'conflict');
  const row = (phase, at, verdict) => ({ rule: 'sample.md', scope: 'user', rulesDir, at, phase, verdict, checkVerdict: verdict });
  const rows = [...Array(6).fill(row('before', '2019-12-31T00:00:00.000Z', 'followed')), ...Array(6).fill(row('after', '2020-01-02T00:00:00.000Z', 'not followed'))];
  const verdictPath = join(dir, 'verdicts.jsonl');
  await writeFile(verdictPath, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
  return { dir, config, rulesDir, verdictPath };
}

// The child journals the failure, then dies: only the journal it leaves on disk can reach the notification.
test('a restoration failure is journaled by the child before its exception ends it', async (t) => {
  const { dir, config, rulesDir, verdictPath } = await blockedRestoration(t);
  const run = await dailyRollback({ configDirs: [config], projectsDirs: [], project: config, dataDir: join(dir, 'quality'), serveWindowHours: 0, apply: true,
    checkQuality: async () => ({ complete: true, scan: {}, coverage: {}, verdictPath, scopes: [{ scope: 'user', rulesDir }] }) });
  assert.notEqual(run.code, 0);
  assert.ok(run.result.failed.some((row) => row.stderr.includes('sample.md')), JSON.stringify(run.result));
  const notice = await readFile(join(dir, 'quality', 'revert-notifications.jsonl'), 'utf8').catch(() => '');
  assert.match(notice, /rule restoration failed.*sample\.md/, 'the failure must reach the notification path before propagating');
});
