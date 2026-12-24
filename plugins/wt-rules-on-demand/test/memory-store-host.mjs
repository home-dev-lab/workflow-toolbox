import { beforeEach } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { removeSandbox, settleHostOps as drain } from './store-host-fake.mjs';

export * from './store-host-fake.mjs';

// Memory IO settles on event-loop turns, without elapsed-time deadlines.
const clock = { now: () => 0, expiry: () => ({ promise: new Promise(() => {}), cancel() {} }) };
export const settleHostOps = () => drain(10_000, clock);
export async function sandboxRoot(t, prefix) {
  const root = await mkdtemp(join('/tmp', prefix));
  t.after(() => removeSandbox(root, { clock }));
  return root;
}

beforeEach((t) => { t.mock.method(performance, 'now', () => 0); });
