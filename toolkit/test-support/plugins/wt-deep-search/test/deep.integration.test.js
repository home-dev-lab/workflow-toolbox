// Integration: these cases start real node processes, because what they prove is the operating system's part of the opencode bound — a process-group kill reaching a detached child and its grandchild, and a worker's event loop kept alive by the run timeout alone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startOpencode } from '../src/deep/opencode.js';

async function waitFor(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Boolean(await check());
}

// A node script that starts a grandchild, writes both pids to the file named by its argument, then idles.
async function writeProcessTree(root) {
  const fixture = join(root, 'process-tree.mjs');
  await writeFile(fixture, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    'const grandchild = spawn(process.execPath, [\'-e\', \'setInterval(() => {}, 1000)\'], { stdio: \'ignore\' });',
    'writeFileSync(process.argv[2], `${process.pid} ${grandchild.pid}`);',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  return fixture;
}

// The run's own timeout is HELD until the fixture has written both pids, then fired by hand.
// Left on a real 100 ms clock, a loaded machine can take longer than that just to start node, and
// the timeout then kills the fixture before it records anything: the pid file never appears and
// the test fails on its first wait, whatever that wait's ceiling. The termination grace waits
// that follow still run on the real clock, so the escalation path itself is exercised for real.
function heldRunTimeout(fixture, pidFile) {
  const held = { fire: undefined };
  const heldTimeout = Symbol('held run timeout');
  held.deps = {
    spawn: (_command, _args, options) => spawn(process.execPath, [fixture, pidFile], options),
    setTimeout: (callback, delay) => {
      if (held.fire) return setTimeout(callback, delay);
      held.fire = callback;
      return heldTimeout;
    },
    clearTimeout: (handle) => { if (handle !== heldTimeout) clearTimeout(handle); },
    terminationGraceMs: 100,
  };
  return held;
}

// The grandchild's pid, once the pid file names the started child and a live-looking grandchild; 0 otherwise.
async function treePids(pidFile, childPid) {
  let grandchildPid = 0;
  const found = await waitFor(async () => {
    try {
      const pids = (await readFile(pidFile, 'utf8')).split(' ').map(Number);
      grandchildPid = pids[1];
      return pids[0] === childPid && Number.isInteger(grandchildPid) && grandchildPid > 0;
    } catch { return false; }
  });
  return { found, grandchildPid };
}

test('opencode timeout terminates the real detached child and grandchild before recording exit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'deep-search-process-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pidFile = join(root, 'pids');
  const logPath = join(root, 'opencode.log');
  const held = heldRunTimeout(await writeProcessTree(root), pidFile);
  const result = startOpencode({ prompt: 'full brief', dir: root, logPath, timeoutMs: 100 }, held.deps);
  try {
    const { found, grandchildPid } = await treePids(pidFile, result.pid);
    assert.equal(found, true);
    // Both processes are alive when the timeout fires, so their absence afterwards is the kill's doing.
    process.kill(result.pid, 0);
    process.kill(grandchildPid, 0);
    held.fire();
    assert.equal(await waitFor(async () => (await readFile(logPath, 'utf8')).includes('EXIT=124')), true);
    assert.throws(() => process.kill(result.pid, 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(grandchildPid, 0), { code: 'ESRCH' });
  } finally {
    try { process.kill(-result.pid, 'SIGKILL'); } catch { /* the process group is already gone */ }
  }
});

// The real worker (bin/deep.mjs) starts opencode and then has nothing else keeping it alive: the
// child is unref'd, so the timeout itself must keep the worker process running until the run is
// bounded. An unref'd timeout lets the worker exit at once, the timeout never fires, and the
// detached opencode run is left unbounded with no terminal marker.
test('opencode timeout keeps a worker that returns immediately alive until the run is bounded', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'deep-search-worker-alive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'long-child.mjs');
  const worker = join(root, 'worker.mjs');
  const pidFile = join(root, 'pid');
  const logPath = join(root, 'opencode.log');
  await writeFile(fixture, 'setInterval(() => {}, 1000);');
  const moduleUrl = new URL('../src/deep/opencode.js', import.meta.url).href;
  await writeFile(worker, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    `import { startOpencode } from ${JSON.stringify(moduleUrl)};`,
    `const result = startOpencode({ prompt: 'p', dir: ${JSON.stringify(root)}, logPath: ${JSON.stringify(logPath)}, timeoutMs: 200 }, {`,
    `  spawn: (_c, _a, options) => spawn(process.execPath, [${JSON.stringify(fixture)}], options),`,
    '  terminationGraceMs: 100,',
    '});',
    `writeFileSync(${JSON.stringify(pidFile)}, String(result.pid));`,
  ].join('\n'));
  const workerProcess = spawn(process.execPath, [worker], { stdio: 'ignore' });
  await new Promise((resolveExit) => workerProcess.once('exit', resolveExit));
  let childPid = 0;
  try {
    childPid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(childPid > 0);
    assert.match(await readFile(logPath, 'utf8'), /EXIT=124/);
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  } finally {
    if (childPid) try { process.kill(-childPid, 'SIGKILL'); } catch { /* the process group is already gone */ }
  }
});
