// Integration: a real Node process (its unhandled-rejection exit and the timer that keeps a hung drain alive) and the real monotonic teardown clock under plan-clock mocks are what these cases check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settleHostOps, trackHostOp } from './store-host-fake.mjs';

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function hostChild(t, source) {
  const root = await mkdtemp(join(tmpdir(), 'rod-teardown-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'proof.mjs');
  const moduleUrl = new URL('./store-host-fake.mjs', import.meta.url).href;
  await writeFile(script, `import { trackHostOp, settleHostOps } from ${JSON.stringify(moduleUrl)};\n${source}\n`);
  return spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 5_000,
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root } });
}

test('a host rejection nobody handles still surfaces as an unhandled rejection', async (t) => {
  const child = await hostChild(t, `trackHostOp(Promise.reject(new Error('host-boom')));
await new Promise((resolve) => setImmediate(resolve));
await new Promise((resolve) => setImmediate(resolve));`);
  assert.ifError(child.error);
  assert.notEqual(child.status, 0, 'an unhandled host rejection let the child exit successfully');
  assert.match(child.stderr, /host-boom/);
});

test('a hung drain with nothing else alive fails with the bounded message', async (t) => {
  const child = await hostChild(t, 'trackHostOp(new Promise(() => {}));\nawait settleHostOps(50);');
  assert.ifError(child.error);
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /1 host call\(s\) still pending after 50 ms/);
});

test('a continuous stream of host calls cannot hold the drain past its bound on the real teardown clock', { timeout: 5_000 }, async (t) => {
  t.mock.method(performance, 'now', () => 0);
  // Hold expiry races inactive: only the total-deadline check can bound a stream whose calls keep settling.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let running = true;
  const produce = () => { if (running) trackHostOp(turn().then(produce)); };
  t.after(() => { running = false; });
  produce();
  try { await assert.rejects(settleHostOps(100), /host call\(s\) still pending after 100 ms/); }
  finally { running = false; await settleHostOps(); }
});
