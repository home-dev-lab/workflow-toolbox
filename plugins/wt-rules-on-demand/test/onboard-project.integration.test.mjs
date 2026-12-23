import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './clean-env.mjs';

// Integration on purpose: only a real Node start resolves a linked entry path to its physical module URL.
test('the command runs through a symlinked plugin path: usage text and exit 2', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'onboard-linked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const linked = join(root, 'plugin');
  await symlink(fileURLToPath(new URL('..', import.meta.url)), linked, process.platform === 'win32' ? 'junction' : 'dir');
  const result = spawnSync(process.execPath, [join(linked, 'scripts', 'onboard-project.mjs')],
    { encoding: 'utf8', env: cleanEnv({ HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config') }) });
  assert.match(result.stderr, /usage: onboard-project\.mjs propose/);
  assert.equal(result.status, 2);
});

async function realProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'onboard-command-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), out = join(root, 'out'), config = join(root, 'config'), transcripts = join(root, 'transcripts');
  await mkdir(join(project, '.claude', 'rules'), { recursive: true });
  await mkdir(transcripts);
  for (const name of ['one', 'two']) await writeFile(join(project, '.claude', 'rules', `${name}.md`), `Rule ${name}.\n`);
  const env = cleanEnv({ HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config });
  const launch = (script, args, extra = {}) => spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${script}.mjs`, import.meta.url)), ...args],
    { encoding: 'utf8', cwd: root, env: { ...env, ...extra } });
  return { root, project, out, config, transcripts, launch };
}

// A stand-in for rules.mjs, selected through WT_ROD_ONBOARD_ENGINE. The first two proofs end only once both have
// started, so they pass only when the command really runs them at the same time; the bound is reached only on failure.
const engineSource = `
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const [command, subject, ...rest] = process.argv.slice(2);
const option = (name) => rest[rest.indexOf(name) + 1];
const log = process.env.ENGINE_LOG;
await appendFile(log, command + ' ' + subject + '\\n');
if (command === 'prove-triggers') {
  const started = async () => (await readFile(log, 'utf8')).split('\\n').filter((line) => line.startsWith(command)).length;
  for (let tries = 0; await started() < 2; tries++) {
    if (tries === 600) { console.error('no second proof was started'); process.exit(1); }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const body = await readFile(join(option('--project'), '.claude', 'rules', subject));
  await writeFile(option('--output'), JSON.stringify({ inspected: 1, bodyHash: createHash('sha256').update(body).digest('hex'),
    byTrigger: [{ trigger: { kind: 'prompt', regex: 'x' }, matches: 1 }] }));
}
`;

test('the onboard-project command runs as a real process and starts the engine named by its override', async (t) => {
  const f = await realProject(t);
  const engine = join(f.root, 'engine.mjs'), log = join(f.root, 'engine.log');
  await writeFile(engine, engineSource);
  const run = (command, ...args) => {
    const result = f.launch('onboard-project', [command, '--project', f.project, '--out', f.out, '--config-dir', f.config, ...args],
      { WT_ROD_ONBOARD_ENGINE: engine, ENGINE_LOG: log });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  assert.equal(run('propose'), 'proposed 2 rules\n');
  for (const name of ['one', 'two']) {
    await writeFile(join(f.out, 'items', name, 'decision.json'), JSON.stringify({ decision: 'whole' }));
    await writeFile(join(f.out, 'items', name, 'spec.json'), JSON.stringify({ 'on-demand': { triggers: [{ kind: 'prompt', regex: 'x' }] }, compliance: { kind: 'none', reason: 'manual' } }));
  }
  assert.match(run('prove', '--transcripts', f.transcripts, '--concurrency', '2'), /^proven 2, static 0 /);
  assert.equal(run('apply', '--confirm'), 'applied 2, failed none\n');
  const calls = (await readFile(log, 'utf8')).trimEnd().split('\n');
  assert.deepEqual(calls.slice(0, 2).sort(), ['prove-triggers one.md', 'prove-triggers two.md']);
  assert.deepEqual(calls.slice(2), ['prove-triggers one.md', 'migrate one.md', 'prove-triggers two.md', 'migrate two.md']);
});

test('the followed-projects command runs as a real process: add, list and a usage error', async (t) => {
  const f = await realProject(t);
  const run = (...args) => f.launch('followed-projects', args);
  const added = run('add', '--project', f.project);
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(JSON.parse(added.stdout).map((row) => row.root), [f.project]);
  assert.equal(await readFile(join(f.config, 'rules-on-demand', 'followed-projects.json'), 'utf8'), added.stdout);
  assert.equal(run('list').stdout, added.stdout);
  const usage = run('add');
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /usage: followed-projects\.mjs/);
});
