import { EventEmitter } from 'node:events'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createLightAdmitter, createLightAdmissionJournal, readLightAdmitterConfig, requestLightAdmission } from '../../../../plugin/bin/lib/host/lane-light-admitter.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createSuiteLockBroker, releaseConnection } from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'

const ROOT = resolve('admitter-fixture')
const COMMAND = join(ROOT, 'admitter')
const CONFIG = { version: 1, command: COMMAND, args: ['fixed-argument'], timeoutS: 2 }
const REQUEST = { argv: ['tool', 'argument with spaces'], waitS: 8, light: true }
// The admitter reads O_NOFOLLOW and O_NONBLOCK from its injected fs; Node on Windows defines neither.
const posixConstants = { ...constants, O_NOFOLLOW: 0o400000, O_NONBLOCK: 0o4000 }
const windowsConstants = { ...constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined }
const brokerDoubles = vi.hoisted(() => ({ done: vi.fn(), acquire: vi.fn(), release: vi.fn() }))

vi.mock('../../../../plugin/bin/lib/host/suite-lock-offload-race.mjs', () => ({ acquireOffloadRace: brokerDoubles.acquire }))
vi.mock('../../../../plugin/bin/lib/host/suite-lock-broker-journal.mjs', async (importOriginal) => ({
  ...await importOriginal<object>(), releaseBrokerJournalLease: brokerDoubles.release,
}))
vi.mock('../../../../plugin/bin/lib/host/lane-suite-queue.mjs', async (importOriginal) => {
  const original = await importOriginal<{ createBrokerQueueState: (id: unknown) => { track: () => { done: () => void } } }>()
  return { ...original, createBrokerQueueState: (id: unknown) => {
    const queue = original.createBrokerQueueState(id)
    const track = queue.track
    queue.track = () => {
      const entry = track()
      return { ...entry, done: () => { brokerDoubles.done(); entry.done() } }
    }
    return queue
  } }
})

class ChildDouble extends EventEmitter {
  pid: number | undefined = 456
  stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() })
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kill = vi.fn()
  answer(line: string) { this.stdout.emit('data', Buffer.from(line)) }
}

function fixture(platformConstants: Record<string, number | undefined> = posixConstants) {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  brokerDoubles.done.mockClear(); brokerDoubles.acquire.mockReset()
  brokerDoubles.release.mockReset(); brokerDoubles.release.mockReturnValue(true)
  const child = new ChildDouble()
  const written: string[] = []
  const io = {
    constants: platformConstants,
    openSync: vi.fn<(file: unknown, flags: number) => number>(() => 17), closeSync: vi.fn(),
    lstatSync: vi.fn<() => { isSymbolicLink: () => boolean }>(() => ({ isSymbolicLink: () => false })),
    fstatSync: vi.fn<(fd: number) => { uid: number; mode: number; isFile: () => boolean }>(() => ({ uid: 42, mode: 0o700, isFile: () => true })),
    readFileSync: vi.fn<(...args: unknown[]) => string>(() => JSON.stringify(CONFIG)),
    statSync: vi.fn<(file?: unknown) => { uid: number; mode: number; isFile: () => boolean }>(() => ({ uid: 42, mode: 0o700, isFile: () => true })),
    accessSync: vi.fn(), mkdirSync: vi.fn(),
    appendFileSync: vi.fn<(...args: unknown[]) => void>((_file, row) => { written.push(String(row)) }),
  }
  const deps = { fs: io, spawn: vi.fn(() => child), getuid: () => 42, stderr: vi.fn(), pid: 123, processState: { journalFailed: false },
    clock: { now: () => Date.now(), setTimeout, clearTimeout } }
  const request = () => requestLightAdmission({ config: CONFIG, label: 'lane', request: REQUEST, deps })
  const admit = createLightAdmitter({ root: ROOT, label: 'lane', deps })
  const rows = () => written.map((row) => JSON.parse(row))
  return { child, io, deps, request, admit, rows }
}

// fixture() installs Vitest fake timers at instant 1000 and the file never returns to real timers, so the
// injected clock and every timer reach only the fake clock; the one fixture-less case uses no clock.
afterEach(() => { vi.clearAllTimers() })

function brokerFixture(start = true) {
  const f = fixture()
  const server = createSuiteLockBroker({ lightAdmitterDeps: f.deps, maxHoldS: 2, stopGraceS: 1,
    env: { WT_SUITE_LOCK_DIR: ROOT, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' } })
  // The queue path wraps socket.write (hold-bound observer); assertions read the original sink.
  const write = vi.fn()
  const socket = Object.assign(new EventEmitter(), { write, end: vi.fn(), destroy: vi.fn(), destroyed: false })
  server.emit('connection', socket)
  if (start) socket.emit('data', Buffer.from(`${JSON.stringify(REQUEST)}\n`))
  return { ...f, server, socket, write }
}

describe('pending broker cancellation', () => {
  it('terminates on socket close before ending stdin and journals cancellation without a grant', async () => {
    const f = brokerFixture(); f.socket.emit('close')
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    f.child.answer('ADMITTED late\n'); await vi.advanceTimersByTimeAsync(0)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.rows()).toEqual([expect.objectContaining({ event: 'queued', reason: 'cancelled' })])
    expect(brokerDoubles.acquire).not.toHaveBeenCalled()
    f.child.emit('exit', null, 'SIGTERM')
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
    expect(f.child.kill.mock.invocationCallOrder[0]).toBeLessThan(f.child.stdin.end.mock.invocationCallOrder[0]!)
    expect(brokerDoubles.done).toHaveBeenCalledOnce()
  })

  it('records admitted then cancelled release when the answer preceded cancellation', async () => {
    const f = brokerFixture(); f.child.answer('ADMITTED racing\n'); f.socket.emit('close')
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.rows()).toEqual([
      expect.objectContaining({ event: 'admitted', id: 'racing' }),
      expect.objectContaining({ event: 'released', id: 'racing', reason: 'cancelled' }),
    ])
    f.child.emit('exit', 0, null)
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
  })

})

describe('pending broker releaseAll', () => {
  it('finishes releaseAll during pending admission exactly once, including a later socket close', async () => {
    const f = brokerFixture(); expect(f.server.releaseAll()).toBe(true)
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.done).toHaveBeenCalledOnce()
    f.socket.emit('close')
    expect(brokerDoubles.done).toHaveBeenCalledOnce()
    expect(f.write).not.toHaveBeenCalled()
    f.child.emit('close', null, 'SIGTERM')
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
  })
})

describe('pending cancellation escalation', () => {
  it('kills a cancellation survivor after five seconds and keeps stdin open until exit', async () => {
    const f = brokerFixture(); f.socket.emit('close')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.rows()).toEqual([expect.objectContaining({ event: 'queued', reason: 'cancelled' })])
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    await vi.advanceTimersByTimeAsync(4999)
    expect(f.child.kill).toHaveBeenCalledOnce(); expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled()
    f.child.emit('exit', null, 'SIGKILL')
    expect(f.child.stdin.end).toHaveBeenCalledOnce(); expect(brokerDoubles.done).toHaveBeenCalledOnce()
  })

  it('preserves cancellation and escalation when SIGTERM synchronously emits EPERM', async () => {
    const f = brokerFixture()
    f.child.kill.mockImplementation((signal) => {
      if (signal === 'SIGTERM') f.child.emit('error', new Error('EPERM'))
    })
    f.socket.emit('close'); await vi.advanceTimersByTimeAsync(0)
    expect(f.rows().filter((row) => row.event === 'queued')).toEqual([
      expect.objectContaining({ reason: 'cancelled' }),
    ])
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toEqual([
      expect.objectContaining({ reason: 'child error: EPERM' }),
    ])
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled()
    expect(brokerDoubles.acquire).not.toHaveBeenCalled()
    f.child.emit('exit', null, 'SIGKILL'); expect(f.child.stdin.end).toHaveBeenCalledOnce()
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toHaveLength(1)
  })
})

describe('late queue lease after releaseAll', () => {
  it('releases a late lease once, finishes tracking once, and never grants it', async () => {
    const f = brokerFixture(false)
    let resolveLease!: (lease: object) => void
    brokerDoubles.acquire.mockImplementation(() => new Promise((resolve) => { resolveLease = resolve }))
    f.socket.emit('data', Buffer.from(`${JSON.stringify({ ...REQUEST, light: false })}\n`))
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce()
    expect(f.server.releaseAll()).toBe(true)
    const lease = { holder: { leaseId: 'late-lease' } }
    resolveLease(lease); await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.release).toHaveBeenCalledExactlyOnceWith(lease); expect(brokerDoubles.done).toHaveBeenCalledOnce()
    expect(f.write).not.toHaveBeenCalled()
    f.socket.emit('close'); expect(f.server.releaseAll()).toBe(true)
    expect(brokerDoubles.release).toHaveBeenCalledOnce(); expect(brokerDoubles.done).toHaveBeenCalledOnce()
  })
})

describe('pending queue cancellation', () => {
  it('finishes releaseAll during queue acquisition exactly once before and after socket close', async () => {
    const f = brokerFixture(false)
    brokerDoubles.acquire.mockImplementation((_acquire, _release, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' })))
    }))
    f.socket.emit('data', Buffer.from(`${JSON.stringify({ ...REQUEST, light: false })}\n`))
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce()
    expect(f.server.releaseAll()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.done).toHaveBeenCalledOnce()
    f.socket.emit('close'); expect(brokerDoubles.done).toHaveBeenCalledOnce()
    expect(f.write).not.toHaveBeenCalled()
  })
})

describe('resource holds in the broker', () => {
  it('preserves the granted socket after child death until its hold bound and grace', async () => {
    const f = brokerFixture(); f.child.answer('ADMITTED bounded\n')
    await vi.advanceTimersByTimeAsync(0)
    f.child.emit('exit', 7, null)
    expect(f.write.mock.calls).toEqual([['granted bounded\n']])
    expect(f.socket.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1999); expect(f.write).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1); expect(f.write.mock.calls[1]?.[0]).toContain('hold bound:')
    await vi.advanceTimersByTimeAsync(999); expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.child.stdin.end).toHaveBeenCalledOnce(); expect(f.socket.destroy).toHaveBeenCalledOnce()
    expect(f.rows()).toContainEqual(expect.objectContaining({ event: 'released', id: 'bounded' }))
  })

  it('releases on socket close and through releaseAll', async () => {
    for (const mode of ['close', 'releaseAll']) {
      const f = brokerFixture(); f.child.answer('ADMITTED resource\n'); await vi.advanceTimersByTimeAsync(0)
      if (mode === 'close') f.socket.emit('close')
      else expect(f.server.releaseAll()).toBe(true)
      expect(f.child.stdin.end).toHaveBeenCalledOnce()
      expect(f.rows()).toContainEqual(expect.objectContaining({ event: 'released', id: 'resource' }))
    }
  })
})

describe('light admitter config', () => {
  it('is off without a switch, without logging or spawning', async () => {
    const f = fixture()
    f.io.readFileSync.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })
    expect(readLightAdmitterConfig(ROOT, f.deps)).toEqual({ off: true })
    expect(await f.admit(REQUEST)).toEqual({ admitted: false })
    expect(f.deps.stderr).not.toHaveBeenCalled(); expect(f.rows()).toEqual([])
    expect(f.deps.spawn).not.toHaveBeenCalled()
  })

  it('defaults the answer timeout and re-reads the switch on every eligible request', async () => {
    const f = fixture()
    f.io.readFileSync.mockReturnValue(JSON.stringify({ ...CONFIG, timeoutS: undefined }))
    expect(readLightAdmitterConfig(ROOT, f.deps)).toMatchObject({ config: { timeoutS: 10 } })
    const first = f.admit(REQUEST); f.child.answer('QUEUE busy\n'); await first
    f.io.readFileSync.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })
    expect(await f.admit(REQUEST)).toEqual({ admitted: false })
    expect(f.deps.spawn).toHaveBeenCalledOnce()
  })

  it.each([
    ['invalid JSON', '{'], ['wrong version', { ...CONFIG, version: 2 }],
    ['relative command', { ...CONFIG, command: 'relative' }], ['missing command', { ...CONFIG, command: null }],
    ['invalid args', { ...CONFIG, args: [1] }], ['missing args', { ...CONFIG, args: undefined }],
    ['short timeout', { ...CONFIG, timeoutS: 0 }], ['long timeout', { ...CONFIG, timeoutS: 61 }],
    ['fractional timeout', { ...CONFIG, timeoutS: 1.5 }],
    ['null timeout', { ...CONFIG, timeoutS: null }],
  ])('queues %s with only one warning and config-invalid row per broker', async (_name, config) => {
    const f = fixture()
    f.io.readFileSync.mockReturnValue(typeof config === 'string' ? config : JSON.stringify(config))
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false, reason: expect.any(String) })
    await f.admit(REQUEST)
    expect(f.deps.stderr).toHaveBeenCalledOnce()
    expect(f.rows()).toEqual([expect.objectContaining({ event: 'config-invalid' })])
    expect(f.deps.spawn).not.toHaveBeenCalled()
  })
})

describe('light admitter file trust', () => {
  it.each(['config', 'command'])('rejects every unsafe %s file', async (target) => {
    for (const bad of [{ uid: 43 }, { mode: 0o720 }, { mode: 0o702 }, { isFile: () => false }]) {
      const f = fixture()
      const stat = target === 'config' ? f.io.fstatSync : f.io.statSync
      stat.mockImplementation(() => ({ uid: 42, mode: 0o700, isFile: () => true, ...bad }))
      expect(await f.admit(REQUEST)).toMatchObject({ admitted: false, reason: expect.any(String) })
      await f.admit(REQUEST)
      expect(f.deps.stderr).toHaveBeenCalledOnce(); expect(f.rows()).toHaveLength(1)
      expect(f.deps.spawn).not.toHaveBeenCalled()
    }
  })

  it('queues an unavailable uid, unreadable switch, missing command, and non-executable command', async () => {
    const changes = [
      (f: ReturnType<typeof fixture>) => { f.deps.getuid = () => undefined as unknown as number },
      (f: ReturnType<typeof fixture>) => { f.io.readFileSync.mockImplementation(() => { throw new Error('unreadable') }) },
      (f: ReturnType<typeof fixture>) => { f.io.statSync.mockImplementation(() => { throw new Error('missing command') }) },
      (f: ReturnType<typeof fixture>) => { f.io.accessSync.mockImplementation(() => { throw new Error('not executable') }) },
    ]
    for (const change of changes) {
      const f = fixture(); change(f)
      // Recreate the broker to capture the replaced uid dependency.
      const admit = createLightAdmitter({ root: ROOT, deps: f.deps })
      expect(await admit(REQUEST)).toMatchObject({ admitted: false, reason: expect.any(String) })
      expect(f.deps.spawn).not.toHaveBeenCalled()
    }
  })

  it('never reads the switch for non-light or offload requests', async () => {
    const f = fixture()
    for (const request of [{ ...REQUEST, light: false }, { ...REQUEST, light: 1 }, { ...REQUEST, offload: {} }]) {
      expect(await f.admit(request)).toEqual({ admitted: false })
    }
    expect(f.io.readFileSync).not.toHaveBeenCalled()
  })
})

describe('light admitter wire protocol', () => {
  it('grants a valid split answer and sends lane data only through the open stdin', async () => {
    const f = fixture(); const result = f.request()
    f.child.answer('ADMIT'); f.child.answer('TED valid._-1\nignored\n')
    expect(await result).toMatchObject({ admitted: true, id: 'valid._-1' })
    expect(f.deps.spawn).toHaveBeenCalledWith(COMMAND, CONFIG.args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    expect(f.child.stdin.write).toHaveBeenCalledWith(`${JSON.stringify({ version: 1, label: 'lane', argv: REQUEST.argv, waitS: 8 })}\n`)
    expect(f.child.stdin.end).not.toHaveBeenCalled()
  })

  it.each(['', 'bad/id', 'a'.repeat(65), 'has space', 'ok\r'])('queues invalid admitted id %j', async (id) => {
    const f = fixture(); const result = f.request(); f.child.answer(`ADMITTED ${id}\n`)
    expect(await result).toMatchObject({ admitted: false, reason: 'invalid answer' })
    expect(f.child.stdin.end).toHaveBeenCalledOnce(); expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('journals a queue reason and never treats it as admission', async () => {
    const f = fixture(); const result = f.admit(REQUEST); f.child.answer('QUEUE resources busy\n')
    expect(await result).toMatchObject({ admitted: false, reason: 'resources busy' })
    expect(f.rows()).toContainEqual({ ts: 1000, event: 'queued', label: 'lane', reason: 'resources busy' })
  })

  it.each(['QUEUE ' + 'r'.repeat(201), 'unexpected', 'ADMITTED id extra'])('queues malformed first line %j', async (line) => {
    const f = fixture(); const result = f.request(); f.child.answer(`${line}\nADMITTED later\n`)
    expect(await result).toMatchObject({ admitted: false, reason: 'invalid answer' })
  })

  it('queues an overlong first line without waiting for a newline', async () => {
    const f = fixture(); const result = f.request(); f.child.answer('a'.repeat(65537))
    expect(await result).toMatchObject({ admitted: false, reason: 'answer exceeds 64 KiB' })
  })

  it('ignores later output, keeping the original grant', async () => {
    const f = fixture(); const result = f.request(); f.child.answer('ADMITTED first\n')
    f.child.answer('QUEUE later\n' + 'a'.repeat(100_000))
    expect(await result).toMatchObject({ admitted: true, id: 'first' })
    expect(f.child.kill).not.toHaveBeenCalled()
  })
})

describe('light admitter failures', () => {
  it('queues an exit before the first complete line', async () => {
    const f = fixture(); const result = f.request(); f.child.answer('ADMITTED partial'); f.child.emit('exit', 2, null)
    expect(await result).toMatchObject({ admitted: false, reason: 'exit before answer' })
    expect(f.child.kill).not.toHaveBeenCalled()
  })

  it('queues a spawn error event and a synchronous spawn exception', async () => {
    const f = fixture(); f.child.pid = undefined
    const result = f.request(); f.child.emit('error', new Error('failed'))
    expect(await result).toMatchObject({ admitted: false, reason: 'spawn error: failed' })
    f.deps.spawn.mockImplementation(() => { throw new Error('thrown') })
    expect(await f.request()).toMatchObject({ admitted: false, reason: 'spawn error: thrown' })
  })

  it('times out, ends stdin, sends TERM immediately, and KILL exactly five seconds later', async () => {
    const f = fixture(); const result = f.request()
    await vi.advanceTimersByTimeAsync(1999); expect(f.child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ admitted: false, reason: 'timeout' })
    expect(f.child.stdin.end).toHaveBeenCalledOnce(); expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    await vi.advanceTimersByTimeAsync(4999); expect(f.child.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1); expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
  })

  it('cancels timeout escalation when the child exits', async () => {
    const f = fixture(); const result = f.request(); await vi.advanceTimersByTimeAsync(2000); await result
    f.child.emit('exit', null, 'SIGTERM'); await vi.advanceTimersByTimeAsync(5000)
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
  })
})

describe('light admitter descriptor identity', () => {
  it('opens a FIFO nonblocking and rejects it before any content read', async () => {
    const f = fixture(); f.io.fstatSync.mockReturnValue({ uid: 42, mode: 0o600, isFile: () => false })
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(f.rows()).toContainEqual(expect.objectContaining({ event: 'config-invalid' }))
    expect(f.io.openSync.mock.calls[0]?.[1]).toBe(posixConstants.O_RDONLY | posixConstants.O_NOFOLLOW | posixConstants.O_NONBLOCK)
    expect(f.io.readFileSync).not.toHaveBeenCalled(); expect(f.io.closeSync).toHaveBeenCalledWith(17)
    expect(f.deps.spawn).not.toHaveBeenCalled()
  })

  it('rejects a symlink without reading or spawning', async () => {
    const f = fixture()
    f.io.openSync.mockImplementation(() => { throw Object.assign(new Error('symbolic link'), { code: 'ELOOP' }) })
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(f.rows()).toContainEqual(expect.objectContaining({ event: 'config-invalid' }))
    expect(f.io.readFileSync).not.toHaveBeenCalled(); expect(f.deps.spawn).not.toHaveBeenCalled()
  })

  it('checks ownership and permissions on the descriptor and reads that descriptor before closing it', () => {
    const f = fixture()
    expect(readLightAdmitterConfig(ROOT, f.deps)).toMatchObject({ config: CONFIG })
    expect(f.io.fstatSync).toHaveBeenCalledWith(17)
    expect(f.io.statSync.mock.calls).toEqual([[COMMAND]])
    expect(f.io.readFileSync.mock.calls).toEqual([[17, 'utf8']])
    expect(f.io.fstatSync.mock.invocationCallOrder[0]).toBeLessThan(f.io.readFileSync.mock.invocationCallOrder[0]!)
    expect(f.io.readFileSync.mock.invocationCallOrder[0]).toBeLessThan(f.io.closeSync.mock.invocationCallOrder[0]!)
  })

})

describe('light admitter child process errors', () => {
  it('absorbs a later missing-stdio spawn error and admits a subsequent request', async () => {
    const f = fixture(); const missing = new ChildDouble()
    Object.assign(missing, { pid: undefined, stdin: undefined, stdout: undefined, stderr: undefined })
    f.deps.spawn.mockReturnValueOnce(missing)
    const delivered = vi.fn(() => missing.emit('error', new Error('EMFILE')))
    const pending = f.admit(REQUEST); setTimeout(delivered, 0)
    expect(await pending).toMatchObject({ admitted: false, reason: 'spawn error: missing stdio' })
    expect(missing.listenerCount('error')).toBe(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(delivered).toHaveReturnedWith(true)
    expect(missing.kill).not.toHaveBeenCalled()
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toEqual([
      expect.objectContaining({ reason: 'spawn error: EMFILE' }),
    ])
    const later = f.admit(REQUEST); f.child.answer('ADMITTED recovered\n')
    const grant = await later
    expect(grant).toMatchObject({ admitted: true, id: 'recovered' }); grant.hold.release()
  })

  it('takes the broker queue after a spawn returns no streams or pid', async () => {
    const f = brokerFixture(false)
    Object.assign(f.child, { pid: undefined, stdin: undefined, stdout: undefined, stderr: undefined })
    brokerDoubles.acquire.mockImplementation(() => new Promise(() => {}))
    f.socket.emit('data', Buffer.from(`${JSON.stringify(REQUEST)}\n`)); await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce(); expect(f.write).not.toHaveBeenCalled()
    expect(f.child.emit('error', new Error('ENFILE'))).toBe(true)
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toHaveLength(1)
    expect(f.child.kill).not.toHaveBeenCalled(); f.socket.emit('close')
  })
})

describe('live admitter error lifecycle', () => {
  it('queues a live child error once and still escalates TERM to KILL', async () => {
    const f = fixture(); const pending = f.admit(REQUEST)
    f.child.emit('error', new Error('EPERM')); f.child.emit('error', new Error('again'))
    expect(await pending).toMatchObject({ admitted: false, reason: 'child error: EPERM' })
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toEqual([
      expect.objectContaining({ reason: 'child error: EPERM' }),
    ])
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    f.child.emit('exit', null, 'SIGKILL'); expect(vi.getTimerCount()).toBe(0)
  })

  it('retains a live hold and release timers after a post-answer child error', async () => {
    const f = fixture(); const pending = f.admit(REQUEST); f.child.answer('ADMITTED alive\n')
    const grant = await pending
    grant.hold.release(); f.child.emit('error', new Error('EPERM'))
    expect(grant).toMatchObject({ admitted: true, id: 'alive' })
    await vi.advanceTimersByTimeAsync(10_000); expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
    await vi.advanceTimersByTimeAsync(5000); expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toHaveLength(1)
    f.child.emit('exit', null, 'SIGKILL')
  })
})

describe('light admitter portable path checks', () => {
  it('uses path checks as well as descriptor checks when no-follow is unavailable', async () => {
    const f = fixture(); Object.assign(f.io, { constants: { ...constants, O_NOFOLLOW: undefined } })
    f.io.lstatSync.mockReturnValue({ isSymbolicLink: () => true })
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(f.io.openSync).not.toHaveBeenCalled(); expect(f.deps.spawn).not.toHaveBeenCalled()
  })

  it('checks the switch by path before opening it where Node defines no O_NOFOLLOW, as on Windows', () => {
    const f = fixture(windowsConstants), file = join(ROOT, 'light-admitter.json')
    expect(readLightAdmitterConfig(ROOT, f.deps)).toMatchObject({ config: CONFIG })
    expect(f.io.lstatSync.mock.calls).toEqual([[file]])
    expect(f.io.statSync.mock.calls).toEqual([[file], [COMMAND]])
    expect(f.io.openSync.mock.calls).toEqual([[file, constants.O_RDONLY]])
    expect(f.io.statSync.mock.invocationCallOrder[0]).toBeLessThan(f.io.openSync.mock.invocationCallOrder[0]!)
  })
})

describe('light admitter errors after a queue answer', () => {
  it('journals a later stream error once after a queue answer has settled', async () => {
    const f = fixture(); const pending = f.admit(REQUEST); f.child.answer('QUEUE busy\n'); await pending
    f.child.stdout.emit('error', new Error('broken pipe')); f.child.stderr.emit('error', new Error('second error'))
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toEqual([
      expect.objectContaining({ reason: 'stdout error: broken pipe' }),
    ])
  })
})

describe('light admitter deadline and cleanup', () => {
  it.each([3000, 3001])('rejects an answer at absolute time %i without running the timeout callback', async (now) => {
    const f = fixture(); const result = f.admit(REQUEST)
    vi.setSystemTime(now); f.child.answer('ADMITTED late\n')
    expect(await result).toMatchObject({ admitted: false, reason: 'timeout' })
    expect(f.rows().some((row) => row.event === 'admitted')).toBe(false)
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it.each(['stdout', 'stderr'] as const)('handles %s errors before the answer by taking the queue path', async (stream) => {
    const f = brokerFixture(); f.child[stream].emit('error', new Error('broken pipe'))
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce()
    expect(f.rows()).toContainEqual(expect.objectContaining({ event: 'queued', reason: `${stream} error: broken pipe` }))
    expect(f.write).not.toHaveBeenCalled()
    f.child.emit('exit', 1, null); f.socket.emit('close')
  })

})

describe('light admitter stream and timer cleanup', () => {
  it('journals post-answer stream errors once without changing the admission', async () => {
    const f = fixture(); const pending = f.admit(REQUEST); f.child.answer('ADMITTED held\n')
    expect(await pending).toMatchObject({ admitted: true })
    f.child.stdout.emit('error', new Error('broken pipe')); f.child.stderr.emit('error', new Error('second error'))
    expect(f.rows().filter((row) => row.event === 'admitter-error')).toEqual([
      expect.objectContaining({ id: 'held', reason: 'stdout error: broken pipe' }),
    ])
  })

  it('clears all timers after a spawn error without exit', async () => {
    const f = fixture(); f.child.pid = undefined
    const pending = f.request(); f.child.emit('error', new Error('failed'))
    expect(await pending).toMatchObject({ admitted: false, reason: 'spawn error: failed' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['exit', 'close'])('clears termination timers on child %s without advancing past them', async (event) => {
    const f = fixture(); const pending = f.request()
    await vi.advanceTimersByTimeAsync(2000); await pending
    expect(vi.getTimerCount()).toBe(1)
    f.child.emit(event, null, 'SIGTERM')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('light admitter hold and journal', () => {
  it('releases a resource lease without invoking queue release', () => {
    const release = vi.fn(() => true)
    const resourceRelease = vi.fn(() => true)
    const state = { lease: { resourceHold: { release: resourceRelease } }, controller: new AbortController(),
      queue: { releasing: vi.fn(), done: vi.fn() }, broker: { releases: new Set() }, release: vi.fn() }
    expect(releaseConnection(state, release)).toBe(true)
    expect(releaseConnection(state, release)).toBe(true)
    expect(resourceRelease).toHaveBeenCalledOnce(); expect(release).not.toHaveBeenCalled()
    expect(state.controller.signal.aborted).toBe(true)
  })

  it('releases idempotently with a ten-second grace then TERM and five-second KILL', async () => {
    const f = fixture(); const result = f.admit(REQUEST); f.child.answer('ADMITTED hold\n')
    const grant = await result
    await vi.advanceTimersByTimeAsync(123)
    expect(grant.hold.release()).toBe(true); expect(grant.hold.release()).toBe(true)
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(9999); expect(f.child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1); expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    await vi.advanceTimersByTimeAsync(4999); expect(f.child.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1); expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(f.rows().filter((row) => row.event === 'released')).toEqual([
      { ts: 1123, event: 'released', label: 'lane', id: 'hold', heldMs: 123, reason: '' },
    ])
  })
})

describe('light admitter journal lifecycle', () => {
  it('retains the grant and journals a held child exit with only the last 2 KiB of stderr', async () => {
    const f = fixture(); const result = f.admit(REQUEST); f.child.answer('ADMITTED held\n')
    const grant = await result
    f.child.stderr.emit('data', Buffer.from('x'.repeat(3000) + 'tail'))
    f.child.emit('exit', 7, null)
    expect(grant).toMatchObject({ admitted: true, id: 'held' })
    expect(f.rows()).toContainEqual({ ts: 1000, event: 'admitter-exited-while-held', label: 'lane', id: 'held', exit: 7,
      reason: 'x'.repeat(2044) + 'tail' })
    expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled()
    grant.hold.release(); await vi.advanceTimersByTimeAsync(20_000)
    expect(f.child.kill).not.toHaveBeenCalled()
  })

  it('records an exit that races the admission continuation exactly once', async () => {
    const f = fixture(); const result = f.admit(REQUEST)
    f.child.answer('ADMITTED racing\n'); f.child.emit('exit', 9, null)
    expect(await result).toMatchObject({ admitted: true })
    expect(f.rows().filter((row) => row.event === 'admitter-exited-while-held')).toHaveLength(1)
  })
})

describe('failed admission journal cancellation', () => {
  it('cancels the hold and takes the queue when the admitted append fails', async () => {
    const f = brokerFixture(false)
    brokerDoubles.acquire.mockImplementation(() => new Promise(() => {}))
    f.io.appendFileSync.mockImplementation(() => { throw new Error('disk full') })
    f.socket.emit('data', Buffer.from(`${JSON.stringify(REQUEST)}\n`)); f.child.answer('ADMITTED unrecorded\n')
    await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce()
    expect(f.write).not.toHaveBeenCalled()
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']])
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000); expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(f.child.stdin.end).not.toHaveBeenCalled()
    f.child.emit('exit', null, 'SIGKILL')
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
    expect(f.child.kill.mock.invocationCallOrder[0]).toBeLessThan(f.child.stdin.end.mock.invocationCallOrder[0]!)
    f.socket.emit('close')
  })
})

describe('light admitter journal identity', () => {
  it('uses an append-only pid/start/sequence journal path per broker writer', () => {
    const f = fixture()
    const first = createLightAdmissionJournal({ root: ROOT, label: 'one', deps: f.deps })
    vi.setSystemTime(2000)
    const second = createLightAdmissionJournal({ root: ROOT, label: 'two', deps: { ...f.deps, pid: 124 } })
    first('queued', { reason: 'busy' }); first('released'); second('queued')
    const calls = f.io.appendFileSync.mock.calls
    expect(calls[0]?.[0]).toMatch(/[/\\]light-admission\.d[/\\]123-1000-\d+\.jsonl$/)
    expect(calls[1]?.[0]).toBe(calls[0]?.[0])
    expect(calls[2]?.[0]).toMatch(/[/\\]light-admission\.d[/\\]124-2000-\d+\.jsonl$/)
    expect(calls[0]?.[2]).toEqual({ flag: 'a', mode: 0o600 })
    expect(f.rows().map((row) => row.label)).toEqual(['one', 'one', 'two'])
  })
})

describe('light admitter journal failure latch', () => {
  it('disables later spawns after a queued append writes a prefix and throws', async () => {
    const f = fixture(); let stored = ''
    f.io.appendFileSync.mockImplementation((_file, row) => {
      stored += String(row).slice(0, 5); throw new Error('disk full')
    })
    const pending = f.admit(REQUEST); f.child.answer('QUEUE busy\n')
    expect(await pending).toMatchObject({ admitted: false, reason: 'busy' })
    expect(stored).toBe('{"ts"')
    f.io.appendFileSync.mockImplementation((_file, row) => { stored += String(row) })
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(f.deps.spawn).toHaveBeenCalledOnce()
    expect(f.deps.stderr).toHaveBeenCalledOnce()
    expect(f.deps.stderr.mock.calls[0]?.[0]).toContain('disabled after journal append failure')
    expect(f.io.appendFileSync).toHaveBeenCalledOnce(); expect(stored).toBe('{"ts"')
  })

})

describe('process-wide light admitter journals', () => {
  it('uses different sequence names for writers created in the same millisecond', () => {
    const f = fixture()
    const first = createLightAdmissionJournal({ root: ROOT, label: 'one', deps: f.deps })
    const second = createLightAdmissionJournal({ root: ROOT, label: 'two', deps: f.deps })
    first('queued'); second('queued')
    const files = f.io.appendFileSync.mock.calls.map(([file]) => String(file))
    expect(files[0]).toMatch(/[/\\]123-1000-\d+\.jsonl$/)
    expect(files[1]).toMatch(/[/\\]123-1000-\d+\.jsonl$/)
    expect(files[0]).not.toBe(files[1])
  })

  it('queues a second broker without spawning after a shared writer tears a row', async () => {
    const f = brokerFixture(false)
    const writer = createLightAdmitter({ root: ROOT, label: 'other', deps: f.deps })
    let stored = ''
    f.io.appendFileSync.mockImplementation((_file, row) => {
      stored += String(row).slice(0, 5); throw new Error('disk full')
    })
    const pending = writer(REQUEST); f.child.answer('QUEUE busy\n'); await pending
    expect(stored).toBe('{"ts"')
    f.io.appendFileSync.mockImplementation((_file, row) => { stored += String(row) })
    brokerDoubles.acquire.mockImplementation(() => new Promise(() => {}))
    f.socket.emit('data', Buffer.from(`${JSON.stringify(REQUEST)}\n`)); await vi.advanceTimersByTimeAsync(0)
    expect(brokerDoubles.acquire).toHaveBeenCalledOnce(); expect(f.write).not.toHaveBeenCalled()
    expect(f.deps.spawn).toHaveBeenCalledOnce(); expect(f.io.appendFileSync).toHaveBeenCalledOnce()
    expect(f.rows()).toEqual([]); expect(stored).toBe('{"ts"')
    expect(f.deps.stderr).toHaveBeenCalledOnce()
    const disabled = createLightAdmissionJournal({ root: ROOT, label: 'later', deps: f.deps })
    expect(disabled('queued')).toBe(false); expect(f.deps.stderr).toHaveBeenCalledOnce()
    f.child.emit('exit', 0, null); f.socket.emit('close')
  })
})

describe('light admitter journal event failures', () => {
  it.each(['released', 'admitter-error', 'config-invalid', 'admitted', 'admitter-exited-while-held'])('disables admission after a failed %s append', async (event) => {
    const f = fixture()
    f.io.appendFileSync.mockImplementation((_file, row) => {
      if (JSON.parse(String(row)).event === event) throw new Error('disk full')
    })
    if (event === 'config-invalid') {
      f.io.readFileSync.mockReturnValue('{'); await f.admit(REQUEST)
    } else {
      const pending = f.admit(REQUEST); f.child.answer('ADMITTED held\n'); const result = await pending
      if (event === 'released') result.hold.release()
      if (event === 'admitter-error') f.child.stdout.emit('error', new Error('broken pipe'))
      if (event === 'admitter-exited-while-held') f.child.emit('exit', 1, null)
    }
    const count = f.deps.spawn.mock.calls.length
    f.io.readFileSync.mockReturnValue(JSON.stringify(CONFIG)); f.io.appendFileSync.mockReset()
    expect(await f.admit(REQUEST)).toMatchObject({ admitted: false })
    expect(f.deps.spawn).toHaveBeenCalledTimes(count)
    expect(f.deps.stderr.mock.calls.filter(([line]) => line.includes('disabled after'))).toHaveLength(1)
  })
})
