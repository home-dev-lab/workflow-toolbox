import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { timeRegex, workDeadline } from '../scripts/regex-timing.mjs';

const workerURL = new URL('./fixtures/timing-stub.mjs', import.meta.url);
const result = { ms: null, checked: 1 };
class ScriptedPort extends EventEmitter {
  constructor(calls) { super(); this.calls = calls; this.queue = []; }
  close() { this.calls.push('port.close'); }
}

function scriptedThreads() {
  const calls = [], port1 = new ScriptedPort(calls), port2 = { transferred: 'port2' };
  class Worker extends EventEmitter {
    constructor(url, options) { super(); calls.push(['Worker', url, options]); }
    terminate() { calls.push('terminate'); return Promise.resolve(1); }
  }
  class MessageChannel { constructor() { this.port1 = port1; this.port2 = port2; } }
  const receiveMessageOnPort = (port) => {
    assert.equal(port, port1, 'the session drains its own port');
    return port.queue.length ? { message: port.queue.shift() } : undefined;
  };
  return { threads: { Worker, MessageChannel, receiveMessageOnPort }, calls, port2,
    post: (message) => port1.queue.push(message),
    deliver: () => { while (port1.queue.length) port1.emit('message', port1.queue.shift()); } };
}

function scripted(t, script, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = scriptedThreads();
  const data = { mode: 'scripted', boundMs: 1, corpus: ['sample'] };
  const promise = timeRegex(data, { workerURL, threads: s.threads, onWorker: (worker) => script(s, worker), ...options });
  return { s, promise };
}

async function settledOnce(s, promise) {
  let settled = false, value, failure;
  void promise.then((result) => { settled = true; value = result; },
    (error) => { settled = true; failure = error; });
  await Promise.resolve();
  assert.equal(settled, true, 'timing session must settle after the scripted events');
  if (failure) throw failure;
  const call = ['Worker', workerURL, { workerData: { mode: 'scripted', boundMs: 1, corpus: ['sample'], resultPort: s.port2 }, transferList: [s.port2] }];
  assert.deepEqual(s.calls, [call, 'port.close', 'terminate'], 'one worker, closed and terminated once');
  return value;
}

test('timing worker startup is outside the work deadline', async (t) => {
  const { s, promise } = scripted(t, (threads) => {
    t.mock.timers.tick(1_000);
    threads.post(result); threads.deliver();
  }, { workMs: 500 });
  assert.deepEqual(await settledOnce(s, promise), result);
});

test('timing worker ready without a result reaches the work deadline', async (t) => {
  let settled = false;
  const { s, promise } = scripted(t, (threads, worker) => {
    threads.post({ ready: true }); threads.deliver();
    worker.emit('message', { ready: true });
    t.mock.timers.tick(49);
  }, { workMs: 50 });
  void promise.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'one millisecond before the work deadline the session is still open');
  t.mock.timers.tick(1);
  assert.deepEqual(await settledOnce(s, promise), { error: 'timing worker deadline exceeded' });
});

test('timing worker without ready reaches the separate startup bound', async (t) => {
  const { s, promise } = scripted(t, () => { t.mock.timers.tick(50); }, { startupMs: 50, workMs: 10 });
  assert.deepEqual(await settledOnce(s, promise), { error: 'timing worker did not start within 50 ms' });
});

test('timing worker work backstop has a five-second floor and scales with the input', () => {
  assert.equal(workDeadline({ boundMs: 1, corpus: ['sample'] }), 5_000);
  assert.equal(workDeadline({ boundMs: 1_200, corpus: [] }), 6_000);
  assert.equal(workDeadline({ boundMs: 1, corpus: { length: 70_001 } }), 7_000.1);
});

test('timing worker queued readiness survives startup expiry while the parent is held', async (t) => {
  const { s, promise } = scripted(t, (threads) => {
    threads.post({ ready: true });
    t.mock.timers.tick(50);
    threads.post(result); threads.deliver();
  }, { startupMs: 50 });
  assert.deepEqual(await settledOnce(s, promise), result);
});

test('timing worker delivered result wins when the parent wakes past the deadline', async (t) => {
  const { s, promise } = scripted(t, (threads, worker) => {
    threads.post({ ready: true }); threads.deliver();
    worker.emit('message', { ready: true });
    threads.post(result);
    t.mock.timers.tick(1_000);
  }, { workMs: 1_000 });
  assert.deepEqual(await settledOnce(s, promise), result);
});

test('timing worker reports a compile error before ready', async (t) => {
  const { s, promise } = scripted(t, (threads) => { threads.post({ error: 'compile refused' }); threads.deliver(); });
  assert.deepEqual(await settledOnce(s, promise), { error: 'compile refused' });
});

test('timing worker exiting before a result reports its exit code in either phase', async (t) => {
  // Each phase gets a fresh session, sharing only the test's mocked timer scheduler.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const ready of [false, true]) {
    const s = scriptedThreads();
    const promise = timeRegex({ mode: 'scripted', boundMs: 1, corpus: ['sample'] }, {
      workerURL, threads: s.threads, onWorker: (worker) => {
        if (ready) worker.emit('message', { ready: true });
        worker.emit('exit', 0);
      },
    });
    assert.deepEqual(await settledOnce(s, promise), { error: 'timing worker exited 0' });
  }
});

test('timing worker accepts a terminal result before ready', async (t) => {
  const { s, promise } = scripted(t, (threads) => { threads.post(result); threads.deliver(); });
  assert.deepEqual(await settledOnce(s, promise), result);
});

test('timing worker exit drains a result still queued on its port', async (t) => {
  const { s, promise } = scripted(t, (threads, worker) => { threads.post(result); worker.emit('exit', 0); });
  assert.deepEqual(await settledOnce(s, promise), result);
});

test('timing worker error event settles with its message', async (t) => {
  const { s, promise } = scripted(t, (_threads, worker) => { worker.emit('error', new Error('worker crashed')); });
  assert.deepEqual(await settledOnce(s, promise), { error: 'worker crashed' });
});
