import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { childClosed, legacyHeadScript, requestMemoryStop, runAdmissionSelftest } from './suite-lock-admission-fixtures.mjs'

test('wrapper reports inner case output and child stderr', () => {
  const failure = Object.assign(new Error('command failed'), { status: 1, signal: null,
    stdout: 'not ok 1 - injected inner case\nAssertionError: injected assertion', stderr: 'injected child diagnostic' })
  assert.throws(() => runAdmissionSelftest('fixture', undefined, () => { throw failure }), (error) => {
    assert.match(error.message, /not ok 1 - injected inner case/)
    assert.match(error.message, /AssertionError: injected assertion/)
    assert.match(error.message, /injected child diagnostic/)
    assert.match(error.message, /status=1 signal=null/)
    assert.equal(error.cause, failure)
    return true
  })
})

test('captured diagnostics wait for close after exit and final data', async () => {
  const child = new EventEmitter()
  let done = false
  let output = ''
  child.on('data', (chunk) => { output += chunk })
  const ended = childClosed(child).then(() => { done = true })
  child.emit('exit', 0)
  await Promise.resolve()
  assert.equal(done, false, 'exit must not finish a diagnostic assertion before pipes close')
  child.emit('data', 'legacy release')
  child.emit('close', 0)
  await ended
  assert.equal(output, 'legacy release')
})

test('memory fixture retries busy publication and advances only its injected clock', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  const holder = { leaseId: 'fixture' }
  const state = { holders: [holder], lastStopConfirmedAt: 101000 }
  let now
  let calls = 0
  await requestMemoryStop({ read: () => state, advance: (value) => { now = value },
    watch: () => { if (++calls === 3) holder.stop = { cause: 'memory-pressure' } },
    wait: async (check) => {
      assert.equal(check(), false, 'busy publication cannot count as a stop')
      assert.equal(check(), false, 'another busy publication cannot count as a stop')
      assert.equal(check(), true, 'the published stop is the completion signal')
    } })
  assert.equal(now, state.lastStopConfirmedAt + 5001)
  assert.equal(calls, 3)
})

test('legacy head fixture freezes queue time across a controlled scheduling delay', async () => {
  let elapsed = 1000
  const date = { now: () => elapsed }
  const writes = []
  const script = legacyHeadScript({ lib: 'fixture', root: 'root', queued: 'queued', acquired: 'acquired', release: 'release' })
    .replace("import fs from 'node:fs';", '').replace(/const \{ acquireSuiteLock, releaseSuiteLock \} = await import\([^\n]+\);/, '')
  await vm.runInNewContext(`(async()=>{${script}})()`, {
    Date: date, fs: { writeFileSync: (file) => writes.push(file), existsSync: () => true },
    acquireSuiteLock: async (options) => {
      const before = date.now()
      options.onQueuePlace()
      elapsed += 600000
      assert.equal(date.now(), before, 'scheduling delay must not age the intentionally parked legacy head')
      return {}
    },
    releaseSuiteLock: () => {}, setInterval: (fn) => { queueMicrotask(fn); return 1 }, clearInterval: () => {},
  })
  assert.deepEqual(writes, ['queued', 'acquired'])
})
