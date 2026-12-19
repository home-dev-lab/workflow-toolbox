// Integration: real worker threads and real timers are the purpose here (the native oracle's hang and failure isolation, and the matcher's real-CPU backstop); the differential and work-count cases are unit cases in linear-regex.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

const bash = String.raw`^(?:(?:(?:[^'";&|()\n]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*(?:;|&&|\|\||\||&(?!&)|\()\s*)|(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;&|()]+))\s+|(?:timeout(?:(?:\s+(?:-s|--signal|-k|--kill-after)\s+\S+|\s+--(?:signal|kill-after)=\S+|\s+--(?:foreground|preserve-status|verbose))*)\s+\S+|nice(?:\s+(?:-[^\s]+|\d+))*|time|nohup|setsid|sudo(?:\s+(?:-[ugChpRT]\s+\S+|--(?:user|group|close-from|host|prompt|role|type)(?:=\S+|\s+\S+)|-[^\s]+))*|npx|pnpm\s+exec|env(?:\s+(?:-[uC]\s+\S+|--(?:unset|chdir)(?:=\S+|\s+\S+)|-[^\s]+|[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;&|()]+)))*)\s+|(?:ba)?sh\s+-c\s+['"]\s*|(?:if|then|do|else|elif|while|until)\s+|\{\s*|!\s*)*(?:gh\s+(?:issue|project)\b|jira\b)`;

const cases = [
  ['nested plus', '^(a+a+)+$', '', 'a'],
  ['overlapping alternatives', '^(?:[a]|a)*$', '', 'a'],
  ['five runs', '^a+a+a+a+a+$', '', 'a'],
  ['bash trigger', bash, 'm', 'A=1 x; '],
];

const nativeCode = `const {parentPort} = require('node:worker_threads'); parentPort.on('message', ({source, flags, subject}) => {
  try { const regex = new RegExp(source, flags); const matched = regex.test(subject); const exec = regex.exec(subject);
    parentPort.postMessage({matched, index: exec?.index, text: exec?.[0], group: exec?.[1]}); }
  catch(error) { parentPort.postMessage({error: error.message}); }
});`;

// Native RegExp answers come from one worker, asked case by case. The timer starts once the
// worker is online and only detects a HANG: a case left unanswered for stallMs rejects, naming
// the case. A worker that throws or exits rejects at once with its own cause.
async function nativeOracle(stallMs, code = nativeCode) {
  const worker = new Worker(code, { eval: true });
  await new Promise((resolve, reject) => { worker.once('online', resolve); worker.once('error', reject); });
  const oracle = { slowestMs: 0, close: () => worker.terminate() };
  oracle.ask = (source, flags, subject) => new Promise((resolve, reject) => {
    const label = `/${source}/${flags} ${JSON.stringify(subject)}`;
    const started = performance.now();
    let timer;
    const settle = (finish, value) => {
      clearTimeout(timer);
      worker.off('message', onMessage).off('error', onError).off('exit', onExit);
      finish(value);
    };
    const onMessage = (answer) => { oracle.slowestMs = Math.max(oracle.slowestMs, performance.now() - started); settle(resolve, answer); };
    const onError = (error) => settle(reject, new Error(`native oracle worker failed on ${label}: ${error.message}`));
    const onExit = (exitCode) => settle(reject, new Error(`native oracle worker exited with code ${exitCode} on ${label}`));
    timer = setTimeout(() => {
      settle(reject, new Error(`native oracle stalled ${stallMs} ms on ${label}: a native hang, never a skipped case`));
      void worker.terminate();
    }, stallMs);
    worker.on('message', onMessage).on('error', onError).on('exit', onExit);
    worker.postMessage({ source, flags, subject });
  });
  return oracle;
}

test('a native oracle worker that fails after start reports its cause, never a hang', async () => {
  for (const [code, cause] of [
    ["require('node:worker_threads').parentPort.on('message', () => { throw new Error('injected failure'); });", /injected failure/],
    ["require('node:worker_threads').parentPort.on('message', () => process.exit(3));", /exited with code 3/],
  ]) {
    const oracle = await nativeOracle(10000, code);
    const started = Date.now();
    try {
      await assert.rejects(oracle.ask('a', '', 'a'), (error) => cause.test(error.message) && !/stalled/.test(error.message));
      assert.ok(Date.now() - started < 10000, 'the failure is reported when it happens, not when the stall timer fires');
    } finally { await oracle.close(); }
  }
});

test('a native oracle case that never answers fails the comparison and is never counted as skipped', async () => {
  // A deliberately catastrophic native case: load can only make it slower, never faster,
  // so the stall is certain on any machine and the verdict does not depend on its speed.
  const oracle = await nativeOracle(500);
  try {
    await assert.rejects(oracle.ask('^(?:a*){24}b$', '', 'a'.repeat(24)), /native oracle stalled 500 ms on \/\^\(\?:a\*\)\{24\}b\$\/ "a{24}"/);
  } finally { await oracle.close(); }
});

// The worker owns compilation AND execution; broken engines cannot stall the test runner.
function run(source, flags, subject, deadline = 30000) {
  return new Promise((resolve) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        try {
          const { safeRegex } = await import(workerData.module);
          const regex = safeRegex('pumped', workerData.source, workerData.flags);
           const start = performance.now();
           const cpuStart = process.cpuUsage();
           const matched = regex.test(workerData.subject);
           const cpu = process.cpuUsage(cpuStart);
           parentPort.postMessage({ matched, ms: performance.now() - start, cpuMs: (cpu.user + cpu.system) / 1000, steps: regex.steps, native: regex instanceof RegExp });
        } catch (error) { parentPort.postMessage({ error: error.message }); }
      })();
    `, { eval: true, workerData: { source, flags, subject, module: new URL('../hooks/evidence.js', import.meta.url).href } });
    const timer = setTimeout(() => { void worker.terminate(); resolve({ error: 'worker deadline exceeded' }); }, deadline);
    worker.once('message', (result) => { clearTimeout(timer); void worker.terminate(); resolve(result); });
    worker.once('error', (error) => { clearTimeout(timer); resolve({ error: error.message }); });
  });
}

for (const [name, source, flags, unit] of cases) test(`${name}: 16,384-unit negative subject stays under the CPU backstop on a worker thread`, async () => {
  const length = 16384;
  const negative = unit.repeat(Math.ceil((length - 1) / unit.length)).slice(0, length - 1) + '!';
  const result = await run(source, flags, negative);
  assert.equal(result.error, undefined, `${name}: ${result.error}`);
  assert.equal(result.matched, false, `${name}: negative subject`);
  // Backstop: ~5x the worst CI figure, 3,225 CPU ms on windows-latest (cross-OS run 36454983764, 2026-09-28).
  assert.ok(result.cpuMs < 16000, `${name}: ${result.cpuMs} CPU ms exceeds backstop`);
});

test('whole iteration over 16,384 simple matches stays under the CPU backstop on a worker thread', async () => {
  const outcome = await new Promise((resolve) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const {safeRegex} = await import(workerData.module);
        const regex = safeRegex('iteration', '(a)', 'g', {capture: true});
        let count = 0;
        const start = performance.now();
        const cpuStart = process.cpuUsage();
        for (const match of regex.matchAll('a'.repeat(16384))) { if (match[1] !== 'a') throw new Error('wrong group'); count++; }
        const cpu = process.cpuUsage(cpuStart);
        parentPort.postMessage({count, steps: regex.steps, ms: performance.now() - start, cpuMs: (cpu.user + cpu.system) / 1000});
      })().catch(error => parentPort.postMessage({error: error.message}));
    `, { eval: true, workerData: { module: new URL('../hooks/evidence.js', import.meta.url).href } });
    const timer = setTimeout(() => { void worker.terminate(); resolve({ error: 'worker deadline exceeded' }); }, 10000);
    worker.once('message', (value) => { clearTimeout(timer); void worker.terminate(); resolve(value); });
    worker.once('error', (error) => { clearTimeout(timer); resolve({ error: error.message }); });
  });
  assert.equal(outcome.error, undefined, outcome.error);
  assert.equal(outcome.count, 16384);
  assert.ok(outcome.cpuMs < 16000, `${outcome.cpuMs} CPU ms exceeds backstop`);
});
