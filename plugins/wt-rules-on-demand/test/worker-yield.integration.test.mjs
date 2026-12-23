// Each event case measures real event-loop responsiveness under synchronous regex work.
// A fake clock can prove yield decisions but cannot prove that host timers get CPU time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { build, heavy, events } from './worker-yield-fixture.mjs';

function lagProbe() {
  let last = performance.now(), max = 0;
  const timer = setInterval(() => { const now = performance.now(); max = Math.max(max, now - last); last = now; }, 5);
  return { stop() { clearInterval(timer); return Math.max(max, performance.now() - last); } };
}

for (const [name, args] of events) {
  test(`${name}: real timers turn within a third of handler time`, async () => {
    const probe = lagProbe();
    const began = performance.now();
    const outcome = await build({ rules: heavy(150), clock: () => new Promise((resolve) => setImmediate(resolve)) })(name, args);
    const total = performance.now() - began;
    const lag = probe.stop();
    assert.equal(outcome.error, undefined);
    assert.ok(total >= 600, `precondition: handler wall ${total} ms must be >= 600`);
    assert.ok(lag <= total / 3, `longest event-loop lag ${lag} ms > ${total / 3} ms`);
    assert.ok(outcome.sleeps >= 1, 'clock.sleep was called');
    const without = await build({ rules: heavy(150), clock: null })(name, args);
    assert.ok(!['{}', '{"context":null}'].includes(JSON.stringify(outcome.result)), 'result is not empty');
    assert.deepEqual(outcome.result, without.result, 'same result with and without clock');
  });
}
