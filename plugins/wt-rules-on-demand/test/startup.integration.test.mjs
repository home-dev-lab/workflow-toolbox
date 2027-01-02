// Integration: the real daily CLI with its rollback-check child processes, and the real SessionStart and watchdog entries (stdin, process.cwd, the real clock, a detached spawn), are what these cases check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanEnv } from './clean-env.mjs';

const script = fileURLToPath(new URL('../hooks/session-start.mjs', import.meta.url));
const sample = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'sample'\n---\nSample\n`;

test('fix1 daily text names restoration failures and loaded-without-serve attention', async (t) => {
  const s = await scope(t);
  const { migrateRule } = await import('../scripts/rule-lifecycle-lib.mjs');
  await mkdir(join(s.config, 'rules'));
  await writeFile(join(s.config, 'rules/sample.md'), 'Keep this instruction available.\n');
  await migrateRule(s.config, 'sample.md', { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'Delivery-only fixture' } }, {}, { scope: 'user' });
  const ledger = join(s.config, 'rules-on-demand-ledger.jsonl'), migration = JSON.parse((await readFile(ledger, 'utf8')).trim());
  migration.time = '2020-01-01T00:00:00.000Z';
  await writeFile(ledger, JSON.stringify(migration) + '\n');
  await writeFile(join(s.config, 'rules/sample.md'), 'conflicting static body');
  const daily = fileURLToPath(new URL('../scripts/daily-rollback.mjs', import.meta.url));
  const args = [daily, '--config-dir', s.config, '--apply', '--serve-window-hours', '0'];
  let run = spawnSync(process.execPath, args, { encoding: 'utf8', env: cleanEnv() });
  assert.match(run.stdout + run.stderr, /sample\.md.*revert failed/, 'daily text must name the restoration failure');
  await rm(join(s.config, 'rules/sample.md'));
  await mkdir(join(s.config, 'plugins/store'), { recursive: true });
  const loadedAt = '2020-01-02T00:00:00.000Z';
  const row = { loadedAt, reportedAt: loadedAt, generations: { [migration.generation]: { loadedAt } } };
  row.writers = { 'fixture-run': { ...row, profile: s.config } };
  await writeFile(join(s.config, 'plugins/store/wt-rules-on-demand_test.json'), JSON.stringify({ identityActivity: { [`user:${join(s.config, 'rules-on-demand')}:sample.md`]: row } }));
  run = spawnSync(process.execPath, args, { encoding: 'utf8', env: cleanEnv() });
  assert.match(run.stdout + run.stderr, /sample\.md.*loaded but never served/, 'daily text must name loaded-but-unserved attention');
});

test('fix3 default applying daily CLI reports restoration once and startup keeps its notification', async (t) => {
  const s = await scope(t), { migrateRule } = await import('../scripts/rule-lifecycle-lib.mjs');
  await mkdir(join(s.config, 'rules'));
  await writeFile(join(s.config, 'rules/sample.md'), 'Keep this instruction available.\n');
  await migrateRule(s.config, 'sample.md', { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'Delivery-only fixture' } }, {}, { scope: 'user' });
  await dateMigration(s.config, '2020-01-01T00:00:00.000Z');
  const daily = fileURLToPath(new URL('../scripts/daily-rollback.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [daily, '--config-dir', s.config, '--project', s.project, '--apply', '--serve-window-hours', '0'], { encoding: 'utf8', env: cleanEnv({ CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '0' }) });
  assert.equal(run.error, undefined);
  assert.match(run.stdout, /user sample\.md: reverted: no observed load or serve/, 'default daily CLI must report a successful restoration with hooks disabled');
  assert.equal(run.stdout.match(/sample\.md/g)?.length, 1);
  assert.equal(await readFile(join(s.config, 'rules/sample.md'), 'utf8'), 'Keep this instruction available.\n');
  const startup = start(s);
  assert.match(startup.stdout, /1 recorded revert notification\(s\); latest user sample.md/);
  assert.equal(startup.stdout.match(/sample\.md/g)?.length, 1, 'startup must show the restored rule only in its unchanged notification');
});

// The daily CLI runs in another process and compares its clock with the migration time: a clock that steps back
// between the two would hide the rule (seen on a Windows laptop, 1.5 s). An old date leaves no such gap.
async function dateMigration(config, time) {
  const ledger = join(config, 'rules-on-demand-ledger.jsonl');
  const migration = JSON.parse((await readFile(ledger, 'utf8')).trim());
  await writeFile(ledger, JSON.stringify({ ...migration, time }) + '\n');
}

async function scope(t) {
  // Physical root: the engine stamps physical paths, and macOS and Windows temp paths are not their own real path.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rod-start-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const project = join(root, 'project');
  await mkdir(join(project, '.claude/rules-on-demand'), { recursive: true });
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  return { root, config, project };
}
function start({ config, project }, env = {}, source = 'startup') {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8', input: JSON.stringify({ source, cwd: project }),
    env: cleanEnv({ CLAUDE_CONFIG_DIR: config, WT_ROD_QUALITY_SPAWN: '0', CLAUDE_PLUGIN_OPTION_ENABLED: 'false', CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1', ...env }),
  });
}

// The entry's own surfaces: an event without cwd resolves from the process working directory, the real clock dates the
// report (a 2020 report is stale), and the disabled engine exits 0 with the unserved line.
test('the SessionStart entry reads stdin, its working directory and the real clock', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.project, '.claude/rules-on-demand/sample.md'), sample);
  const disabled = spawnSync(process.execPath, [script], { encoding: 'utf8', input: '{}', cwd: s.project,
    env: cleanEnv({ CLAUDE_CONFIG_DIR: s.config, WT_ROD_QUALITY_SPAWN: '0', CLAUDE_PLUGIN_OPTION_ENABLED: 'false', CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' }) });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stdout, 'wt-rules-on-demand: engine disabled; 1 on-demand rules are neither static nor served. Enable wt-rules-on-demand userConfig enabled=true.\n');
  const data = join(s.config, 'plugins/data/wt-rules-on-demand/quality');
  await mkdir(data, { recursive: true });
  await writeFile(join(data, `run-started-${new Date().toISOString().slice(0, 10)}`), 'started');
  await writeFile(join(data, 'latest.json'), JSON.stringify({ ok: true, finishedAt: '2020-01-01T00:00:00.000Z' }));
  const enabled = start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: 'true' });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(enabled.stdout, `rules-on-demand quality: last successful check 2020-01-01T00:00:00.000Z; stale or failed; ${join(data, 'latest.json')}\n`);
  const broken = spawnSync(process.execPath, [script], { encoding: 'utf8', input: '{not json', env: cleanEnv({ CLAUDE_CONFIG_DIR: s.config }) });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /SyntaxError/);
});

test('startup publishes failure when its daily child cannot run', async (t) => {
  const s = await scope(t);
  await writeFile(join(s.config, 'rules-on-demand/sample.md'), sample);
  const run = start(s, { CLAUDE_PLUGIN_OPTION_ENABLED: '1', WT_ROD_QUALITY_SPAWN: '1', WT_ROD_QUALITY_SCRIPT: join(s.root, 'missing-script.mjs') });
  assert.equal(run.status, 0, run.stderr);
  const path = join(s.config, 'plugins/data/wt-rules-on-demand/quality/latest.json');
  let report;
  for (let i = 0; i < 30; i++) {
    report = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
    if (report?.ok === false) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(report?.ok, false);
  assert.match(report.error, /child exited without publishing|spawn:/);
});

test('a launch without a clock dates its spawn failure by the real clock', async () => {
  const { launchQuality } = await import('../scripts/launch-quality.mjs');
  const reports = [], kills = [];
  let calls = 0;
  const spawn = () => {
    calls += 1;
    if (calls === 2) { throw new Error('unavailable'); }
    return { pid: 123, on: () => {}, unref: () => {} };
  };
  const before = Date.now();
  await launchQuality({ spawn, executable: 'node', args: [], watchdogArgs: () => [], env: {}, latestPath: 'latest.json',
    kill: (pid) => kills.push(pid), publish: publishTo(reports) });
  const after = Date.now();
  assert.deepEqual(kills, [123]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].ok, false);
  assert.equal(reports[0].error, 'watchdog spawn: unavailable');
  const dated = Date.parse(reports[0].finishedAt);
  assert.ok(dated >= before && dated <= after, `finishedAt ${reports[0].finishedAt} lies outside the launch`);
});
import { publishTo } from './report-stand-ins.mjs';
