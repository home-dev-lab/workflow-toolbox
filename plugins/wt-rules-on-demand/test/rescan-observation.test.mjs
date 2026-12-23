import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hookFixture, hostStore, settleHostOps } from './store-host-fake.mjs';

// A query-qualified module owns its observation flag independently of other modes.
async function observe(mode) {
  const hooks = await import(`../hooks/hooks.js?rescan-observation=${mode}`);
  const observing = mode === 'selftest';
  const root = await mkdtemp(join(tmpdir(), 'rod-observation-'));
  try {
    if (observing) hooks.resetForSelftest();
    const f = await hookFixture(root, hostStore(), { hooks: { ...hooks, resetForSelftest: () => {} } });
    await f.call({ command: 'git push origin main' });
    const sleeps = [];
    f.$.clock = { sleep: (ms) => { sleeps.push(ms); return new Promise(() => {}); } };
    await f.handlers.get('session.compact')(f.$, { cwd: f.project }, async () => ({}));
    assert.ok(sleeps.includes(100), 'a plan started and is held in host sleep');
    let settled = false;
    void hooks.rescanPlansSettledForSelftest().then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, !observing, observing ? 'selftest records the pending plan' : 'production records no pending plan');
  } finally { await settleHostOps(); await rm(root, { recursive: true, force: true }); }
}

for (const mode of ['production', 'selftest']) {
  test(`rescan plan observation is opt-in: ${mode}`, () => observe(mode));
}
