import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, heavy, events, guardRule, checkRule, turnRule, withSteppingNow } from './worker-yield-fixture.mjs';

for (const [name, args] of events) {
  test(`${name}: stale slices yield with the same non-empty result as without a clock`, async () => {
    await withSteppingNow(async () => {
      const withClock = await build({ rules: heavy(10) })(name, args);
      assert.equal(withClock.error, undefined);
      assert.ok(withClock.sleeps >= 11, 'selected() yields once per rule');
      const without = await build({ rules: heavy(10), clock: null })(name, args);
      assert.equal(without.error, undefined);
      assert.ok(!['{}', '{"context":null}'].includes(JSON.stringify(withClock.result)), 'result is not empty');
      assert.deepEqual(withClock.result, without.result, 'same result with and without clock');
    });
  });
}

test('every rule loop yields: served checks and turn end reach clock.sleep', async () => {
  await withSteppingNow(async () => {
    const count = 20;
    const run = build({ rules: [guardRule, ...Array.from({ length: count }, () => checkRule)] });
    const args = { tool: 'Bash', command: 'echo ok', input: { command: 'echo ok' } };
    const first = await run('tool.call', args);
    assert.ok(first.result.deny, 'first call is refused and serves the rules');
    const second = await run('tool.call', args);
    assert.equal(second.error, undefined);
    assert.ok(second.sleeps - first.sleeps >= 3 * count, 'selected, check and declarative loops yield per rule');
    const correlated = build({ rules: [guardRule, ...Array.from({ length: count }, () => turnRule)] });
    await correlated('tool.call', args);
    const before = await correlated('tool.call', args);
    const turn = await correlated('turn.complete', {});
    assert.ok(turn.sleeps - before.sleeps >= count, 'turn-end correlation yields per rule');
  });
});

test('a sleep that rejects propagates; a host without clock keeps its refusal', async () => {
  await withSteppingNow(async () => {
    const boom = new Error('host aborted the hook call');
    const rejecting = await build({ rules: heavy(10), clock: () => Promise.reject(boom) })('tool.call', events[0][1]);
    assert.equal(rejecting.error, boom, 'the rejection propagates instead of reading as no clock');
    const without = await build({ rules: heavy(5), clock: null })('tool.call', events[0][1]);
    assert.equal(without.error, undefined);
    assert.ok(without.result.deny, 'no clock: same refusal as before');
  });
});

test('time spent yielding is not charged to the regex budget', async () => {
  let now = 0;
  await withSteppingNow(async () => {
    const run = build({ rules: heavy(10), budgetClock: () => now,
      clock: async () => { await Promise.resolve(); now += 400; } });
    const slow = await run('tool.call', events[0][1]);
    assert.equal(slow.error, undefined);
    assert.ok(slow.sleeps >= 5, 'yields exceed the uncorrected budget');
    const journalled = JSON.stringify([...slow.store.values()]) + slow.logs.join('\n');
    assert.doesNotMatch(journalled, /budget exhausted|unevaluated/, 'no exhaustion is journalled or logged');
    const fast = await build({ rules: heavy(10), clock: null })('tool.call', events[0][1]);
    assert.deepEqual(slow.result, fast.result, 'same result as a run that never yielded');
  });
});
