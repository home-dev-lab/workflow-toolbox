// Integration: the readers (compliance-report, serve-verdict-reconcile, rollback-check) run as real node processes over the dumped store, as the daily job runs them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readerTotals, sandboxRoot } from './store-host-fake.mjs';
import { freezeDate, reloadTwice } from './delivery-reload-scenario.mjs';

test('same-pid, same-millisecond reloads preserve two different deliveries and verdicts', async (t) => {
  const root = await sandboxRoot(t, 'rod-delivery-reload-');
  freezeDate(t);
  const { f, live } = await reloadTwice(root);
  await t.test('readers count both deliveries and verdicts', async () => {
    const totals = await readerTotals(f, live);
    assert.equal(totals.deliveries, 2, 'the reconcile reader counts both different deliveries');
    assert.equal(totals.verdictRows, 2, 'the compliance reader counts both different verdicts');
    assert.equal(totals.applicable, 2);
    assert.equal(totals.followed, 1);
  });
});
