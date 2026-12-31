import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionStart } from '../hooks/session-start-run.mjs';
import { watchQuality } from '../scripts/quality-watchdog-run.mjs';

const sample = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'sample'\n---\nSample\n`;
// The fixture clock: every run sees this instant. Reports written below are dated against it.
const NOW = Date.parse('2026-01-02T00:00:00.000Z');
const RECENT = '2026-01-01T12:00:00.000Z';
const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
test('fix1 startup surfaces host-timer outcomes from both data dirs once without on-demand files', async (t) => {
  const s = await scope(t);
  const timer = join(s.config, 'plugins/data/wt-rules-on-demand/quality'), inline = join(s.root, 'inline');
  await mkdir(timer, { recursive: true });
  await mkdir(join(inline, 'quality'), { recursive: true });
  const result = { finishedAt: RECENT, wouldRevert: [{ scope: 'user', rule: 'waiting.md', action: 'would revert', reason: 'no observed load' }], attention: [{ scope: 'user', rule: 'loaded.md', action: 'attention', reason: 'loaded but never served' }], failed: [{ scope: 'user', rule: 'broken.md', error: 'revert failed: not writable' }] };
  await writeFile(join(timer, 'daily-rollback-latest.json'), JSON.stringify(result));
  const env = { CLAUDE_PLUGIN_DATA: inline, CLAUDE_PLUGIN_ROOT: pluginRoot };
  const onlyTimer = await start(s, env);
  assert.match(onlyTimer.stdout, /waiting\.md.*would revert/, 'timer would-revert outcome must reach startup text');
  assert.match(onlyTimer.stdout, /loaded\.md.*attention/);
  assert.match(onlyTimer.stdout, /broken\.md.*revert failed/);
  await writeFile(join(inline, 'quality/daily-rollback-latest.json'), JSON.stringify(result));
  assert.equal((await start(s, env)).stdout.match(/loaded\.md/g)?.length, 1, 'duplicate hook and timer outcomes are shown once');
});

async function scope(t) {
  // Physical root: the engine stamps physical paths, and macOS and Windows temp paths are not their own real path.
  // Created under the physical temp directory, the root is its own real path.
  const root = await mkdtemp(join(await realpath(tmpdir()), 'rod-start-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const project = join(root, 'project');
  await mkdir(join(project, '.claude/rules-on-demand'), { recursive: true });
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  return { root, config, project };
}
const refused = (what) => () => { throw new Error(`session start consulted ${what}`); };
// The SessionStart command in process: environment, stdout, clock and spawn are this fixture's own. Every event carries
// its cwd, so the process working directory is never consulted; spawn refuses unless a case hands in its own.
async function start({ config, project }, env = {}, source = 'startup', spawn = refused('spawn')) {
  let stdout = '';
  const io = { env: { CLAUDE_CONFIG_DIR: config, WT_ROD_QUALITY_SPAWN: '0', CLAUDE_PLUGIN_OPTION_ENABLED: 'false', CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1', ...env },
    write: acceptingWrite(text => { stdout += text; }), cwd: refused('the process working directory'), now: () => NOW, spawn };
  await sessionStart({ source, cwd: project }, io);
  return { status: 0, stdout, stderr: '' };
}
for (const source of ['startup', 'resume', 'clear', 'compact']) {
  test(`agent-type notice is one line on ${source} and absent without a list or with the engine disabled`, async (t) => {
    const s = await scope(t);
    const env = { HOME: s.root, USERPROFILE: s.root, CLAUDE_PLUGIN_OPTION_ENABLED: 'true' };
    const listed = await start(s, { ...env, WT_ROD_NO_REFUSE_AGENT_TYPES: 'lean-probe, other' }, source);
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stdout.match(/rules served after the act/g)?.length, 1, listed.stdout);
    assert.match(listed.stdout, /^wt-rules-on-demand: rules served after the act for: lean-probe, other$/m);
    const disabled = await start(s, { ...env, CLAUDE_PLUGIN_OPTION_ENABLED: 'false', WT_ROD_NO_REFUSE_AGENT_TYPES: 'lean-probe' }, source);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.doesNotMatch(disabled.stdout, /rules served after the act/);
    for (const value of [undefined, '', ' , , ']) {
      const absent = await start(s, { ...env, WT_ROD_NO_REFUSE_AGENT_TYPES: value }, source);
      assert.equal(absent.status, 0, absent.stderr);
      assert.doesNotMatch(absent.stdout, /rules served after the act/);
    }
  });
}
test('empty scopes produce no output and no quality job', async (t) => {
  const s = await scope(t);
  const run = await start(s);
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
  assert.deepEqual(await readdir(s.config), ['rules-on-demand']);
});
test('disabled engine reports unserved rules and does not spawn', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const run = await start(s);
  assert.match(run.stdout, /engine disabled; 1 on-demand rules are neither static nor served/);
  assert.deepEqual(await readdir(s.config), ['rules-on-demand']);
});
test('startup sweeps the hook archive directory even with the engine disabled and data overrides', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const directory = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  const override = join(s.root, 'override'), inline = join(s.root, 'inline');
  const name = 'rod-store-archive-1-1.json';
  for (const dir of [directory, override, join(inline, 'quality')]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), '');
    await utimes(join(dir, name), new Date(0), new Date(0));
  }
  const run = await start(s, { WT_ROD_QUALITY_DATA: override, CLAUDE_PLUGIN_DATA: inline,
    CLAUDE_PLUGIN_ROOT: pluginRoot });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /engine disabled/);
  assert.deepEqual(await readdir(directory), [], 'disabled startup must remove the old neutralised archive');
  assert.deepEqual(await readdir(override), [name], 'the override is not the hook writer directory');
  assert.deepEqual(await readdir(join(inline, 'quality')), [name], 'inline plugin data is not swept');
});

for (const source of ['resume', 'clear', 'compact']) test(`a ${source} session start sweeps archives too, and does nothing else`, async (t) => {
  const s = await scope(t);
  const directory = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  const name = 'rod-store-archive-1-1.json';
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), '');
  await utimes(join(directory, name), new Date(0), new Date(0));
  const run = await start(s, {}, source);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '', `a ${source} start prints nothing`);
  assert.deepEqual(await readdir(directory), [], `a ${source} start must sweep the old neutralised archive`);
});

// With an on-demand rule in place, only the startup source goes past the sweep to name it.
for (const source of ['resume', 'clear', 'compact']) test(`a ${source} session start stops after the sweep even with on-demand rules`, async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  assert.equal((await start(s, {}, source)).stdout, '', `a ${source} start names no rule`);
  assert.match((await start(s, {}, 'startup')).stdout, /engine disabled; 1 on-demand rules are neither static nor served/);
});

test('startup reports archive retention errors once and still returns successfully', async (t) => {
  const s = await scope(t);
  const directory = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await mkdir(join(s.config, 'plugins/data/wt-rules-on-demand'), { recursive: true });
  await writeFile(directory, 'not a directory');
  const run = await start(s);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.split('\n').filter((line) => line.startsWith('wt-rules-on-demand: archive retention failed: ')).length, 1,
    'a retention failure is one stdout line, not a failed startup');
});
test('cross-scope static duplicate named; enabled startup records correct quality arguments', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  await mkdir(join(s.project, '.claude/rules/wt'), { recursive: true });
   await writeFile(join(s.project, '.claude/rules/wt/sample.md'), 'Sample\n');
  const run = await start(s, { WT_ROD_ENABLED: '0', CLAUDE_PLUGIN_OPTION_ENABLED: 'true' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /loaded twice: .*rules[\\/]wt[\\/]sample\.md and .*rules-on-demand[\\/]sample\.md; the on-demand copy is not served/);
  const record = JSON.parse(await readFile(join(s.config, 'plugins/data/wt-rules-on-demand/quality/spawn-record.json'), 'utf8'));
  assert.deepEqual(record.args.slice(1, 5), ['--project', s.project, '--config-dir', s.config]);
});
test('Function Hooks disabled notice appears even without rules', async (t) => {
  const s = await scope(t);
  assert.match((await start(s, { CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '0' })).stdout, /inactive: Function Hooks require/);
});
// The watchdog's loop in process: its clock advances one second per wait, its process API names the worker gone.
test('child that exits without a fresh report is failed, not mistaken for an old clean run', async (t) => {
  const s = await scope(t);
  const latest = join(s.config, 'latest.json');
  await writeFile(latest, JSON.stringify({ ok: true, finishedAt: '2020-01-01T00:00:00.000Z' }));
  let clock = NOW;
  const calls = [];
  const processApi = { platform: 'linux', kill: (pid, signal) => {
    calls.push([pid, signal]);
    if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  } };
  const outcome = await watchQuality({ pid: 99999999, latest, started: NOW, now: () => clock, sleep: async (ms) => { clock += ms; }, processApi });
  assert.equal(outcome, 'exited');
  assert.deepEqual(calls, [[99999999, 0], [-99999999, 'SIGKILL']]);
  const report = JSON.parse(await readFile(latest, 'utf8'));
  assert.equal(report.ok, false);
  assert.match(report.error, /exited without publishing/);
  assert.equal(report.finishedAt, '2026-01-02T00:00:01.000Z');
});
// The worker stays alive: the loop waits out its five minutes on the fake clock, then kills the group and fails the run.
test('a worker still running at the deadline is killed and its run failed', async (t) => {
  const s = await scope(t);
  const latest = join(s.config, 'latest.json');
  let clock = NOW;
  const calls = [], waits = [];
  const processApi = { platform: 'linux', kill: (pid, signal) => { calls.push([pid, signal]); } };
  const outcome = await watchQuality({ pid: 4242, latest, started: NOW, now: () => clock, sleep: async (ms) => { waits.push(ms); clock += ms; }, processApi });
  assert.equal(outcome, 'timeout');
  assert.equal(waits.length, 300);
  assert.ok(waits.every((ms) => ms === 1000));
  assert.equal(calls.filter(([, signal]) => signal === 0).length, 300);
  assert.deepEqual(calls.slice(300), [[-4242, 'SIGKILL']]);
  const report = JSON.parse(await readFile(latest, 'utf8'));
  assert.deepEqual(report, { ok: false, finishedAt: '2026-01-02T00:05:00.000Z', error: 'quality child exceeded 300s and was killed' });
});
test('a worker that left after publishing its own fresh report keeps that report', async (t) => {
  const s = await scope(t);
  const latest = join(s.config, 'latest.json');
  const fresh = JSON.stringify({ ok: true, finishedAt: '2026-01-02T00:00:00.500Z' });
  await writeFile(latest, fresh);
  let clock = NOW;
  const calls = [];
  const processApi = { platform: 'win32', kill: (pid, signal) => { calls.push([pid, signal]); throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } };
  const outcome = await watchQuality({ pid: 4242, latest, started: NOW, now: () => clock, sleep: async (ms) => { clock += ms; }, processApi });
  assert.equal(outcome, 'exited');
  assert.deepEqual(calls, [[4242, 0]], 'on Windows a leader already gone is not killed again');
  assert.equal(await readFile(latest, 'utf8'), fresh);
});
// A recording spawn: the quality child and its watchdog are handed back as objects whose listeners the case drives.
function recordingSpawn() {
  const calls = [];
  const spawn = (executable, args, options) => {
    const listeners = {};
    const child = { pid: 4242 + calls.length, on: (name, listener) => { listeners[name] = listener; }, unref: () => { child.unrefed = true; }, listeners };
    calls.push({ executable, args, options, child });
    return child;
  };
  return { calls, spawn };
}
test('startup publishes failure when its daily child cannot run', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const missing = join(s.root, 'missing-script.mjs');
  const { calls, spawn } = recordingSpawn();
  const run = await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: '1', WT_ROD_QUALITY_SPAWN: '1', WT_ROD_QUALITY_SCRIPT: missing }, 'startup', spawn);
  assert.equal(run.status, 0, run.stderr);
  const data = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  const path = join(data, 'latest.json');
  assert.equal(calls.length, 2, 'the quality child and its watchdog');
  assert.deepEqual(calls.map((call) => call.executable), [process.execPath, process.execPath]);
  assert.deepEqual(calls[0].args, [missing, '--project', s.project, '--config-dir', s.config, '--data-dir', data]);
  assert.deepEqual({ ...calls[0].options, env: undefined }, { detached: true, stdio: 'ignore', env: undefined });
  assert.equal(calls[0].options.env.WT_ROD_DAILY, '1');
  assert.equal(calls[0].options.env.WT_ROD_QUALITY_SCRIPT, missing);
  assert.deepEqual(calls[1].args, [join(pluginRoot, 'scripts', 'quality-watchdog.mjs'), '4242', path, String(NOW)]);
  assert.ok(calls.every((call) => call.child.unrefed), 'neither child holds SessionStart open');
  await calls[0].child.listeners.error(Object.assign(new Error(`Cannot find module '${missing}'`), { code: 'ENOENT' }));
  const report = await readFile(path, 'utf8').then(JSON.parse);
  assert.equal(report?.ok, false);
  assert.match(report.error, /child exited without publishing|spawn:/);
  assert.equal(report.finishedAt, '2026-01-02T00:00:00.000Z', 'the failure is dated by the session clock');
});
test('zero applicable quality samples are labelled too few, never clean', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const data = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await mkdir(data, { recursive: true });
  await writeFile(join(data, 'latest.json'), JSON.stringify({ ok: true, complete: false, coverage: { checkableRules: 1, applicableSamples: 0 }, finishedAt: RECENT, rollback: [] }));
  const run = await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true' });
  assert.match(run.stdout, /too few applicable samples/);
  assert.doesNotMatch(run.stdout, /quality: OK/);
});
test('plugin data environment selects quality directory for startup and its report', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const data = join(s.root, 'wt-rules-on-demand-data');
   const run = await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: '1', CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: pluginRoot });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(data, 'quality/spawn-record.json'), 'utf8')).args.at(-1), join(data, 'quality'));
  assert.deepEqual(await readdir(s.config), ['rules-on-demand']);
});
test('legacy startup switch alone cannot enable the engine', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  assert.match((await start(s, { WT_ROD_ENABLED: '1' })).stdout, /engine disabled/);
});
// The hostile value is handed in as the session's environment, without the plugin root that would own it.
test('hostile inherited plugin data cannot redirect startup writes', async (t) => {
  const s = await scope(t);
  const foreign = join(s.root, 'foreign-plugin');
  await mkdir(foreign);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const run = await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true', CLAUDE_PLUGIN_DATA: foreign });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(await readdir(foreign), []);
  assert.ok((await readdir(join(s.config, 'plugins/data/wt-rules-on-demand/quality'))).includes('spawn-record.json'));
});
test('first quality run is visible and missing scopes and causes are named', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  assert.match((await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true' })).stdout, /last successful check never/);
  const data = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await writeFile(join(data, 'latest.json'), JSON.stringify({ ok: true, complete: false, finishedAt: RECENT, scopes: [], coverage: { applicableSamples: 2, unknownMigrationDates: ['project sample.md'] }, rollback: [] }));
  const output = (await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true' })).stdout;
  assert.match(output, /scopes not checked/);
  assert.match(output, /project sample.md/);
});
test('rollback warnings retain short reasons and fit the line budget', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const data = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await mkdir(data, { recursive: true });
  await writeFile(join(data, 'latest.json'), JSON.stringify({ ok: true, complete: true, finishedAt: RECENT, rollback: Array.from({ length: 20 }, (_, i) => ({ scope: 'user', rule: `rule-${i}.md`, action: 'would revert', reason: 'follow rate below threshold' })) }));
  const output = (await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true' })).stdout;
  assert.match(output, /follow rate below threshold/);
  assert.match(output, /\+\d+ more/);
  assert.ok(output.split('\n')[0].length <= 400);
});

test('startup reads both notification directories, deduplicated, even after the last rule was restored', async (t) => {
  const s = await scope(t);
  const hookData = join(s.root, 'inline-data');
  const timerData = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await mkdir(join(hookData, 'quality'), { recursive: true });
  await mkdir(timerData, { recursive: true });
  const row = { scope: 'user', rule: 'sample.md', at: '2020-01-01T00:00:00.000Z', reason: 'no observed load or serve within 0h of migration' };
  for (const data of [join(hookData, 'quality'), timerData]) await writeFile(join(data, 'revert-notifications.jsonl'), JSON.stringify(row) + '\n');
  const run = await start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true', CLAUDE_PLUGIN_DATA: hookData, CLAUDE_PLUGIN_ROOT: pluginRoot });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 recorded revert notification\(s\); latest user sample.md/, 'a restored last rule must not hide the timer notification');
  assert.match(run.stdout, /no observed load or serve/);
});
import { acceptingWrite } from './report-stand-ins.mjs';
