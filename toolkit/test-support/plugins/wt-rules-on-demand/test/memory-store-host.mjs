// The store fixtures of store-host-fake.mjs, torn down on a clock that never moves: a call that never settles leaves
// the case pending, which node:test reports, instead of failing it after ten real seconds.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach } from 'node:test';
import { removeSandbox, settleHostOps as settle } from './store-host-fake.mjs';

export * from './store-host-fake.mjs';

const LIMIT_MS = 10_000;
const clock = Object.freeze({ now: () => 0, expiry: () => ({ promise: new Promise(() => {}), cancel() {} }) });
export const settleHostOps = () => settle(LIMIT_MS, clock);

export async function sandboxRoot(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => removeSandbox(root, { clock }));
  return root;
}

beforeEach((t) => { t.mock.method(performance, 'now', () => 0); });
