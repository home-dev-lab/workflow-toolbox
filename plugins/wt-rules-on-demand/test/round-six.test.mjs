import { memoryFs } from './memory-host.mjs';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { closeSync, constants, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { register, resetForSelftest } from '../hooks/hooks.js';
import { argumentEvidence } from '../hooks/evidence.js';
import { normalize } from '../scripts/transcript-verdicts.mjs';
import { ledger, migrateRule, qualityDataDir } from '../scripts/rule-lifecycle-lib.mjs';
import { launchQuality } from '../scripts/launch-quality.mjs';
import { runScript } from './script-run.mjs';
import { assertOwned, guardOwnedWrites } from './round-six-owned-paths.mjs';

const NOW = '2026-01-01T00:00:00.000Z';
beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  t.mock.method(performance, 'now', () => 0);
});
const fixedNow = () => new Date(NOW);
const stampedLedger = (root, entry, scope) => ledger(root, entry, scope, fixedNow);
function lockHost(wait = async () => {}) {
  return { pid: () => 4242, hostname: () => 'fixture-host', now: () => Date.parse(NOW), wait,
    signal: (pid) => { if (pid !== 4242) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } };
}
const migrationIo = (root, io = {}) => ({ configDir: join(root, 'private-config'),
  io: { lock: lockHost(), appendLedger: stampedLedger, ...io } });

const fixture = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      input-regex: '"run_in_background":false'\n      before-first-act: 'true'\n  compliance:\n    kind: 'model'\n    model: 'haiku'\n    prompt: 'Inspect arguments'\n    window: '1'\n    on-close: 'not applicable'\n---\nDifferent rule.\n`;
const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'fixture' } };

async function ownedRoot(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  guardOwnedWrites(t, root);
  return root;
}

function duplicateRuntime(project, config) {
  return async () => {
    resetForSelftest();
    const handlers = new Map(), messages = [];
    register((name, fn) => handlers.set(name, fn), { enabled: true });
    const $ = { env: { get: async (key) => key === 'CLAUDE_CONFIG_DIR' ? config : undefined },
      fs: { list: async (dir) => readdir(dir, { withFileTypes: true }).then((entries) => entries.map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file', isLink: entry.isSymbolicLink() }))).catch(() => []),
        stat: async (path) => ({ kind: 'file', size: (await stat(path)).size, realPath: path }), read: (path) => readFile(path, 'utf8') },
      ui: { log: async (message) => messages.push(message) }, session: { id: async () => 'fixture' }, store: { get: async () => undefined, set: async () => {} } };
    const result = await handlers.get('tool.call')($, { tool: 'Agent', cwd: project, run_in_background: false }, async () => ({}));
    return { result, messages };
  };
}

async function duplicateFixture(t) {
  const root = await ownedRoot(t, 'rod-duplicate-');
  const project = join(root, 'project'), config = join(root, 'config');
  const staticPath = join(project, '.claude/rules/sample.md');
  const demandPath = join(config, 'rules-on-demand/sample.md');
  await mkdir(join(project, '.claude/rules'), { recursive: true });
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await writeFile(demandPath, fixture);
  const startup = () => runScript(new URL('../hooks/session-start.mjs', import.meta.url), [], {
    cwd: project, now: fixedNow, env: { CLAUDE_CONFIG_DIR: config, CLAUDE_PLUGIN_OPTION_ENABLED: 'false', CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' },
    host: { stdin: () => [JSON.stringify({ cwd: project, source: 'startup' })] } });
  return { staticPath, startup, run: duplicateRuntime(project, config) };
}

test('same basename only suppresses equal bodies; runtime and startup agree', async (t) => {
  const { staticPath, startup, run } = await duplicateFixture(t);
  await writeFile(staticPath, 'Another rule.\n');
  assert.match((await startup()).stdout, /same name, different rule:/);
  assert.match((await run()).result.deny, /Different rule/);
  await writeFile(staticPath, '<!-- installed from fixture -->\r\nDifferent rule.  \r\n');
  assert.match((await startup()).stdout, /loaded twice:/);
  assert.equal((await run()).result.deny, undefined);
});

test('JSON evidence keeps primitive and nested types and reaches model classification', async () => {
  const input = { run_in_background: false, count: 7, nested: { enabled: true } };
  const serialized = JSON.stringify(input);
  assert.equal(argumentEvidence(input), serialized);
  const [use] = normalize({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', input }] } }, 1);
  assert.equal(argumentEvidence(use.input), serialized);
  resetForSelftest();
  const handlers = new Map(), prompts = [], store = new Map();
  register((name, fn) => handlers.set(name, fn), { enabled: true });
  const $ = { env: { get: async (key) => key === 'CLAUDE_CONFIG_DIR' ? '/fixture-config' : undefined },
    fs: { list: async (dir) => dir === '/fixture-config/rules-on-demand' ? [{ name: 'sample.md', kind: 'file' }] : [], stat: async () => ({ kind: 'file', size: 200, realPath: '/fixture-config/rules-on-demand' }), read: async () => fixture },
    ui: { log: async () => {} }, session: { id: async () => 'fixture' }, store: { get: async (key) => store.get(key), set: async (key, value) => store.set(key, value) }, model: { classify: async (prompt) => { prompts.push(prompt); return 'followed'; } } };
  assert.match((await handlers.get('tool.call')($, { tool: 'Agent', cwd: '/project', ...input }, async () => ({}))).deny, /Different rule/);
  await handlers.get('tool.call')($, { tool: 'Agent', cwd: '/project', ...input }, async () => ({}));
  assert.match(prompts.join(' '), /"run_in_background":false.*"count":7.*"nested":\{"enabled":true\}/);
  const identity = 'user:/fixture-config/rules-on-demand:sample.md';
  assert.ok(store.get('sessions').fixture.contexts['0'].servedIdentity[identity]);
  assert.equal(store.get('sessions').fixture.contexts['0'].governedActs[0].ruleIdentity, identity);
  assert.equal(JSON.parse(store.get('compliance-verdicts-jsonl')).ruleIdentity, identity);
});

test('live old owner cannot be reclaimed; dead same-host owner can', async (t) => {
  const root = await ownedRoot(t, 'rod-lock-');
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  const lock = join(root, '.claude/rules-on-demand.lock');
  await writeFile(lock, JSON.stringify({ pid: 4242, hostname: 'fixture-host', startedAt: Date.parse(NOW) - 360000 }));
  await assert.rejects(() => migrateRule(root, 'sample.md', spec, {}, migrationIo(root)), /lifecycle lock held/);
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).pid, 4242);
  await writeFile(lock, JSON.stringify({ pid: 99999999, hostname: 'fixture-host', startedAt: Date.parse(NOW) - 360000 }));
  await migrateRule(root, 'sample.md', spec, {}, migrationIo(root));
});

test('second local migration waits behind a held lock after dead-owner reclaim', async (t) => {
  const root = await ownedRoot(t, 'rod-reclaimers-');
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  for (const name of ['first', 'second']) await writeFile(join(root, `.claude/rules/${name}.md`), 'Body\n');
  await writeFile(join(root, '.claude/rules-on-demand.lock'), JSON.stringify({ pid: 99999999, hostname: 'fixture-host', startedAt: Date.parse(NOW) - 360000 }));
  let release, entered;
  const held = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const first = migrateRule(root, 'first.md', spec, {}, migrationIo(root, { appendLedger: async (...args) => { entered(); await held; await stampedLedger(...args); } }));
  await started;
  let secondEntered = false;
  let paused;
  const retry = new Promise((resolve) => { paused = resolve; });
  const second = migrateRule(root, 'second.md', spec, {}, migrationIo(root, {
    lock: lockHost(async () => { paused(); await first; }),
    appendLedger: async (...args) => { secondEntered = true; await stampedLedger(...args); } }));
  await retry;
  try { assert.equal(secondEntered, false); }
  finally { release(); }
  await Promise.all([first, second]);
});

test('partial destination write leaves no destination and keeps source', async (t) => {
  const root = await ownedRoot(t, 'rod-partial-');
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  await assert.rejects(() => migrateRule(root, 'sample.md', spec, {}, migrationIo(root, { writeDestination: async (path) => { await writeFile(path, 'partial', { flag: 'wx' }); throw new Error('disk full'); } })), /disk full/);
  assert.equal(await readFile(join(root, '.claude/rules-on-demand/sample.md'), 'utf8').catch(() => null), null);
  assert.equal(await readFile(join(root, '.claude/rules/sample.md'), 'utf8'), 'Body\n');
});

test('synchronous watchdog spawn failure kills worker and publishes failure', async () => {
  const kills = [], reports = [];
  let calls = 0;
  await launchQuality({ spawn: () => {
    if (++calls === 2) throw new Error('unavailable');
    return { pid: 123, on: () => {}, unref: () => {} };
  }, executable: 'node', args: [], watchdogArgs: () => [], env: {}, latestPath: 'latest.json', kill: (pid) => kills.push(pid), publish: async (_path, report) => reports.push(report), now: () => Date.parse(NOW) });
  assert.deepEqual(kills, [123]);
  assert.match(reports[0].error, /watchdog spawn: unavailable/);
  assert.equal(reports[0].finishedAt, NOW);
});

test('watchdog reaps group when leader exits on POSIX', async (t) => {
  const root = await ownedRoot(t, 'rod-watchdog-');
  const latest = join(root, 'latest.json');
  await writeFile(latest, JSON.stringify({ ok: true, finishedAt: '2026-01-01T00:00:01.000Z' }));
  const scriptUrl = new URL('../scripts/quality-watchdog.mjs', import.meta.url).href;
  const calls = [];
  const run = await runScript(scriptUrl, ['123', latest, String(Date.parse(NOW))], { cwd: root, env: {}, now: fixedNow,
    host: { platform: () => 'linux', sleep: async () => {}, kill: (pid, signal) => {
      calls.push(pid); if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    } } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(calls, [123, -123]);
});

test('plugin data requires matching real plugin root, not a name prefix', () => {
  const fallback = resolve('/fixture-config', 'plugins', 'data', 'wt-rules-on-demand', 'quality');
  assert.equal(qualityDataDir('/fixture-config', { CLAUDE_PLUGIN_DATA: '/foreign/wt-rules-on-demand-helper' }), fallback);
  assert.equal(qualityDataDir('/fixture-config', { CLAUDE_PLUGIN_DATA: '/foreign/wt-rules-on-demand-helper', CLAUDE_PLUGIN_ROOT: '/foreign/plugin' }), fallback);
});

test('write containment rejects a sibling with a shared prefix', () => {
  assert.throws(() => assertOwned('/owned/case', '/owned/case-other/file'), /write must stay below/);
  assert.equal(assertOwned('/owned/case', '/owned/case/nested/file'), '/owned/case/nested/file');
});

test('write containment lets module sources be read and refuses an outside write by URL', async (t) => {
  await ownedRoot(t, 'rod-containment-');
  const outside = new URL(import.meta.url);
  memoryFs.mkdirSync(new URL('.', outside), { recursive: true });
  memoryFs.writeFileSync(outside, 'fixture module source');
  closeSync(openSync(outside, 'r'));
  closeSync(openSync(outside, constants.O_RDONLY));
  assert.throws(() => openSync(outside, 'a'), /write must stay below/);
  assert.throws(() => openSync(outside, constants.O_RDWR), /write must stay below/);
});
