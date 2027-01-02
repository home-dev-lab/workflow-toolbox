// Each event case counts how much synchronous regex work the handler does before the real event loop turns again.
// Host timers run only when the loop turns, so a bounded amount of work per turn is what keeps them running.
// Work is counted in matching steps and never timed: a busy machine cannot change the verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, heavy, events, countWorkPerTurn, unitsIn } from './worker-yield-fixture.mjs';

const RULES = 60;
// The handler hands control back at the first rule that starts after 50 ms of matching.
const SLICE_UNITS = unitsIn(50);
// A yield ends at the next turn of the real event loop; a deadline stays pending, since the test takes no real time.
const nextTurn = (ms) => new Promise((resolve) => { if (!ms) setImmediate(resolve); });

for (const [name, args] of events) {
  test(`${name}: the event loop turns after every slice of matching work`, async () => {
    const { outcome, total, longest } = await countWorkPerTurn((budgetClock) =>
      build({ rules: heavy(RULES), clock: nextTurn, budgetClock })(name, args));
    assert.equal(outcome.error, undefined);
    assert.ok(total >= 10 * SLICE_UNITS, `precondition: ${total} work units must fill at least ten slices of ${SLICE_UNITS}`);
    // A slice may end inside a rule, which is never interrupted; the second rule of slack covers bookkeeping reads.
    const allowed = SLICE_UNITS + 2 * Math.ceil(total / RULES);
    assert.ok(longest <= allowed, `most work in one event-loop turn: ${longest} units > ${allowed}, out of ${total}`);
    assert.ok(outcome.sleeps >= 1, 'clock.sleep was called');
    const without = await build({ rules: heavy(RULES), clock: null, budgetClock: () => 0 })(name, args);
    assert.ok(!['{}', '{"context":null}'].includes(JSON.stringify(outcome.result)), 'result is not empty');
    assert.deepEqual(outcome.result, without.result, 'same result with and without clock');
  });
}
