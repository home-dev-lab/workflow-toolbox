// Integration: measures real CPU time on a real worker thread (the matcher's emergency CPU backstop and the timing worker), which only a real thread and clock can show; the work counts are unit cases in linear-review-r4.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { timeRegex } from '../scripts/regex-timing.mjs';

const moduleURL = new URL('../hooks/evidence.js', import.meta.url).href;
function measured(source, flags, subject, operation, deadline = 30000) {
  return new Promise((resolve) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { safeRegex } = await import(workerData.moduleURL);
        const regex = safeRegex('review', workerData.source, workerData.flags, { capture: workerData.operation !== 'test' });
         const start = performance.now();
         const cpuStart = process.cpuUsage();
        try {
          const value = workerData.operation.startsWith('test') ? regex.test(workerData.subject)
            : workerData.operation === 'exec' ? regex.exec(workerData.subject)
              : [...regex.matchAll(workerData.subject)];
          parentPort.postMessage({ value, ms: performance.now() - start, cpuMs: (process.cpuUsage(cpuStart).user + process.cpuUsage(cpuStart).system) / 1000, steps: regex.steps });
        } catch (error) { parentPort.postMessage({ error: error.message, ms: performance.now() - start, cpuMs: (process.cpuUsage(cpuStart).user + process.cpuUsage(cpuStart).system) / 1000, steps: regex.steps }); }
      })().catch(error => parentPort.postMessage({ error: error.message }));
    `, { eval: true, workerData: { moduleURL, source, flags, subject, operation } });
    const timer = setTimeout(() => { void worker.terminate(); resolve({ error: 'worker deadline exceeded' }); }, deadline);
    worker.once('message', (value) => { clearTimeout(timer); void worker.terminate(); resolve(value); });
    worker.once('error', (error) => { clearTimeout(timer); void worker.terminate(); resolve({ error: error.message }); });
  });
}

// Worst CI measurement: 3,225 CPU ms for (?:[a]{1024}){4}b on windows-latest (cross-OS run 36454983764, 2026-09-28).
// 16,000 ms is ~5x that figure: an emergency backstop only; the step counts in the unit file are the linearity criterion.
const CPU_BACKSTOP_MS = 16000;
function assertWithinBackstop(result, label) {
  assert.notEqual(result.error, 'worker deadline exceeded', `${label}: exceeded deadline`);
  assert.ok(Number.isInteger(result.steps) && result.steps > 0, `${label}: missing work count ${result.steps}`);
  assert.ok(result.cpuMs < CPU_BACKSTOP_MS, `${label}: ${result.cpuMs} CPU ms exceeds backstop`);
}

test('worst accepted modes and lookaround forms stay under the CPU backstop on a worker thread', async (t) => {
  const subject = 'a'.repeat(16384);
  for (const [source, operation] of [
    ['(?:[a]{1024}){4}b', 'test'],
    ['(?:[a]{1024}){4}(b)', 'exec'],
    ['(?:[a]{1024}){4}(b)', 'test-capture'],
    ['(?=b(?:[a]{1024}){4})', 'test'],
    ['(?:[a]{1024}){4}(b)', 'matchAll'],
    ['(?<=(?:[a]{1024}){4})b', 'test'],
  ]) {
    const result = await measured(source, '', subject, operation);
    t.diagnostic(JSON.stringify({ source, operation, units: 16384, ms: result.ms, cpuMs: result.cpuMs, steps: result.steps, outcome: result.error ?? result.value }));
    assertWithinBackstop(result, `${operation} /${source}/`);
  }
});

test('long literal-headed alternation on 16,384 shell units stays under the CPU backstop', async () => {
  const heads = Array.from({ length: 30 }, (_, i) => `\\bcommand${String(i).padStart(2, '0')}\\s+--option\\b[^\\n]*--since`);
  const source = `(?:\\bgit\\s+log\\b[^\\n]*--since|PIPESTATUS|\\bgrep\\s+-[a-zA-Z]*c\\b|[Z]+\\d|${heads.join('|')})`;
  const subject = 'A=1 x; '.repeat(2341).slice(0, 16384);
  const result = await measured(source, '', subject, 'test');
  assert.equal(result.error, undefined, result.error);
  assertWithinBackstop(result, 'literal-headed alternation');
});

test('timing worker executes capture mode and reports matcher errors', async (t) => {
  const workerResult = (source, corpus, operation) => timeRegex({ source, flags: '', corpus, boundMs: 50, operation }, {
    onWorker: (worker) => { t.after(() => worker.terminate()); },
  });
  const value = await workerResult('^'.repeat(8000) + '(b)', ['b'], 'exec');
  assert.notEqual(value, null, 'capture-mode timing must execute the capture path');
  assert.equal(value?.error, undefined, `timing worker: ${value?.error}`);
  assert.equal(value.checked, 1);
  const failure = await workerResult('(?:[a]{1024}){4}(b)', ['a'.repeat(16384)], 'exec');
  assert.match(failure.error, /regex work budget exceeded; verdict unresolved/);
});
