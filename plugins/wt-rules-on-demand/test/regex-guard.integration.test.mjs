// Integration on purpose: stopping a matcher that never returns needs a real worker and a real time bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { safeRegex } from '../hooks/evidence.js';
import { generator } from './regex-generator.mjs';

const accepted = (source) => { try { safeRegex('sample', source); return true; } catch { return false; } };

// Generated corpus, graded by executing the actual matcher in a bounded worker: a match that never returns cannot
// hang the suite. The main thread ends the worker once a pattern makes no progress within the stall bound, and names it.
const TIMING_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const { safeRegex } = await import(workerData.module);
  const slow = [];
  for (const source of workerData.patterns) {
    parentPort.postMessage({ current: source });
    const regex = safeRegex('generated', source);
    for (const unit of workerData.units) for (const length of [32, 256, 2048, 4096]) {
      const input = unit.repeat(Math.ceil((length - 1) / unit.length)).slice(0, length - 1) + '!';
      try {
        regex.test(input);
        if (regex.steps > 64 * input.length * source.length)
          slow.push(source + ' on ' + JSON.stringify(unit) + 'x' + length + ': ' + regex.steps + ' steps exceed linear bound');
      } catch (error) {
        slow.push(source + ' on ' + JSON.stringify(unit) + 'x' + length + ': ' + error.message + ' at ' + regex.steps + ' steps');
      }
    }
  }
  parentPort.postMessage({ slow });
})().catch((error) => parentPort.postMessage({ slow: [error.message] }));
`;
const STARTUP_MS = 30_000;
const STALL_MS = 30_000;

function timeAccepted(patterns, units, { module = new URL('../hooks/evidence.js', import.meta.url).href, stallMs = STALL_MS } = {}) {
  return new Promise((resolve) => {
    const worker = new Worker(TIMING_WORKER, { eval: true, workerData: { patterns, units, module } });
    let timer = null;
    const finish = (slow) => { clearTimeout(timer); resolve(worker.terminate().then(() => slow)); };
    const arm = (ms, reason) => { clearTimeout(timer); timer = setTimeout(() => finish([`${reason} within ${ms} ms`]), ms); };
    arm(STARTUP_MS, 'timing worker did not start');
    worker.on('message', (message) => {
      if (message.slow) finish(message.slow);
      else arm(stallMs, `${message.current} did not finish its pumped inputs`);
    });
    worker.on('error', (error) => finish([`timing worker failed: ${error.message}`]));
    worker.on('exit', (code) => finish([`timing worker exited ${code}`]));
  });
}

test('every generated nested-quantifier pattern the guard accepts runs fast on pumped adversarial input', async (t) => {
  const make = generator(20260927);
  const units = ['a', 'b', ' ', 'ab'];
  const patterns = new Set(['^(?:b+(?:a?b))+$', '^(?:b+(?:a|aa)a?)+$']);
  while (patterns.size < 40) patterns.add(make());
  const acceptedPatterns = [...patterns].filter((source) => accepted(source));
  t.diagnostic(`${acceptedPatterns.length} of ${patterns.size} generated patterns accepted`);
  assert.deepEqual(await timeAccepted(acceptedPatterns, units), []);
  // A guard that refuses everything would pass the timing check vacuously.
  assert.ok(acceptedPatterns.length >= 38, `only ${acceptedPatterns.length} of ${patterns.size} generated patterns accepted`);
});

test('a matcher that never returns is stopped and its pattern is named', async () => {
  const module = 'data:text/javascript,' + encodeURIComponent(
    `export const safeRegex = (_name, source) => ({ steps: 0, test() { while (source === 'stuck'); return false; } });`);
  assert.deepEqual(await timeAccepted(['quick', 'stuck', 'never reached'], ['a'], { module, stallMs: 500 }),
    ['stuck did not finish its pumped inputs within 500 ms']);
});
