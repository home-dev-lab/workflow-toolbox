// These cases inspect shipped files or real process defaults; those dependencies are their purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ledger, migrateRule, qualityDataDir } from '../scripts/rule-lifecycle-lib.mjs';
import { scriptHost } from '../scripts/script-host.mjs';
import { launchQuality } from '../scripts/launch-quality.mjs';
import { qualityCheck } from '../scripts/quality-check.mjs';

test('every host capability in the hook import tree is directly called', async () => {
  const seen = new Set();
  const visit = async (url) => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const source = await readFile(url, 'utf8');
    for (const match of source.matchAll(/\$\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*/g)) {
      if (match[0] === '$.plugin.root') continue;
      assert.match(source.slice(match.index + match[0].length), /^\s*\(/, `${fileURLToPath(url)}: ${match[0]} must be directly called`);
    }
    for (const match of source.matchAll(/^import .* from ['"](\.[^'"]+)['"]/gm)) await visit(new URL(match[1], url));
  };
  await visit(new URL('../hooks/hooks.js', import.meta.url));
  assert.ok(seen.size >= 4);
});


test('plugin data accepts a symlink resolving to its own root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-own-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, 'alias');
  await symlink(fileURLToPath(new URL('..', import.meta.url)), alias);
  assert.equal(qualityDataDir(join(root, 'config'), { CLAUDE_PLUGIN_ROOT: alias, CLAUDE_PLUGIN_DATA: join(root, 'data') }), join(root, 'data/quality'));
});

test('ledger default clock stamps a real instant', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-ledger-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude'));
  await ledger(root, { action: 'fixture' });
  const entry = JSON.parse(await readFile(join(root, '.claude/rules-on-demand-ledger.jsonl'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(entry.time)) && entry.time > '2026-01-01T00:00:00.000Z');
});

test('unregistered script host exposes real process defaults and a running clock', async () => {
  const host = scriptHost('fixture:unregistered');
  assert.equal(host.argv(), process.argv);
  assert.equal(host.cwd(), process.cwd());
  assert.equal(host.env(), process.env);
  assert.equal(host.stdin(), process.stdin);
  assert.equal(host.execPath(), process.execPath);
  assert.equal(host.platform(), process.platform);
  assert.ok(host.now().toISOString() > '2026-01-01T00:00:00.000Z');
});

test('default lifecycle owner records the real process and clock', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-lock-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  let owner;
  const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'fixture' } };
  await migrateRule(root, 'sample.md', spec, {}, { configDir: join(root, 'config'), io: {
    appendLedger: async () => { owner = JSON.parse(await readFile(join(root, '.claude/rules-on-demand.lock'), 'utf8')); },
  } });
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.hostname, hostname());
  assert.ok(owner.startedAt > Date.parse('2026-01-01T00:00:00.000Z'));
});

// Each child checks one real process default without mutating the test runner's globals.
function defaultHostChild(root, body) {
  const url = new URL('../scripts/script-host.mjs', import.meta.url).href;
  return spawnSync(process.execPath, ['--input-type=module', '-e',
    `import assert from 'node:assert/strict'; const {scriptHost}=await import(${JSON.stringify(url)}); const host=scriptHost('unregistered'); ${body}`],
  { cwd: root, env: { FIXTURE: 'private' }, encoding: 'utf8' });
}

for (const [name, body, stdout] of [
  ['exit', `host.exit(7); throw new Error('exit returned');`, ''],
  ['setExitCode', `host.setExitCode(7); assert.equal(process.exitCode,7);`, ''],
  ['write', `host.write('fixture-output');`, 'fixture-output'],
  ['kill', `const calls=[]; process.kill=(...args)=>calls.push(args); host.kill(123,'SIGTERM'); assert.deepEqual(calls,[[123,'SIGTERM']]);`, ''],
  ['spawn', `const child=host.spawn(process.execPath,['-e',"process.stdout.write('spawn-output')"],{stdio:['ignore','pipe','pipe']}); let text=''; for await(const part of child.stdout)text+=part; assert.equal(text,'spawn-output');`, ''],
]) {
  test(`script host default ${name} forwards to the process`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'rod-host-default-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const result = defaultHostChild(root, body);
    assert.deepEqual([result.status, result.stdout, result.stderr], [name === 'exit' || name === 'setExitCode' ? 7 : 0, stdout, '']);
  });
}

test('default lifecycle pid probe keeps the live process owner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-probe-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  const path = join(root, '.claude/rules-on-demand.lock');
  await writeFile(path, JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: 0 }));
  let waits = 0;
  const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'fixture' } };
  await assert.rejects(migrateRule(root, 'sample.md', spec, {}, { configDir: join(root, 'config'),
    io: { lock: { wait: async () => { waits++; } } } }), /lifecycle lock held/);
  assert.equal(waits, 99, 'live default probe must retry without reclaiming');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, process.pid);
});

test('default lifecycle pause schedules exactly twenty milliseconds', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-pause-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await writeFile(join(root, '.claude/rules-on-demand.lock'), '{}');
  const url = new URL('../scripts/rule-lifecycle-lib.mjs', import.meta.url).href;
  const code = `import assert from 'node:assert/strict'; const {migrateRule}=await import(${JSON.stringify(url)});
    const delays=[]; globalThis.setTimeout=(_done,ms)=>{delays.push(ms);throw new Error('bounded pause');};
    await assert.rejects(migrateRule(${JSON.stringify(root)},'sample.md',{}, {},{configDir:${JSON.stringify(join(root, 'config'))}}),/bounded pause/);
    assert.deepEqual(delays,[20]);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: {}, encoding: 'utf8' });
  assert.deepEqual([result.status, result.stderr], [0, '']);
});

test('session-start command defaults read stdin and write the inactive notice', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-start-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../hooks/session-start.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, 'config') }, input: '{}', encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /inactive: Function Hooks require/);
});

test('launch failure without clock uses the real timestamp default', async () => {
  let calls = 0, report;
  await launchQuality({ spawn: () => {
    if (++calls === 2) throw new Error('fixture unavailable');
    return { pid: 123, on() {}, unref() {} };
  }, executable: 'node', args: [], watchdogArgs: () => [], env: {}, latestPath: 'unused', kill() {},
  publish: async (_path, value) => { report = value; } });
  assert.ok(Number.isFinite(Date.parse(report.finishedAt)) && report.finishedAt > '2026-01-01T00:00:00.000Z');
});

test('quality failure without clock uses the real timestamp default', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-quality-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'projects'), dataDir = join(root, 'quality');
  await mkdir(projects);
  await assert.rejects(qualityCheck({ configDirs: [root], projectsDirs: [projects], project: root, dataDir }), /0 transcript files read/);
  const report = JSON.parse(await readFile(join(dataDir, 'latest.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(report.finishedAt)) && report.finishedAt > '2026-01-01T00:00:00.000Z');
});

test('watchdog command defaults wire argv and POSIX group cleanup', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX command wiring'); return; }
  const root = await mkdtemp(join(tmpdir(), 'rod-watchdog-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const latest = join(root, 'latest.json');
  await writeFile(latest, JSON.stringify({ ok: true, finishedAt: '2099-01-01T00:00:00.000Z' }));
  const url = new URL('../scripts/quality-watchdog.mjs', import.meta.url).href;
  // The real entry receives argv; doubles remove waiting and signals, preserving command exit/output wiring.
  const code = `const calls=[]; process.argv=['node','watchdog','123',${JSON.stringify(latest)},'0'];
    let ticks=0; globalThis.setTimeout=(done)=>{if(++ticks>4)throw new Error('watchdog did not settle after four sleeps');done();};
    process.kill=(pid,signal)=>{calls.push([pid,signal]);if(signal===0)throw new Error('gone');};
    process.exit=(code)=>{if(code!==0)throw new Error('watchdog exit must be zero');throw new Error('STOP');};
    try {await import(${JSON.stringify(url)});}catch(error){if(error.message!=='STOP')throw error;console.log(JSON.stringify(calls));}`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, 'config') },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[123, 0], [-123, 'SIGKILL']]);
});
