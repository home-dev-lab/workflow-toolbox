import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateRule, rollbackDecision } from '../scripts/rule-lifecycle-lib.mjs';
import { safeRegex } from '../hooks/evidence.js';
import { scanTranscripts } from '../scripts/transcript-verdicts.mjs';
import { dailyRollback } from '../scripts/daily-rollback.mjs';

const rollback = fileURLToPath(new URL('../scripts/rollback-check.mjs', import.meta.url));

// The rollback-check command in a worker thread of this process: its argv and environment are exactly the case's (no
// inherited HOME or config directory), its stdout, stderr and exit code are captured. No child process starts.
function streamText(stream) {
  return new Promise((resolve) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { text += chunk; });
    stream.on('end', () => resolve(text));
  });
}
async function rollbackInThread(args, env) {
  const worker = new Worker(rollback, { argv: args, env, stdout: true, stderr: true });
  const errors = [];
  worker.on('error', (error) => errors.push(error));
  const [status, stdout, stderr] = await Promise.all([new Promise((resolve) => worker.on('exit', resolve)), streamText(worker.stdout), streamText(worker.stderr)]);
  return { status, stdout, stderr: stderr + errors.map((error) => `${error.stack}\n`).join('') };
}
const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'tool-input', tool: '^Agent$', 'require-input-regex': 'yes', window: 1, 'on-close': 'not applicable' } };
const scenarios = [
  { label: 'miss without static baseline', after: [], before: [], action: 'attention' },
  { label: 'miss with improved follow rate', after: Array(5).fill('followed'), before: ['followed', 'followed', 'not followed', 'not followed', 'not followed'], action: 'attention' },
  { label: 'miss with independently worse follow rate', after: ['followed', ...Array(4).fill('not followed')], before: Array(5).fill('followed'), action: 'would revert' },
  { label: 'one-miss gap within noise', after: [...Array(4).fill('followed'), 'not followed'], before: Array(5).fill('followed'), action: 'none', miss: false },
];

for (const { label, after, before, action, miss = true } of scenarios) test(`comparative rollback: ${label}`, async (t) => {
  const input = { triggerMissMatched: Number(miss), followed: after.filter((v) => v === 'followed').length, applicable: after.length,
    beforeFollowed: before.filter((v) => v === 'followed').length, beforeApplicable: before.length };
  const decision = rollbackDecision(input);
  assert.equal(decision.attention, action === 'attention');
  if (miss) { assert.match(decision.reason, /trigger miss/); assert.match(decision.recommendation, /engine defect/); }
  else { assert.equal(decision.attention, false); assert.match(decision.reason, /not significant/); }
  if (action === 'would revert') assert.match(decision.reason, /below static/);

  const root = await mkdtemp(join(tmpdir(), 'rod-converge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  const config = join(root, 'config');
  await mkdir(config, { recursive: true });
  await migrateRule(root, 'sample.md', spec, {}, { configDir: config });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const row = JSON.parse((await readFile(ledger, 'utf8')).trim());
  assert.deepEqual(row.profiles, [config]);
  // Characterize the legacy compliance path; provisional profile uncertainty has its own locks.
  await writeFile(ledger, JSON.stringify({ ...row, state: undefined, time: '2026-01-01T00:00:00Z' }) + '\n');
  const rulesDir = join(root, '.claude/rules-on-demand');
  const verdicts = join(root, 'verdicts.jsonl'), store = join(root, 'store.json');
  await writeFile(store, '{}');
  const dated = (verdict, phase, index) => ({ rule: 'sample.md', scope: 'project', rulesDir, verdict, phase,
    at: phase === 'before' ? '2025-12-01T00:00:00Z' : '2026-06-01T00:00:00Z', line: index + 1, file: 'fixture' });
  const rows = [...before.map((v, i) => ({ ...dated('static baseline', 'before', i), checkVerdict: v })),
     ...after.map((v, i) => dated(v, 'after', i)), ...(miss ? [{ ...dated('trigger miss', 'after', 30), triggerMatched: true }] : [])];
  await writeFile(verdicts, rows.map((v) => JSON.stringify(v)).join('\n') + '\n');
  const run = await rollbackInThread(['--project', root, '--store', store, '--verdicts', verdicts, '--mechanical-only', '--dry-run', '--json'], { CLAUDE_CONFIG_DIR: join(root, 'absent-config') });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout)[0];
  assert.equal(result.action, action);
  if (miss) assert.match(result.reason, /trigger miss/);
  else { assert.match(result.reason, /not significant/); assert.ok(result.pValue > 0.05); }
  if (action === 'would revert') assert.match(result.reason, /below static/);
  assert.equal(result.triggerMissEvidence.length, Number(miss));
});

test('regex boundary disjointness and formerly ambiguous repetitions match native', () => {
  const accepted = ['^(?:[^/]+/)+file$', '^(?:ab+)+$', 'push\\s+(?:-[^\\s]+\\s+){0,8}[A-Za-z]',
    '^(?:ab){0,8}c', '^(?:-C\\s+\\S+\\s+)?push', '^(?:[^;]*?\\s)?run\\b', '^(?:\\S+\\s+){2,6}x'];
  const adversarial = [
    'segment/'.repeat(2048) + 'x', 'ab'.repeat(8192) + '!',
    'push ' + '-x '.repeat(8) + '1'.repeat(16384), 'ab'.repeat(8) + 'x'.repeat(16384),
    '-C ' + 'x'.repeat(16384) + ' miss', ' '.repeat(16384) + 'nope',
    'word '.repeat(6) + 'q'.repeat(16384),
  ];
  for (const [index, source] of accepted.entries()) {
    const regex = safeRegex('sample', source);
    // Steps are the primary linearity check; CPU only catches pathological host stalls.
    // Worst CI median: 63 CPU ms for ^(?:ab+)+$ on windows-latest (cross-OS run 36454983764, 2026-09-28);
    // 320 ms is ~5x that figure, only a backstop under loaded CI.
    const timings = Array.from({ length: 3 }, () => {
      const start = process.cpuUsage();
      regex.test(adversarial[index]);
      assert.ok(regex.steps <= 64 * adversarial[index].length * source.length,
        `${source}: ${regex.steps} steps exceed linear bound`);
      const usage = process.cpuUsage(start);
      return (usage.user + usage.system) / 1000;
    }).sort((a, b) => a - b);
    assert.ok(timings[1] < 320, `slow: ${source} (median ${timings[1].toFixed(3)} CPU ms)`);
  }
  for (const [source, flags] of ['^(?:a+|b+){0,8}$', '^(?:a+){3}$', '^(?:x?a+){0,4}$', '^(?:aa+)+$', '^(\\w+\\s?)*$', '(a+)+', '^((a+))+$', '^(?:\\u0061+)+$', '^(?:\\p{L}+)+$', '^(?:\\p{L}+a)+$'].map((source) => [source, source.includes('\\p') ? 'u' : ''])) {
    const linear = safeRegex('sample', source, flags), native = new RegExp(source, flags);
    for (const subject of ['', 'a', 'ab', 'aab', 'baba', 'abc!']) assert.equal(linear.test(subject), native.test(subject), `${source}: ${subject}`);
  }
});

test('nested optional option list and flat form both match native', () => {
  // A bounded list whose iteration nests an optional unbounded group lets the group and the next iteration split one run
  // of input two ways per iteration; the engine refuses it without special cases. The flat form (an option or a value
  // per iteration) has a determined boundary and matches the same real commands.
  const nestedSource = '^(?:-{1,2}\\S+\\s+(?:\\S+\\s+)?){0,8}end$';
  for (const subject of ['-b br --lock v end', '-x end', 'end', 'x']) assert.equal(safeRegex('sample', nestedSource).test(subject), new RegExp(nestedSource).test(subject));
  const regex = safeRegex('sample', '^(?:-\\S+\\s+|[^-\\s]\\S*\\s+){0,8}end$');
  assert.equal(regex.test('-x '.repeat(8) + 'x'.repeat(16384)), false);
  assert.ok(regex.steps <= 64 * (16384 + 24) * regex.source.length, `${regex.steps} negative steps`);
  assert.equal(regex.test('-b br --lock v end'), true);
  assert.ok(regex.steps <= 64 * '-b br --lock v end'.length * regex.source.length, `${regex.steps} positive steps`);
});

test('migration refuses literal backslash path segments before moving or ledgering', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-slash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rule = 'wt\\legacy/sample.md', source = join(root, '.claude/rules', rule);
  await mkdir(join(root, '.claude/rules/wt\\legacy'), { recursive: true });
  await writeFile(source, 'Body\n');
  await assert.rejects(() => migrateRule(root, rule, spec, {}, { configDir: join(root, 'config') }), /wt\\legacy\/sample\.md/);
  assert.equal(await readFile(source, 'utf8'), 'Body\n');
  assert.equal(await readFile(join(root, '.claude/rules-on-demand/sample.md'), 'utf8').catch(() => null), null);
  assert.equal(await readFile(join(root, '.claude/rules-on-demand-ledger.jsonl'), 'utf8').catch(() => null), null);
});

// The instant the case's wall clock (Date) stands at; every date in it is NOW minus a literal span.
const NOW = Date.parse('2027-01-15T12:00:00.000Z');

// The quality report dailyRollback would receive, built from a real in-process scan of the case's transcripts.
const reportFrom = (scan, scope, verdictPath) => ({ complete: scan.complete, verdictPath, scopes: [scope], coverage: scan.coverage,
  scan: { filesFailed: scan.stats.filesFailed, badLines: scan.stats.badLines, linesRead: scan.stats.linesRead } });

// The project lives in `root` (under the temporary directory), its profile in root/config; it was migrated two days
// before NOW, its ledger row on the profile.
async function migrateTemporaryProject(root) {
  const config = join(root, 'config');
  await mkdir(join(root, '.claude/rules'), { recursive: true }); await mkdir(join(config, 'projects'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  await migrateRule(root, 'sample.md', spec, {}, { configDir: config });
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  const row = JSON.parse((await readFile(ledger, 'utf8')).trim());
  assert.deepEqual(row.profiles, [config]);
  const migrated = new Date(NOW - 2 * 86400000).toISOString();
  await writeFile(ledger, JSON.stringify({ ...row, time: migrated }) + '\n');
  return migrated;
}

// One session a day before NOW that serves the rule, then acts and compacts, written in the project's cwd.
async function writeServedSession(root) {
  const at = new Date(NOW - 86400000).toISOString(), session = join(root, 'config', 'projects', 'session.jsonl');
  const records = [
    { type: 'attachment', cwd: root, timestamp: at, attachment: { type: 'hook_additional_context', content: '<rule name="sample.md">Body</rule>', toolUseID: 'call-context' } },
    { type: 'assistant', cwd: root, timestamp: at, message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { prompt: 'yes' } }] } },
    { type: 'system', subtype: 'compact_boundary', cwd: root, timestamp: at },
    { type: 'user', cwd: root, timestamp: at, message: { content: 'next turn' } },
  ];
  await writeFile(session, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  // The scan window reads the file's mtime against `now`: written a day before NOW, like its rows.
  await utimes(session, new Date(NOW - 86400000), new Date(NOW - 86400000));
}

// The daily rollback over the followed temporary project; its provisional runner and quality check record every call.
async function followedDailyRollback(root, migrated, scan, scope) {
  const config = join(root, 'config');
  await mkdir(join(config, 'rules-on-demand'));
  await writeFile(join(config, 'rules-on-demand/followed-projects.json'), JSON.stringify([{ root, addedAt: migrated, by: 'test' }]));
  const runs = [], asked = [];
  const daily = await dailyRollback({ configDirs: [config], projectsDirs: [join(config, 'projects')], project: root, dataDir: join(root, 'quality'),
    provisionalRunner: (command, args, options) => { runs.push({ command, args, options }); return { status: 0, stdout: '[]', stderr: '' }; },
    checkQuality: async (options) => { asked.push(options); return reportFrom(scan, scope, options.verdictPath); } });
  return { daily, runs, asked };
}

function assertProvisionalRuns(runs, root) {
  const config = join(root, 'config'), journal = join(root, 'quality', 'rollback-journal.jsonl');
  const rollbackCheck = fileURLToPath(new URL('../scripts/rollback-check.mjs', import.meta.url));
  const provisional = (...scopeArgs) => [rollbackCheck, '--provisional-only', '--json', '--journal', journal, ...scopeArgs, '--dry-run'];
  assert.deepEqual(runs.map(({ command, args }) => [command, args]), [
    [process.execPath, provisional('--user', '--config-dir', config)],
    [process.execPath, provisional('--project', root, '--profile-dir', config)],
  ], 'the provisional pass runs a dry rollback-check for the profile and for the followed project');
  assert.deepEqual(runs.map(({ options }) => options), Array(2).fill({ encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }));
}

test('explicit temporary project counts as covered and daily rollback proceeds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const root = await mkdtemp(join(tmpdir(), 'rod-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'config', 'projects');
  const migrated = await migrateTemporaryProject(root);
  await writeServedSession(root);
  const scope = { scope: 'project', projectRoot: root, rulesDir: join(root, '.claude/rules-on-demand'), ledgerRoots: [root] };
  const scan = await scanTranscripts({ projectsDirs: [projects], scopes: [scope], now: NOW, migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(scan.rows.length, 1);
  assert.equal(scan.complete, true, JSON.stringify(scan.coverage));
  const discovered = await scanTranscripts({ projectsDirs: [projects], scopes: [], discoverProjects: true, skipCwdPrefixes: [], now: NOW,
    migrationDateOf: async () => null, lastChangeOf: async () => null });
  assert.equal(discovered.rows.length, 1);
  assert.deepEqual(discovered.stats.projects, []);
  assert.equal(discovered.stats.tmpProjectsSkipped, 1);
  const { daily, runs, asked } = await followedDailyRollback(root, migrated, scan, scope);
  assert.equal(daily.code, 0, daily.result.error);
  assert.deepEqual(daily.result.failed, []);
  assert.deepEqual(asked.map((options) => options.followedRoots), [[root]], 'the followed temporary project is scoped');
  assertProvisionalRuns(runs, root);
});
