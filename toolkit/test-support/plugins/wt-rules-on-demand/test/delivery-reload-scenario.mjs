// Same-pid, same-millisecond reload scenario shared by delivery-ids-reload.test.mjs and its reader-process twin.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { hostStore, hookFixture } from './store-host-fake.mjs';
import { STORE_ARCHIVE, VERDICTS } from '../hooks/store-budget.js';

export const RELOAD_INSTANT = '2026-10-01T10:00:00.000Z';

// Freezes the global clock at one instant for the whole test, subtests included: both reloads share one millisecond.
export function freezeDate(t, iso = RELOAD_INSTANT) {
  const RealDate = Date;
  const instant = RealDate.parse(iso);
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [instant])); }
    static now() { return instant; }
  };
  t.after(() => { globalThis.Date = RealDate; });
}

async function serveOnce(root, store, index, command) {
  const hooks = await import(`../hooks/hooks.js?delivery-reload=${index}`);
  const f = await hookFixture(root, store, { hooks });
  const result = await f.call({ command });
  assert.equal(result.context?.length, 1, 'each different call actually serves one rule');
  await f.handlers.get('turn.complete')(f.$, { cwd: f.project }, async () => ({}));
  assert.deepEqual(f.logs.filter((line) => /write failed/.test(line)), []);
  return f;
}

// Two module reloads serve two different calls; the first leaves a crash-window archive in the live store.
export async function reloadTwice(root) {
  const store = hostStore();
  const closes = [];
  let f;
  for (const [index, command] of ['git push origin main', 'git push upstream topic'].entries()) {
    f = await serveOnce(root, store, index, command);
    closes.push(store.snapshot().sessions['sample-session'].contexts[0].lastClose);
    // A crash-window archive still present in the live store forces the real copy join.
    if (index === 0) await f.$.fs.write(join(f.quality, `${STORE_ARCHIVE.prefix}9000001-1${STORE_ARCHIVE.suffix}`),
      JSON.stringify({ format: 1, key: 'sessions', archivedAt: RELOAD_INSTANT, value: store.snapshot().sessions }));
  }
  const live = store.snapshot();
  const deliveries = live.sessions['sample-session'].contexts[0].complianceInjected;
  const verdicts = live[VERDICTS].trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(deliveries.length, 2, 'the unjoined journal contains both calls');
  assert.deepEqual(verdicts.map((row) => row.verdict), ['followed', 'not followed']);
  return { f, live, closes, deliveries, verdicts };
}
