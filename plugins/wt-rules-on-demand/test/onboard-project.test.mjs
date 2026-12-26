import './memory-host.mjs';
import { beforeEach, test } from 'node:test';
import { onboard, followed as runFollowed, engine, concurrencyCase } from './onboard-project.test-helpers.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { cleanEnv } from './clean-env.mjs';
import { register, resetForSelftest } from '../hooks/hooks.js';
import { addFollowed } from '../scripts/followed-projects.mjs';

// Another instant than the one the commands' host carries, so a command that bypasses its host still shows.
beforeEach((t) => t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 5, 1) }));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'onboard-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const out = join(root, 'out');
  const config = join(root, 'config');
  const transcripts = join(root, 'transcripts');
  await mkdir(join(project, '.claude', 'rules', 'nested'), { recursive: true });
  await mkdir(transcripts);
  await writeFile(join(project, '.claude', 'rules', 'nested', 'alpha.md'), 'Do the thing.\n');
  await writeFile(join(transcripts, 'session.jsonl'), [
    JSON.stringify({ type: 'user', message: { content: 'deploy now' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } }] } }),
  ].join('\n'));
  const env = cleanEnv({ HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config,
    WT_ROD_TEST_MANAGED_SETTINGS: join(root, 'absent-policy.json') });
  const state = { root, project, out, config, env };
  const run = (command, extra = [], host = {}) => onboard(command, extra, state, host);
  const item = join(out, 'items', 'nested__alpha');
  const proposal = async (triggers = [{ kind: 'prompt', regex: 'deploy' }], decision = 'whole') => {
    await writeFile(join(item, 'decision.json'), JSON.stringify({ decision }));
    await writeFile(join(item, 'spec.json'), JSON.stringify({ 'on-demand': { triggers }, compliance: { kind: 'none', reason: 'manual' } }));
    if (decision === 'split') {
      await writeFile(join(item, 'core.md'), 'Do the thing.\n');
      await writeFile(join(item, 'at-act.md'), 'Act only on deploy.\n');
    }
  };
  return { root, project, out, config, transcripts, env, run, item, proposal };
}
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
async function snapshot(root) {
  const result = {};
  async function visit(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await visit(join(dir, entry.name), `${rel}/`);
      else if (entry.isSymbolicLink()) result[rel] = `link:${await readlink(join(dir, entry.name))}`;
      else result[rel] = createHash('sha256').update(await readFile(join(dir, entry.name))).digest('hex');
    }
  }
  await visit(root);
  return result;
}
const expectOk = (result) => assert.equal(result.status, 0, result.stderr || result.stdout);
const withoutVerdict = (files) => Object.fromEntries(Object.entries(files).filter(([path]) =>
  path !== '.claude/rules-on-demand-verdicts.json' && path !== '.claude/rules-on-demand-verdicts.json.lock'));

test('out inside project is refused before any write', async (t) => {
  const f = await fixture(t);
  const before = await snapshot(f.project);
  const result = await f.run('propose', ['--out', join(f.project, 'proposals')]);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(await snapshot(f.project), before);
});

test('out named ..proposals inside project is refused before any write', async (t) => {
  const f = await fixture(t);
  const before = await snapshot(f.project);
  const result = await f.run('propose', ['--out', join(f.project, '..proposals')]);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(await snapshot(f.project), before);
});

test('propose preserves relative paths and marks frontmatter static', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.claude', 'rules', 'front.md'), '---\nname: front\n---\n');
  expectOk(await f.run('propose'));
  const manifest = await json(join(f.out, 'propose-manifest.json'));
  assert.equal(manifest.generatedAt, '2026-03-14T12:00:00.000Z');
  assert.equal((await json(join(f.item, 'item.json'))).rule, 'nested/alpha.md');
  assert.match((await json(join(f.out, 'items', 'front', 'decision.json'))).reason, /frontmatter/);
  await f.proposal();
  expectOk(await f.run('propose'));
  assert.equal((await json(join(f.item, 'decision.json'))).decision, 'whole');
});

test('prove identifies zero matches, invalid specs, and missing proposals', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /static: no proposal/);
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }, { kind: 'prompt', regex: 'never-match' }]);
  assert.equal((await f.run('prove', ['--transcripts', f.transcripts])).status, 1);
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /static: unproven trigger 1/);
  await f.proposal();
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /migrate/);
  await writeFile(join(f.item, 'spec.json'), '{}');
  assert.equal((await f.run('prove', ['--transcripts', f.transcripts])).status, 1);
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /static: invalid spec/);
});

test('prove refuses a spec the migrate parser would refuse (windowed compliance without window)', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal();
  // readSpec accepts these keys; the runtime rule parser that migrate applies requires window and on-close.
  await writeFile(join(f.item, 'spec.json'), JSON.stringify({ 'on-demand': { triggers: [{ kind: 'prompt', regex: 'deploy' }] },
    compliance: { kind: 'model', model: 'haiku', prompt: 'did it follow?' } }));
  assert.equal((await f.run('prove', ['--transcripts', f.transcripts])).status, 1);
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /static: invalid spec: .*window/);
});

test('report table escapes pipes and has five columns', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy|ship' }]);
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const lines = (await readFile(join(f.out, 'onboard-report.md'), 'utf8')).split('\n').filter((line) => line.startsWith('|'));
  assert.equal(lines.length, 3);
  assert.ok(lines.every((line) => (line.match(/(?<!\\)\|/g) ?? []).length === 6));
  assert.match(lines[2], /deploy\\\|ship/);
});

test('report code span round-trips backticks and pipes in trigger', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  const regex = 'deploy|ship`';
  await f.proposal([{ kind: 'prompt', regex }]);
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const row = (await readFile(join(f.out, 'onboard-report.md'), 'utf8')).split('\n').find((line) => line.startsWith('| nested/alpha.md'));
  assert.equal((row.match(/(?<!\\)\|/g) ?? []).length, 6);
  assert.ok(row.includes('`` deploy\\|ship` ``'), 'trigger needs a CommonMark code span with a longer fence');
});

test('dry apply does not touch project', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal();
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(f.project);
  expectOk(await f.run('apply'));
  assert.deepEqual(await snapshot(f.project), before);
});

test('apply and revert restore every static byte and followed registration', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(join(f.project, '.claude', 'rules'));
  expectOk(await f.run('apply', ['--confirm']));
  assert.equal((await json(join(f.config, 'rules-on-demand', 'followed-projects.json'))).length, 1);
  expectOk(await f.run('revert'));
  assert.deepEqual(await snapshot(join(f.project, '.claude', 'rules')), before);
  assert.deepEqual((await readdir(join(f.project, '.claude', 'rules-on-demand'))).filter((name) => name.endsWith('.md')), []);
  assert.deepEqual(await json(join(f.config, 'rules-on-demand', 'followed-projects.json')), []);
});

test('followed registry dedupes, preserves date, refuses malformed data, leaves no temp files', async (t) => {
  const f = await fixture(t);
  const run = (action) => runFollowed(action, f);
  expectOk(await run('remove'));
  expectOk(await run('add'));
  const path = join(f.config, 'rules-on-demand', 'followed-projects.json');
  const first = await json(path);
  expectOk(await run('add'));
  assert.deepEqual(await json(path), first);
  assert.deepEqual(await readdir(join(f.config, 'rules-on-demand')), ['followed-projects.json']);
  await writeFile(path, 'broken json');
  assert.notEqual((await run('add')).status, 0);
  assert.equal(await readFile(path, 'utf8'), 'broken json');
  assert.notEqual((await run('list')).status, 0);
  assert.match((await run('list')).stderr, /followed-projects\.json/);
});

test('followed registry refuses invalid entries without overwriting', async (t) => {
  const f = await fixture(t);
  const path = join(f.config, 'rules-on-demand', 'followed-projects.json');
  await mkdir(join(f.config, 'rules-on-demand'), { recursive: true });
  await writeFile(path, '[{}]\n');
  await assert.rejects(addFollowed(f.config, f.project), /followed-projects\.json.*index 0/);
  assert.equal(await readFile(path, 'utf8'), '[{}]\n');
});

test('eight parallel followed registrations retain all roots', async (t) => {
  const f = await fixture(t);
  const roots = Array.from({ length: 8 }, (_, index) => join(f.root, `p${index}`));
  await Promise.all(roots.map((root) => mkdir(root)));
  await Promise.all(roots.map((root) => addFollowed(f.config, root)));
  assert.deepEqual(new Set((await json(join(f.config, 'rules-on-demand', 'followed-projects.json'))).map((row) => row.root)), new Set(roots));
});

test('propose writes nothing in project; prove changes only the verdict record', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.claude', 'rules', 'unfit.md'), 'Unfit.\n');
  const before = await snapshot(f.project);
  expectOk(await f.run('propose'));
  await f.proposal();
  assert.deepEqual(await snapshot(f.project), before);
  await writeFile(join(f.out, 'items', 'unfit', 'decision.json'), JSON.stringify({ decision: 'static', reason: 'unfit' }));
  assert.equal((await f.run('prove', ['--transcripts', f.transcripts])).status, 1);
  assert.ok((await snapshot(f.project))['.claude/rules-on-demand-verdicts.json']);
  assert.deepEqual(withoutVerdict(await snapshot(f.project)), before);
});

test('prove stages symlinked rules without changing any project bytes', async (t) => {
  const f = await fixture(t);
  const rules = join(f.project, '.claude', 'rules');
  const sibling = join(f.project, '.claude', 'stored-rules');
  await rename(rules, sibling);
  await symlink(sibling, rules);
  await writeFile(join(sibling, 'unfit.md'), 'Unfit.\n');
  const before = await snapshot(f.project);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  await writeFile(join(f.out, 'items', 'unfit', 'decision.json'), JSON.stringify({ decision: 'static', reason: 'unfit' }));
  assert.equal((await f.run('prove', ['--transcripts', f.transcripts])).status, 1);
  assert.ok((await snapshot(f.project))['.claude/rules-on-demand-verdicts.json']);
  assert.deepEqual(withoutVerdict(await snapshot(f.project)), before);
  assert.equal((await json(join(f.out, 'onboard-report.json'))).counts.proven, 1);
});

test('failed apply re-proof restores split source and continues without registering', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(join(f.project, '.claude', 'rules'));
  await rm(join(f.transcripts, 'session.jsonl'));
  assert.equal((await f.run('apply', ['--confirm'])).status, 1);
  assert.deepEqual(await snapshot(join(f.project, '.claude', 'rules')), before);
  assert.match((await readFile(join(f.out, 'onboard-report.md'), 'utf8')), /static: apply failed/);
});

test('apply preserves source bytes when a write truncates then throws', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const source = join(f.project, '.claude', 'rules', 'nested', 'alpha.md');
  const before = await readFile(source);
  const env = { ...f.env, WT_ROD_ONBOARD_FAIL_WRITE: '1' };
  const result = await onboard('apply', ['--confirm'], { ...f, env });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(await readFile(source), before);
});

test('apply restores the split source when the revert of a failed bookkeeping step rejects', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  await writeFile(join(f.item, 'core.md'), 'Core only.\n');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(join(f.project, '.claude', 'rules'));
  const child = async (...args) => {
    if (args[0] === 'revert') throw new Error('revert child lost');
    const result = await engine(args, f);
    // A directory in the place of applied.json makes the bookkeeping write fail after the migration.
    if (args[0] === 'migrate') await mkdir(join(f.out, 'applied.json'));
    return result;
  };
  const result = await f.run('apply', ['--confirm'], { child });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(await snapshot(join(f.project, '.claude', 'rules')), before);
  assert.match(await readFile(join(f.out, 'onboard-report.md'), 'utf8'), /apply failed: EISDIR.*; revert failed: revert child lost/);
});

test('hook public entry ignores registry json during rule loading', async (t) => {
  const f = await fixture(t);
  expectOk(await runFollowed('add', f));
  resetForSelftest();
  const handlers = new Map();
  register((name, handler) => handlers.set(name, handler), { enabled: true });
  let reads = 0;
  const $ = {
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: f.config, HOME: f.root })[name] },
    fs: {
      list: async (dir) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' })),
      stat: async (path) => ({ kind: 'file', realPath: path, size: (await readFile(path)).length }),
      read: async (path) => { reads++; return readFile(path, 'utf8'); },
    },
    ui: { log: async () => {} },
    store: { get: async () => null, set: async () => {} },
    session: { id: async () => 'registry-test', messages: async () => [] },
  };
  await handlers.get('tool.call')($, { tool: 'Agent', cwd: f.project }, async () => ({}));
  assert.equal(reads, 0);
});

test('revert survives a rule already reverted by an external process', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(join(f.project, '.claude', 'rules'));
  expectOk(await f.run('apply', ['--confirm']));
  const applied = await json(join(f.out, 'applied.json'));
  const entry = applied[0];
  const rollback = await engine(['revert', entry.subject, '--project', f.project], f);
  assert.equal(rollback.status, 0, rollback.stderr);
  const result = await f.run('revert');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already reverted: nested\/alpha\.md/);
  assert.deepEqual(await snapshot(join(f.project, '.claude', 'rules')), before);
  assert.deepEqual(await json(join(f.out, 'applied.json')), []);
  assert.deepEqual(await json(join(f.config, 'rules-on-demand', 'followed-projects.json')), []);
});

test('revert survives a WHOLE rule already reverted by an external process', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'whole');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  const before = await snapshot(join(f.project, '.claude', 'rules'));
  expectOk(await f.run('apply', ['--confirm']));
  const applied = await json(join(f.out, 'applied.json'));
  const entry = applied[0];
  const rollback = await engine(['revert', entry.subject, '--project', f.project], f);
  assert.equal(rollback.status, 0, rollback.stderr);
  const result = await f.run('revert');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already reverted: nested\/alpha\.md/);
  assert.deepEqual(await snapshot(join(f.project, '.claude', 'rules')), before);
  assert.deepEqual(await json(join(f.out, 'applied.json')), []);
  assert.deepEqual(await json(join(f.config, 'rules-on-demand', 'followed-projects.json')), []);
});

test('revert reports a genuinely broken entry as failed when both copies are gone', async (t) => {
  const f = await fixture(t);
  expectOk(await f.run('propose'));
  await f.proposal([{ kind: 'prompt', regex: 'deploy' }], 'split');
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  expectOk(await f.run('apply', ['--confirm']));
  const applied = await json(join(f.out, 'applied.json'));
  const entry = applied[0];
  const rollback = await engine(['revert', entry.subject, '--project', f.project], f);
  assert.equal(rollback.status, 0, rollback.stderr);
  // Simulate total destruction: the restored static copy is also gone (both absent).
  await rm(join(f.project, '.claude', 'rules', entry.subject), { force: true });
  const result = await f.run('revert');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot confirm the rule's state/);
  assert.deepEqual(await json(join(f.out, 'applied.json')), applied);
});

// Two whole rules, proven and ready to apply; the manifest order is alpha, then beta.
async function twoProvenRules(t) {
  const f = await fixture(t);
  await writeFile(join(f.project, '.claude', 'rules', 'nested', 'beta.md'), 'Do the other thing.\n');
  expectOk(await f.run('propose'));
  await f.proposal();
  for (const name of ['decision.json', 'spec.json']) {
    await writeFile(join(f.out, 'items', 'nested__beta', name), await readFile(join(f.item, name)));
  }
  expectOk(await f.run('prove', ['--transcripts', f.transcripts]));
  return f;
}

test('apply goes on after a failed row and then records no verdict', async (t) => {
  const f = await twoProvenRules(t);
  const verdicts = '.claude/rules-on-demand-verdicts.json';
  const before = await snapshot(f.project);
  const migrated = [];
  const child = async (...args) => {
    if (args[0] === 'migrate') migrated.push(args[1]);
    return args[0] === 'migrate' && args[1] === 'nested/alpha.md'
      ? { status: 1, stdout: '', stderr: 'alpha refused\n' }
      : engine(args, f);
  };
  const result = await f.run('apply', ['--confirm'], { child });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(migrated, ['nested/alpha.md', 'nested/beta.md']);
  assert.deepEqual((await json(join(f.out, 'applied.json'))).map((entry) => entry.rule), ['nested/beta.md']);
  const after = await snapshot(f.project);
  assert.equal(after['.claude/rules/nested/alpha.md'], before['.claude/rules/nested/alpha.md']);
  assert.equal(after[verdicts], before[verdicts]);
  assert.match(await readFile(join(f.out, 'onboard-report.md'), 'utf8'), /static: apply failed: alpha refused/);
});

test('revert goes in reverse order and keeps an entry whose child failed', async (t) => {
  const f = await twoProvenRules(t);
  const rules = join(f.project, '.claude', 'rules');
  const before = await snapshot(rules);
  expectOk(await f.run('apply', ['--confirm']));
  const applied = await snapshot(rules);
  const calls = [];
  const child = async (...args) => {
    calls.push(args[1]);
    return args[1] === 'nested/beta.md' ? { status: 1, stdout: '', stderr: 'beta refused\n' } : engine(args, f);
  };
  const result = await f.run('revert', [], { child });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /beta refused/);
  assert.deepEqual(calls, ['nested/beta.md', 'nested/alpha.md']);
  assert.deepEqual((await json(join(f.out, 'applied.json'))).map((entry) => entry.rule), ['nested/beta.md']);
  const after = await snapshot(rules);
  assert.equal(after['nested/alpha.md'], before['nested/alpha.md']);
  assert.equal(after['nested/beta.md'], applied['nested/beta.md']);
});

test('--concurrency actually pools prove() children, not sequential', async (t) => {
  return concurrencyCase(t, fixture, expectOk);
});
