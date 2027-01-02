import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostStore, hookFixture, sandboxRoot } from './store-host-fake.mjs';
import { readStoreArchives, withArchivedSessions } from '../scripts/store-archives.mjs';
import { freezeDate, reloadTwice } from './delivery-reload-scenario.mjs';

// The reader processes' view of the same scenario is delivery-ids-reload.integration.test.mjs.
test('same-pid, same-millisecond reloads preserve two different deliveries and verdicts', async (t) => {
  const root = await sandboxRoot(t, 'rod-delivery-reload-');
  freezeDate(t);
  const { f, live, closes, deliveries, verdicts } = await reloadTwice(root);
  await t.test('delivery ids differ', () => {
    assert.notEqual(deliveries[0].deliveryId, deliveries[1].deliveryId, 'same-millisecond reloads issue distinct delivery ids');
  });
  await t.test('verdict ids differ', () => {
    assert.notEqual(verdicts[0].verdictId, verdicts[1].verdictId, 'same-millisecond reloads issue distinct verdict ids');
  });
  await t.test('archive join retains both deliveries', async () => {
    const { archives, unreadable } = await readStoreArchives(f.quality);
    assert.deepEqual(unreadable, []);
    const joined = withArchivedSessions(archives, live.sessions);
    assert.equal(joined['sample-session'].contexts[0].complianceInjected.length, 2, 'the archive join counts both different deliveries');
  });
  await t.test('close markers retain the random owner token and decimal sequence shape', () => {
    for (let index = 0; index < deliveries.length; index++) {
      const id = deliveries[index].deliveryId;
      assert.match(id, /^[0-9a-z]{11}-\d+$/);
      assert.equal(closes[index].token, id.replace(/-\d+$/, ''));
      assert.equal(verdicts[index].verdictId.replace(/-\d+$/, ''), closes[index].token);
    }
  });
});

test('the delivery token carries 52 random bits, not fewer', async (t) => {
  const root = await sandboxRoot(t, 'rod-delivery-bits-');
  const realRandom = Math.random;
  // The largest value Math.random can return at 52-bit resolution: a 52-bit draw maps it to 2^52 - 1, a narrower one cannot.
  Math.random = () => (2 ** 52 - 1) / 2 ** 52;
  try {
    const hooks = await import('../hooks/hooks.js?delivery-bits=1');
    const store = hostStore();
    const f = await hookFixture(root, store, { hooks });
    await f.call({ command: 'git push origin main' });
    const [delivery] = store.snapshot().sessions['sample-session'].contexts[0].complianceInjected;
    assert.equal(delivery.deliveryId.replace(/-\d+$/, ''), (2 ** 52 - 1).toString(36).padStart(11, '0'));
  } finally { Math.random = realRandom; }
});
