// Real-thread wiring is the purpose here: the unit twin scripts the same protocol without threads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timeRegex } from '../scripts/regex-timing.mjs';

for (const [mode, expected] of [
  ['compile-error', { error: 'compile refused' }],
  ['exit-before-ready', { error: 'timing worker exited 0' }],
  ['exit-after-ready', { error: 'timing worker exited 0' }],
  ['early-result', { ms: null, checked: 1 }],
]) {
  test(`real timing thread: ${mode}`, async (t) => {
    const value = await timeRegex({ mode, boundMs: 1, corpus: ['sample'] }, {
      workerURL: new URL('./fixtures/timing-stub.mjs', import.meta.url),
      onWorker: (worker) => t.after(() => worker.terminate()),
    });
    assert.deepEqual(value, expected);
  });
}
