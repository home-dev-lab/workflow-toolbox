import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { complianceReport, parseReportArgs } from '../scripts/compliance-report-lib.mjs';

// The report runs in-process: its arguments, environment and working directory are the test's, its output lines and
// exit are captured. The real entry's wiring has its own smoke in compliance-report.integration.test.mjs.
async function report(args, { env = {}, cwd } = {}) {
  const lines = { stdout: [], stderr: [] }, exits = [];
  await complianceReport({ args, env, cwd, log: (line) => lines.stdout.push(`${line}\n`), error: (line) => lines.stderr.push(`${line}\n`), exit: (code) => { exits.push(code); } });
  return { status: exits.length ? exits[0] : 0, exits, stdout: lines.stdout.join(''), stderr: lines.stderr.join('') };
}

const ruleText = (kind) => `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    ${kind === 'none' ? "kind: 'none'\n    reason: 'fixture'" : "kind: 'check'\n    check: 'agent-model'"}\n---\nBody\n`;

// A project declaring a.md and silent.md (checked) and none.md (no check), and a store whose verdicts and serves disagree.
async function aggregationFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-compliance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const project = join(root, 'project');
  const directory = join(project, '.claude/rules-on-demand');
  await mkdir(directory, { recursive: true });
  for (const [name, kind] of [['a.md', 'check'], ['silent.md', 'check'], ['none.md', 'none']]) await writeFile(join(directory, name), ruleText(kind));
  const store = join(root, 'store.json');
  const lines = [
    { rule: 'a.md', verdict: 'followed' }, { rule: 'a.md', verdict: 'not followed' },
    { rule: 'a.md', verdict: 'not applicable', reason: 'no governed act' },
    { rule: 'b.md', verdict: 'unknown', reason: 'classifier unavailable' },
  ].map(JSON.stringify).join('\n');
  await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': lines, served: { 'a.md': { count: 5 }, 'none.md': { count: 2 }, 'silent.md': { count: 1 }, 'missing.md': { count: 4 } } }));
  return { root, config, project, store, rule: ruleText };
}

test('compliance aggregation counts served separately from verdicts and flags missing checks', async (t) => {
  const { root, config, project, store, rule } = await aggregationFixture(t);
  const run = (...extra) => report(['--store', store, '--project', project, '--config-dir', config, ...extra], { cwd: join(root, 'elsewhere') });
  const json = await run('--json');
  assert.equal(json.status, 0, json.stderr);
  const rows = JSON.parse(json.stdout);
  assert.deepEqual([rows['a.md'].served, rows['a.md'].injections, rows['a.md'].followRate], [5, 3, 0.5]);
  assert.deepEqual([rows['none.md'].served, rows['none.md'].check, rows['none.md'].injections], [2, 'no check declared', 0]);
  assert.equal(rows['missing.md'].check, 'no check declared');
  assert.match(rows['silent.md'].note, /no verdict recorded/);
  assert.equal(rows['b.md'].reasons['classifier unavailable'], 1);
  assert.equal(rows['a.md'].reasons['no governed act'], 1);
  const archive = join(config, 'plugins', 'data', 'wt-rules-on-demand', 'quality');
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, 'compliance-verdicts-archive-1000-1.jsonl'), JSON.stringify({ rule: 'a.md', verdict: 'followed' }) + '\n');
  const withArchive = JSON.parse((await run('--json')).stdout);
  assert.equal(withArchive['a.md'].injections, 4);
  assert.match((await run()).stdout, /^none\.md\t2\tno check declared\t/m);
  const extra = join(root, 'extra');
  await mkdir(extra);
  await writeFile(join(extra, 'broken.md'), rule('check').replace("check: 'agent-model'", "check: 'unsupported'"));
  await writeFile(join(extra, 'custom.md'), rule('check'));
  await writeFile(store, JSON.stringify({ served: { 'broken.md': { count: 1 }, 'custom.md': { count: 1 } } }));
  const overridden = JSON.parse((await run('--rules-dir', extra, '--json')).stdout);
  assert.match(overridden['broken.md'].check, /^invalid: unknown compliance check/);
  assert.equal(overridden['custom.md'].check, 'declared');
});

test('delivery join removes repeated window verdicts and notes unjudged windows', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-joined-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), store = join(root, 'store.json');
  const entry = (id) => ({ rule: 'r.md', ruleIdentity: 'user:r.md', at: '2026-01-01T00:00:00Z', deliveryId: id, deliverySeq: 10, servingSeq: 9 });
  const first = { ...entry('t-10'), verdictId: 't-12', actSeq: 12, sessionId: 's', verdict: 'followed', decidedAt: '2026-01-01T00:00:01Z' };
  const second = { ...first, verdictId: 't-13', verdict: 'not followed', actSeq: 13 };
  await writeFile(store, JSON.stringify({ served: { 'r.md': { count: 2 } }, sessions: { s: { contexts: { 0: { complianceInjected: [entry('t-10'), entry('t-11')] } } } }, 'compliance-verdicts-jsonl': [first, second].map(JSON.stringify).join('\n') }));
  const run = await report(['--store', store, '--config-dir', config, '--json'], { cwd: root });
  assert.equal(run.status, 0, run.stderr);
  const joined = JSON.parse(run.stdout)['r.md'];
  assert.equal(joined.injections, 1, 'duplicate window verdict must not increase the denominator');
  assert.equal(joined.duplicateRows, 1);
  assert.equal(joined.unjudged, 1);
  assert.match(joined.note, /1 deliveries without a verdict/);
});

test('report counts applicability labels and later rows while accepting legacy records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-applicability-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'store.json'), config = join(root, 'config');
  const rows = [
    { verdict: 'followed', applicability: 'applicable', later: false },
    { verdict: 'not followed', applicability: 'applicable', later: true, servedDeliveryId: 't-1' },
    { verdict: 'not applicable', applicability: 'not applicable', later: true, servedDeliveryId: null },
    { verdict: 'not applicable', applicability: 'no act' },
    { verdict: 'unregistered check', applicability: 'unknown' },
    { verdict: 'not applicable' },
  ].map((row, i) => ({ rule: 'r.md', verdictId: `t-${i + 2}`, sessionId: 's', ...row }));
  await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': rows.map(JSON.stringify).join('\n') }));
  const run = (...flags) => report(['--store', store, '--config-dir', config, ...flags], { cwd: root });
  const result = await run('--json');
  assert.equal(result.status, 0, result.stderr);
  const counted = JSON.parse(result.stdout)['r.md'];
  assert.deepEqual(counted.applicability, { applicable: 2, 'not applicable': 1, 'no act': 1, unknown: 2 });
  assert.equal(counted.later, 2);
  assert.equal(counted.injections, 6);
  assert.match((await run()).stdout, /applicability A\/NA\/none\/\?\tlater/);
  assert.match((await run()).stdout, /\t2\/1\/1\/2\t2\n/);
});

async function sandbox(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const servedStore = (rule, count) => JSON.stringify({ served: { [rule]: { count } } });

test('the config directory comes from --config-dir, then CLAUDE_CONFIG_DIR, then HOME or USERPROFILE, else the report refuses', async (t) => {
  const root = await sandbox(t, 'rod-report-config-');
  const store = join(root, 'store.json');
  await writeFile(store, servedStore('x.md', 1));
  // Each candidate holds x.md declaring a check named after it: the reported label names the directory that was read.
  for (const [label, config] of [['explicit', 'explicit'], ['claude', 'claude'], ['home', 'home/.claude'], ['profile', 'profile/.claude']]) {
    await mkdir(join(root, config, 'rules-on-demand'), { recursive: true });
    await writeFile(join(root, config, 'rules-on-demand', 'x.md'), `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    kind: 'check'\n    check: '${label}'\n---\nBody\n`);
  }
  const checkOf = async (args, env) => JSON.parse((await report(['--store', store, '--json', ...args], { env, cwd: root })).stdout)['x.md'].check;
  const refusal = 'HOME or USERPROFILE required to locate config directory';
  assert.equal(await checkOf([], {}).catch((error) => error.message), refusal);
  assert.equal(await checkOf([], { CLAUDE_CONFIG_DIR: '', HOME: '', USERPROFILE: '' }).catch((error) => error.message), refusal);
  assert.equal(await checkOf(['--config-dir', join(root, 'explicit')], { CLAUDE_CONFIG_DIR: join(root, 'claude') }), 'invalid: unknown compliance check explicit');
  assert.equal(await checkOf(['--config-dir', ''], { CLAUDE_CONFIG_DIR: join(root, 'claude') }), 'invalid: unknown compliance check claude', 'an empty --config-dir falls through');
  assert.equal(await checkOf([], { CLAUDE_CONFIG_DIR: join(root, 'claude'), HOME: join(root, 'home') }), 'invalid: unknown compliance check claude');
  assert.equal(await checkOf([], { CLAUDE_CONFIG_DIR: '', HOME: join(root, 'home') }), 'invalid: unknown compliance check home', 'an empty CLAUDE_CONFIG_DIR falls through');
  assert.equal(await checkOf([], { HOME: join(root, 'home'), USERPROFILE: join(root, 'profile') }), 'invalid: unknown compliance check home');
  assert.equal(await checkOf([], { USERPROFILE: join(root, 'profile') }), 'invalid: unknown compliance check profile');
  assert.equal(await checkOf([], { HOME: join(root, 'nowhere') }), 'no check declared', 'served only, no rule file found');
});

test('an unknown option is named on stderr and exits 2 before any configuration is resolved', async (t) => {
  const root = await sandbox(t, 'rod-report-unknown-');
  const result = await report(['--json', '--bogus', '--config-dir'], { env: {}, cwd: root });
  assert.deepEqual([result.exits, result.stdout, result.stderr], [[2], '', 'unknown option: --bogus\n']);
  assert.deepEqual(parseReportArgs(['--store'], '/cwd'), { storePath: '', storeArchiveDir: '', json: false, project: '/cwd', configOverride: '', overrides: [] }, 'a trailing option takes an empty value');
  assert.deepEqual(parseReportArgs(['--rules-dir', 'a', '--rules-dir', '--json'], '/cwd').overrides, ['a', '--json'], 'the next token is the value, even a flag');
  assert.equal(parseReportArgs(['json'], '/cwd').unknown, 'json');
  assert.equal(parseReportArgs(['--json='], '/cwd').unknown, '--json=');
});

test('without --project the working directory\'s rules are read; without --store the newest plugin store is used', async (t) => {
  const root = await sandbox(t, 'rod-report-defaults-');
  const config = join(root, 'config'), stores = join(config, 'plugins', 'store'), cwd = join(root, 'cwd');
  await mkdir(stores, { recursive: true });
  await mkdir(join(cwd, '.claude', 'rules-on-demand'), { recursive: true });
  await writeFile(join(cwd, '.claude', 'rules-on-demand', 'local.md'), `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    kind: 'check'\n    check: 'agent-model'\n---\nBody\n`);
  await writeFile(join(stores, 'wt-rules-on-demand_old.json'), servedStore('local.md', 1));
  await writeFile(join(stores, 'wt-rules-on-demand-new.json'), servedStore('local.md', 7));
  await writeFile(join(stores, 'other-plugin.json'), servedStore('local.md', 99));
  await utimes(join(stores, 'wt-rules-on-demand_old.json'), new Date(1_000_000), new Date(1_000_000));
  await utimes(join(stores, 'wt-rules-on-demand-new.json'), new Date(2_000_000), new Date(2_000_000));
  await utimes(join(stores, 'other-plugin.json'), new Date(3_000_000), new Date(3_000_000));
  const row = JSON.parse((await report(['--config-dir', config, '--json'], { cwd })).stdout)['local.md'];
  assert.deepEqual([row.served, row.check, row.note], [7, 'declared', 'served, but no verdict recorded']);
  const empty = join(root, 'empty');
  await mkdir(join(empty, 'plugins', 'store'), { recursive: true });
  await assert.rejects(report(['--config-dir', empty, '--json'], { cwd }), { message: `no wt-rules-on-demand store found under ${join(empty, 'plugins', 'store')}` });
});

test('a store that is not JSON is read as verdict rows', async (t) => {
  const root = await sandbox(t, 'rod-report-rows-');
  const store = join(root, 'rows.jsonl');
  await writeFile(store, [{ rule: 'r.md', verdict: 'followed' }, { rule: 'r.md', verdict: 'not followed', reason: 'late' }].map((row) => JSON.stringify(row)).join('\n'));
  const row = JSON.parse((await report(['--store', store, '--config-dir', join(root, 'config'), '--json'], { cwd: root })).stdout)['r.md'];
  assert.deepEqual([row.injections, row.followed, row['not followed'], row.followRate, row.reasons], [2, 1, 1, 0.5, { late: 1 }]);
});
