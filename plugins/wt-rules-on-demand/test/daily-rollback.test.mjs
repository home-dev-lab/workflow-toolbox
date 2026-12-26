import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dailyRollback } from '../scripts/daily-rollback.mjs';
import * as provisional from '../scripts/daily-provisional.mjs';

test('the provisional pass forwards each mirror as its own literal --mirror-dir', () => {
  const mirrors = ['/profiles/team,blue', '/profiles/other'];
  const args = provisional.provisionalArgs('user', '/profiles/main', { configDirs: [], mirrorDirs: mirrors, apply: true }, '/profiles/main/journal.jsonl');
  const forwarded = args.flatMap((arg, index) => arg === '--mirror-dir' ? [args[index + 1]] : []);
  assert.deepEqual(forwarded, mirrors, 'rollback-check reads one path per --mirror-dir; commas are literal path characters');
});

// The run's own start (its startedAt) decides which journal rows are new: the clock is frozen at RUN_START.
const RUN_START = '2026-10-01T10:00:00.000Z';
const freezeRunStart = (t) => t.mock.timers.enable({ apis: ['Date'], now: Date.parse(RUN_START) });
const completeQuality = async () => ({ complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] });

test('daily rollback gates mutations on coverage and records a durable fallback notification', async (t) => {
  freezeRunStart(t);
  const dir = await mkdtemp(join(tmpdir(), 'rod-daily-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'quality');
  const options = { configDirs: [dir], projectsDirs: [], project: dir, dataDir, apply: true,
    checkQuality: async () => ({ complete: false, scan: { filesFailed: 1 }, coverage: {}, scopes: [] }) };
  let run = await dailyRollback(options);
  assert.match(run.result.error, /incomplete evidence: 1 transcript files failed/);
  assert.deepEqual(run.result.reverted, []);
  options.checkQuality = async () => ({ complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] });
  options.afterQualityCheck = async () => writeFile(join(dataDir, 'rollback-journal.jsonl'), JSON.stringify({ action: 'reverted', at: '2026-10-01T10:00:01.000Z', rule: 'example.md', scope: 'user' }) + '\n');
  run = await dailyRollback(options);
  assert.equal(run.code, 0);
  const notice = JSON.parse(await readFile(join(dataDir, 'revert-notifications.jsonl'), 'utf8'));
  assert.equal(notice.rule, 'example.md');
});

// Rows journaled before this run started belong to an earlier run; a row at the very start instant is this run's.
test('daily rollback notifies only reverts journaled at or after its own start', async (t) => {
  freezeRunStart(t);
  const dir = await mkdtemp(join(tmpdir(), 'rod-daily-start-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'quality');
  const rows = [['earlier.md', '2026-10-01T09:59:59.999Z'], ['at-start.md', RUN_START], ['later.md', '2026-10-01T10:00:01.000Z']]
    .map(([rule, at]) => JSON.stringify({ action: 'reverted', at, rule, scope: 'user' }) + '\n').join('');
  const run = await dailyRollback({ configDirs: [dir], projectsDirs: [], project: dir, dataDir, checkQuality: completeQuality,
    afterQualityCheck: async () => writeFile(join(dataDir, 'rollback-journal.jsonl'), rows) });
  assert.equal(run.code, 0, run.result.error);
  assert.equal(run.result.finishedAt, RUN_START, 'the frozen clock is the run clock');
  const notices = (await readFile(join(dataDir, 'revert-notifications.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(notices, [
    { event: 'rule reverted', scope: 'user', root: null, rule: 'at-start.md', pValue: null, at: RUN_START },
    { event: 'rule reverted', scope: 'user', root: null, rule: 'later.md', pValue: null, at: '2026-10-01T10:00:01.000Z' },
  ]);
});

test('daily rollback fails closed when a distinct project rules directory cannot be read', async (t) => {
  freezeRunStart(t);
  const home = await mkdtemp(join(tmpdir(), 'rod-unreadable-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.claude'));
  await symlink('rules-on-demand', join(home, '.claude', 'rules-on-demand'));
  const { result, code } = await dailyRollback({ configDirs: [join(home, 'config')], projectsDirs: [], project: home, dataDir: join(home, 'quality') });
  assert.equal(code, 1);
  assert.match(result.error, /ELOOP/);
});

// The nightly run reads each scope check's exit code at once, as the process spawn gives it: it decides the run's own.
for (const [status, ok, code] of [[0, true, 0], [3, false, 3]]) {
  test(`daily rollback takes the exit code of a scope check that answers ${status}`, async (t) => {
    freezeRunStart(t);
    const dir = await mkdtemp(join(tmpdir(), 'rod-daily-scope-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [];
    const runner = (_command, args) => { calls.push(args); return { status: args.includes('--mechanical-only') ? status : 0, stdout: '[]', stderr: '' }; };
    const checkQuality = async () => ({ ...await completeQuality(), verdictPath: '/verdicts.jsonl', scopes: [{ scope: 'user', rulesDir: join(dir, 'rules-on-demand') }] });
    const run = await dailyRollback({ configDirs: [dir], projectsDirs: [], project: dir, dataDir: join(dir, 'quality'), apply: true, runner, checkQuality });
    assert.equal(calls.filter((args) => args.includes('--mechanical-only')).length, 1);
    assert.deepEqual({ ok: run.result.ok, code: run.code }, { ok, code });
  });
}
