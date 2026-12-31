import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runDeepCli } from '../src/deep/cli.js';
import { createHandleStore } from '../src/deep/handle.js';

// Every command runs in-process: the state root is a private temporary directory, the spawner and
// the run timers are recorded doubles, the clock advances by hand. bin/deep.mjs's real wiring has
// its own smoke in deep-cli.integration.test.js.
const NODE = '/fixture/bin/node';
const SCRIPT = '/fixture/plugin/bin/deep.mjs';

function recordingSpawner(calls) {
  return (command, args, options) => {
    const child = { pid: 4_100 + calls.length, listeners: {}, unrefs: 0 };
    child.once = (event, callback) => { child.listeners[event] = callback; };
    child.unref = () => { child.unrefs += 1; };
    calls.push({ command, args, options, child });
    return child;
  };
}

function recordingTimers(timers) {
  return {
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout: () => {},
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'deep-cli-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'deep-search');
  await mkdir(directory);
  const f = { root, directory, env: { XDG_STATE_HOME: root }, clock: 1_000, spawns: [], timers: [], fetches: [], cwd: root };
  f.fetch = async (url, init) => { f.fetches.push({ url, init }); return f.answer(url, init); };
  f.run = (...args) => runIn(f, args);
  f.write = (record) => writeFile(join(directory, `${record.handle}.json`), JSON.stringify(record));
  f.read = async (handle) => JSON.parse(await readFile(join(directory, `${handle}.json`), 'utf8'));
  return f;
}

async function runIn(f, args) {
  const output = { stdout: '', stderr: '' };
  const now = () => f.clock;
  const status = await runDeepCli(args, {
    env: f.env,
    store: createHandleStore({ env: f.env, now, randomUUID: () => `0000-${f.spawns.length}-${f.clock}` }),
    spawn: recordingSpawner(f.spawns),
    opencodeTimers: recordingTimers(f.timers),
    fetch: f.fetch,
    now,
    cwd: () => f.cwd,
    execPath: NODE,
    scriptPath: SCRIPT,
    stdout: outputWriter(output, 'stdout'),
    stderr: outputWriter(output, 'stderr'),
  });
  return { status: status ?? 0, ...output };
}

// Windows finds a command by its extension, as the npm shim is installed there; other hosts find the bare name.
const COMMAND = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';

async function opencodeOnPath(f) {
  const opencode = join(f.directory, COMMAND);
  f.env.PATHEXT = '.cmd';
  await writeFile(opencode, '#!/bin/sh\nexit 0\n');
  await chmod(opencode, 0o755);
  return opencode;
}

test('CLI rejects an unknown mode with a sentence naming it', async (t) => {
  const f = await fixture(t);
  const result = await f.run('start', '--mode', 'automatic', '--question', 'question');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown deep-search mode: automatic/);
});

test('CLI rejects a missing question with a sentence naming it', async (t) => {
  const f = await fixture(t);
  const result = await f.run('start', '--mode', 'deep');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing deep-search question/);
});

test('CLI refuses immediately without a deep provider and emits no handle', async (t) => {
  const f = await fixture(t);
  f.env.PATH = f.directory;
  const result = await f.run('start', '--mode', 'deep-lite', '--question', 'question');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /set EXA_API_KEY/i);
  assert.match(result.stderr, /install opencode/i);
  assert.match(result.stderr, /ordinary web search still works/i);
  assert.deepEqual(f.spawns, [], 'no worker was scheduled');
});

test('CLI starts without an Exa key when opencode is resolvable', async (t) => {
  const f = await fixture(t);
  const opencode = await opencodeOnPath(f);
  f.env.PATH = f.directory;
  f.env.DEEP_SEARCH_NO_WORKER = '1';
  const result = await f.run('start', '--mode', 'deep-lite', '--question', 'question');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^deep-[a-f0-9-]+\n$/);
  const handle = result.stdout.trim();
  const record = await f.read(handle);
  assert.equal(record.opencodePath, opencode);
});

test('start schedules exactly one detached worker on this script, in the working directory, with the same environment', async (t) => {
  const f = await fixture(t);
  f.env.EXA_API_KEY = 'fixture-provider-key';
  f.cwd = join(f.root, 'caller');
  const result = await f.run('start', '--mode', 'deep', '--question', 'question');
  assert.equal(result.status, 0, result.stderr);
  const handle = result.stdout.trim();
  assert.equal(f.spawns.length, 1);
  const [{ command, args, options, child }] = f.spawns;
  assert.deepEqual([command, args], [NODE, [SCRIPT, '__worker', handle]]);
  assert.deepEqual(options, { detached: true, stdio: 'ignore', env: f.env, cwd: join(f.root, 'caller') });
  assert.equal(child.unrefs, 1, 'the worker is unref\'d');
});

test('start reads a question file relative to the working directory', async (t) => {
  const f = await fixture(t);
  f.env.EXA_API_KEY = 'fixture-provider-key';
  f.env.DEEP_SEARCH_NO_WORKER = '1';
  f.cwd = join(f.root, 'caller');
  await mkdir(f.cwd);
  await writeFile(join(f.cwd, 'q.txt'), 'a question read from a file');
  const result = await f.run('start', '--mode', 'deep', '--question-file', 'q.txt', '--json');
  assert.equal(result.status, 0, result.stderr);
  const record = await f.read(JSON.parse(result.stdout).handle);
  assert.equal(record.question, 'a question read from a file');
  const both = await f.run('start', '--mode', 'deep', '--question', 'q', '--question-file', 'q.txt');
  assert.match(both.stderr, /^Provide either --question or --question-file, not both\n$/);
});

test('worker records a missing Exa key as missing before falling back', async (t) => {
  const f = await fixture(t);
  await f.write({
    handle: 'deep-one',
    status: 'running',
    engine: 'exa',
    mode: 'deep-lite',
    shape: 'prose',
    question: 'question',
    dir: f.directory,
    timeoutMs: 1_000,
    createdAt: 10,
    updatedAt: 10,
  });
  f.env.PATH = f.directory;
  const result = await f.run('__worker', 'deep-one');
  assert.equal(result.status, 0, result.stderr);
  const record = await f.read('deep-one');
  assert.equal(record.exaClassification, 'missing');
  assert.match(record.exaError, /EXA_API_KEY.*not set/i);
  assert.equal(f.spawns[0].command, 'opencode', 'the fallback launched opencode from PATH');
  assert.deepEqual(f.timers.map(({ delay }) => delay), [1_000], 'the run timeout is the persisted one');
});

test('worker answers from Exa through the injected fetch when the key is set', async (t) => {
  const f = await fixture(t);
  await f.write({ handle: 'deep-exa', status: 'running', engine: 'exa', mode: 'deep', shape: 'prose', question: 'question', dir: f.directory, timeoutMs: 1_000, createdAt: 10, updatedAt: 10 });
  f.env.EXA_API_KEY = 'fixture-provider-key';
  f.answer = async () => new Response(JSON.stringify({ results: [], output: { content: 'Exa prose answer' }, costDollars: { total: 0.012 } }), { status: 200 });
  const result = await f.run('__worker', 'deep-exa');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.fetches.length, 1);
  assert.equal(f.fetches[0].init.headers['x-api-key'], 'fixture-provider-key');
  const record = await f.read('deep-exa');
  assert.deepEqual([record.status, record.engine], ['done', 'exa']);
  assert.deepEqual(f.spawns, [], 'no opencode launch');
});

test('worker launches the exact persisted opencode path', async (t) => {
  const f = await fixture(t);
  const question = String.raw`line one
line "two" \\" tail\\
%PATH:x=y% ! ^`;
  const executable = join(f.directory, 'opencode with space');
  await f.write({
    handle: 'deep-path',
    status: 'running',
    engine: 'opencode',
    mode: 'agentic',
    shape: 'prose',
    question,
    dir: f.directory,
    timeoutMs: 5_000,
    opencodePath: executable,
    createdAt: 10,
    updatedAt: 10,
  });

  const result = await f.run('__worker', 'deep-path');

  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.spawns.length, 1);
  const [{ command, args, options }] = f.spawns;
  assert.equal(command, executable);
  assert.deepEqual(args.slice(0, 4), ['run', '--auto', '--dir', f.directory]);
  assert.ok(args[4].includes(question));
  assert.equal(args.length, 5);
  assert.equal(options.shell, false);
  assert.equal(options.env.DEEP_SEARCH_WORKER, '1');
  assert.equal((await f.read('deep-path')).pid, f.spawns[0].child.pid);
});

test('CLI rejects an unknown handle with a sentence naming it', async (t) => {
  const f = await fixture(t);
  const result = await f.run('status', 'deep-missing');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown deep-search handle: deep-missing/);
});

test('CLI rejects an unknown command and a missing handle with a sentence naming them', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.run('frobnicate'), { status: 1, stdout: '', stderr: 'Unknown deep-search command: frobnicate\n' });
  assert.deepEqual(await f.run(), { status: 1, stdout: '', stderr: 'Unknown deep-search command: (missing)\n' });
  assert.deepEqual(await f.run('status'), { status: 1, stdout: '', stderr: 'Missing deep-search handle\n' });
  assert.deepEqual(await f.run('result'), { status: 1, stdout: '', stderr: 'Missing deep-search handle\n' });
});

test('CLI status names state, engine, and elapsed time', async (t) => {
  const f = await fixture(t);
  await f.write({ handle: 'deep-one', status: 'done', engine: 'exa', createdAt: 10, updatedAt: 25 });
  const result = await f.run('status', 'deep-one');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'done exa 15ms\n');
});

test('CLI status measures a running run against the clock', async (t) => {
  const f = await fixture(t);
  await f.write({ handle: 'deep-one', status: 'running', engine: 'exa', createdAt: 10, updatedAt: 25 });
  f.clock = 1_510;
  assert.equal((await f.run('status', 'deep-one')).stdout, 'running exa 1500ms\n');
  f.clock = 2_010;
  assert.equal((await f.run('status', 'deep-one')).stdout, 'running exa 2000ms\n');
});

test('CLI result exits non-zero and explains a run that is not done', async (t) => {
  const f = await fixture(t);
  await f.write({ handle: 'deep-one', status: 'running', engine: 'exa', createdAt: 10, updatedAt: 25 });
  const result = await f.run('result', 'deep-one');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /deep-one is running, not done/);
  assert.equal(result.stdout, '');
});

test('CLI result emits the requested consumer shape', async (t) => {
  const f = await fixture(t);
  await f.write({
    handle: 'deep-one',
    status: 'done',
    engine: 'exa',
    shape: 'structured',
    result: { claims: [{ claim: 'C', url: 'https://example.com', date: null }], unverified: [] },
    createdAt: 10,
    updatedAt: 25,
  });
  const result = await f.run('result', 'deep-one', '--shape', 'structured');
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    engine: 'exa',
    costDollars: null,
    claims: [{ claim: 'C', url: 'https://example.com', date: null }],
    unverified: [],
  });
});

test('CLI list prints persisted handles without loading repository data', async (t) => {
  const f = await fixture(t);
  await f.write({ handle: 'deep-one', status: 'done', engine: 'exa', createdAt: 10, updatedAt: 25 });
  assert.deepEqual(await f.run('list'), { status: 0, stdout: 'deep-one done exa\n', stderr: '' });
});

test('CLI reconciles an opencode EXIT marker before returning a result', async (t) => {
  const f = await fixture(t);
  const logPath = join(f.directory, 'deep-one.log');
  await writeFile(logPath, 'Agent answer with [source](https://example.com).\nEXIT=0\n');
  await f.write({
    handle: 'deep-one',
    status: 'running',
    engine: 'opencode',
    shape: 'prose',
    logPath,
    createdAt: 10,
    updatedAt: 25,
  });
  const result = await f.run('result', 'deep-one');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Answered by opencode/);
  assert.match(result.stdout, /Agent answer with \[source\]/);
});

test('CLI explains how to repair an opencode not-found exit', async (t) => {
  const f = await fixture(t);
  const logPath = join(f.directory, 'deep-one.log');
  await writeFile(logPath, '\nEXIT=127\n');
  await f.write({
    handle: 'deep-one',
    status: 'running',
    engine: 'opencode',
    shape: 'prose',
    logPath,
    createdAt: 10,
    updatedAt: 25,
  });
  const status = await f.run('status', 'deep-one');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /opencode was not found/i);
  assert.match(status.stdout, /install opencode/i);
  const result = await f.run('result', 'deep-one');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /opencode was not found/i);
  assert.match(result.stderr, /install opencode/i);
});

test('CLI does not label a non-executable opencode as not found', async (t) => {
  const f = await fixture(t);
  const logPath = join(f.directory, 'deep-one.log');
  await writeFile(logPath, '\nSPAWN_ERROR=EACCES\nEXIT=126\n');
  await f.write({
    handle: 'deep-one',
    status: 'running',
    engine: 'opencode',
    shape: 'prose',
    logPath,
    createdAt: 10,
    updatedAt: 25,
  });
  const status = await f.run('status', 'deep-one');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /failed to start: EACCES/i);
  assert.doesNotMatch(status.stdout, /not found|install opencode/i);
});

test('CLI reconciles timeout, other exits, a missing log, an unmarked log and invalid structured output', async (t) => {
  const f = await fixture(t);
  const cases = [
    ['timeout', 'partial\nTIMEOUT=90000\nEXIT=124\n', 'prose', 'failed opencode 15ms: opencode timed out after 90000ms\n'],
    ['other', 'boom\nEXIT=3\n', 'prose', 'failed opencode 15ms: opencode exited with status 3\n'],
    ['missing', null, 'prose', 'running opencode 990ms\n'],
    ['unmarked', 'still writing\n', 'prose', 'running opencode 990ms\n'],
    ['badjson', 'not json\nEXIT=0\n', 'structured', 'failed opencode 15ms: opencode returned invalid structured JSON\n'],
  ];
  for (const [name, log, shape, expected] of cases) {
    const logPath = join(f.directory, `deep-${name}.log`);
    if (log !== null) await writeFile(logPath, log);
    await f.write({ handle: `deep-${name}`, status: 'running', engine: 'opencode', shape, logPath, createdAt: 10, updatedAt: 25 });
    f.clock = 25;
    if (log === null || !log.includes('EXIT=')) f.clock = 1_000;
    assert.equal((await f.run('status', `deep-${name}`)).stdout, expected, name);
  }
});
import { outputWriter } from './captured-output.js';
