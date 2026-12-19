// The deep-search commands behind bin/deep.mjs. Every host effect a command uses arrives in `io`
// (environment, handle store, spawner, output writers, clock, working directory, node and script
// paths, fetch), so a command can run in-process against a private state root. bin/deep.mjs passes
// the real ones; the filesystem stays node's own, rooted wherever the store and the flags point.
import * as fs from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { detectProviders } from '../detect.js';
import { ProviderFailure } from '../provider-failure.js';
import { runExaDeepSearch } from './exa-search.js';
import { formatResult } from './format.js';
import { startOpencode } from './opencode.js';
import { continueDeepResearch, startDeepResearch } from './runner.js';

const MODES = new Set(['deep-lite', 'deep', 'deep-reasoning', 'agentic']);
const SHAPES = new Set(['prose', 'structured']);

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (name === 'json') {
      options.json = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for --${name}`);
    options[name] = value;
    index += 1;
  }
  return options;
}

async function readLog(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function failureOf(output, status) {
  const timeout = output.match(/(?:^|\n)TIMEOUT=(\d+)\s*$/);
  const spawnError = output.match(/(?:^|\n)SPAWN_ERROR=([^\s]+)\s*$/);
  if (timeout) return `opencode timed out after ${timeout[1]}ms`;
  if (status === '127') return 'opencode was not found; install opencode and ensure it is on PATH';
  if (spawnError) return `opencode failed to start: ${spawnError[1]}`;
  return `opencode exited with status ${status}`;
}

function finishedRun(store, record, output) {
  if (record.shape !== 'structured') return store.update(record.handle, { status: 'done', result: output });
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    return store.update(record.handle, { status: 'failed', error: 'opencode returned invalid structured JSON' });
  }
  return store.update(record.handle, { status: 'done', result });
}

async function reconcile(store, record) {
  if (record.status !== 'running' || record.engine !== 'opencode' || !record.logPath) return record;
  const log = await readLog(record.logPath);
  if (log === null) return record;
  const marker = log.match(/(?:^|\n)EXIT=(\d+)\s*$/);
  if (!marker) return record;
  const output = log.slice(0, marker.index).trim();
  if (marker[1] !== '0') return store.update(record.handle, { status: 'failed', error: failureOf(output, marker[1]) });
  return finishedRun(store, record, output);
}

function exaRunner(io) {
  return {
    run: async (runOptions) => {
      if (!io.env.EXA_API_KEY) {
        throw new ProviderFailure('EXA_API_KEY is not set; Exa deep search is unavailable', {
          provider: 'exa',
          classification: 'missing',
        });
      }
      return runExaDeepSearch({ ...runOptions, apiKey: io.env.EXA_API_KEY }, { fetch: io.fetch });
    },
  };
}

// Only the spawner and the environment by default, as the worker always launched it; a test hands
// the run timer in too, so no real timer outlives an in-process worker.
function opencodeDeps(io) {
  return { spawn: io.spawn, env: io.env, ...(io.opencodeTimers ?? {}) };
}

async function worker(io, handle) {
  const record = await io.store.read(handle);
  const options = {
    mode: record.mode,
    question: record.question,
    shape: record.shape,
    dir: record.dir,
    timeoutMs: record.timeoutMs,
    opencodePath: record.opencodePath,
  };
  const opencode = { start: (runOptions) => startOpencode(runOptions, opencodeDeps(io)) };
  await continueDeepResearch(handle, options, { store: io.store, exa: exaRunner(io), opencode });
}

async function questionOf(io, flags) {
  if (flags.question && flags['question-file']) {
    throw new Error('Provide either --question or --question-file, not both');
  }
  return flags.question ?? (flags['question-file']
    ? await readFile(resolve(io.cwd(), flags['question-file']), 'utf8')
    : '');
}

function scheduleWorker(io) {
  return (handle) => {
    // ⚠ A TEST SEAM, and it exists because its absence SPENT REAL QUOTA. Measured 2026-09-21
    // 04:45 +01:00: `test/deep-recursion.test.js` starts an agentic run to assert the working
    // directory it records, and every suite run therefore detached a worker that launched a
    // REAL `opencode run` on the question "anything", with a 30-minute timeout. Nine of them in
    // one night, unattended, found only because the orphan watcher reported the processes.
    // A test that asserts what `start` RECORDS never needs the worker to exist.
    if (io.env.DEEP_SEARCH_NO_WORKER === '1') return;
    const child = io.spawn(io.execPath, [io.scriptPath, '__worker', handle], {
      detached: true,
      stdio: 'ignore',
      env: io.env,
      cwd: io.cwd(),
    });
    child.unref();
  };
}

async function startOptions(io, args) {
  const flags = parseOptions(args);
  if (!MODES.has(flags.mode)) throw new Error(`Unknown deep-search mode: ${flags.mode ?? '(missing)'}`);
  const question = await questionOf(io, flags);
  if (!question.trim()) throw new Error('Missing deep-search question');
  const shape = flags.shape ?? 'prose';
  if (!SHAPES.has(shape)) throw new Error(`Unknown deep-search result shape: ${shape}`);
  // ⚠ NEVER the current directory by default. An agentic run works in whatever `--dir` names, and
  // when that was the plugin's own tree the agent read the plugin and re-ran it. A neutral, empty
  // directory under the state root gives it nothing to recurse into.
  const workDir = flags.dir ?? join(io.store.directory, 'work');
  if (!isAbsolute(workDir)) throw new Error(`--dir must be an absolute path: ${workDir}`);
  return { flags, question, shape, workDir };
}

async function start(io, args) {
  // A deep-search run must never start another one. An agentic rung hands the question to an agent
  // with a shell, and an agent that finds this CLI will use it; the marker is set on every worker
  // the plugin launches, so this refusal closes the loop at its only entry point.
  if (io.env.DEEP_SEARCH_WORKER === '1') {
    throw new Error('Refusing to start: this process is already inside a deep-search run');
  }
  const { flags, question, shape, workDir } = await startOptions(io, args);
  const providers = detectProviders(io.env, fs);
  if (io.env.DEEP_SEARCH_NO_WORKER !== '1' && !providers.exa.available && !providers.opencode.available) {
    throw new Error('No deep-search provider is available: set EXA_API_KEY, or install opencode and ensure it is on PATH. Ordinary web search still works.');
  }
  await mkdir(workDir, { recursive: true });
  const options = {
    mode: flags.mode,
    question,
    shape,
    dir: workDir,
    timeoutMs: 30 * 60_000,
    opencodePath: providers.opencode.available ? providers.opencode.path : undefined,
  };
  const answer = await startDeepResearch(options, { store: io.store, schedule: scheduleWorker(io) });
  io.stdout(flags.json ? `${JSON.stringify(answer)}\n` : `${answer.handle}\n`);
}

async function status(io, handle) {
  if (!handle) throw new Error('Missing deep-search handle');
  const record = await reconcile(io.store, await io.store.read(handle));
  const endedAt = record.status === 'running' ? io.now() : (record.updatedAt ?? io.now());
  const elapsed = Math.max(0, endedAt - record.createdAt);
  const detail = record.status === 'failed' && record.error ? `: ${record.error}` : '';
  io.stdout(`${record.status} ${record.engine} ${elapsed}ms${detail}\n`);
}

async function result(io, handle, args) {
  if (!handle) throw new Error('Missing deep-search handle');
  const flags = parseOptions(args);
  const record = await reconcile(io.store, await io.store.read(handle));
  if (record.status !== 'done') {
    const detail = record.status === 'failed' && record.error ? `: ${record.error}` : '';
    throw new Error(`Deep-search run ${handle} is ${record.status}, not done${detail}`);
  }
  const shape = flags.shape ?? record.shape ?? 'prose';
  const answer = formatResult(record, { shape });
  io.stdout(shape === 'structured' ? `${JSON.stringify(answer)}\n` : `${answer}\n`);
}

async function list(io) {
  const records = await io.store.list();
  for (const original of records) {
    const record = await reconcile(io.store, original);
    io.stdout(`${record.handle} ${record.status} ${record.engine}\n`);
  }
}

async function dispatch(io, command, args) {
  if (command === '__worker') await worker(io, args[0]);
  else if (command === 'start') await start(io, args);
  else if (command === 'status') await status(io, args[0]);
  else if (command === 'result') await result(io, args[0], args.slice(1));
  else if (command === 'list') await list(io);
  else throw new Error(`Unknown deep-search command: ${command ?? '(missing)'}`);
}

// Runs one command; answers the exit code the process takes (undefined on success, 1 on any error,
// whose message alone goes to stderr).
export async function runDeepCli(argv, io) {
  try {
    const [command, ...args] = argv;
    await dispatch(io, command, args);
    return undefined;
  } catch (error) {
    io.stderr(`${error?.message ?? String(error)}\n`);
    return 1;
  }
}
