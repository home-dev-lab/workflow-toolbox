import { EventEmitter } from 'node:events'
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

class ChildDouble extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() })
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kill = vi.fn()
  answer(line: string) { this.stdout.emit('data', Buffer.from(line)) }
}

function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  const child = new ChildDouble()
  const io = {
    readFileSync: vi.fn<(...args: unknown[]) => string>(() => JSON.stringify(CONFIG)),
    statSync: vi.fn<(file?: unknown) => { uid: number; mode: number; isFile: () => boolean }>(() => ({ uid: 42, mode: 0o700, isFile: () => true })),
    accessSync: vi.fn(), mkdirSync: vi.fn(),
    appendFileSync: vi.fn<(...args: unknown[]) => void>(),
  }
  const deps = { fs: io, spawn: vi.fn(() => child), getuid: () => 42, stderr: vi.fn(), pid: 123,
    clock: { now: () => Date.now(), setTimeout, clearTimeout } }
  const request = () => requestLightAdmission({ config: CONFIG, label: 'lane', request: REQUEST, deps })
  const admit = createLightAdmitter({ root: ROOT, label: 'lane', deps })
  const rows = () => io.appendFileSync.mock.calls.map((call) => JSON.parse(String(call[1])))
  return { child, io, deps, request, admit, rows }
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

function brokerFixture() {
  const f = fixture()
  const server = createSuiteLockBroker({ lightAdmitterDeps: f.deps, maxHoldS: 2, stopGraceS: 1,
    env: { WT_SUITE_LOCK_DIR: ROOT, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' } })
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn(), destroyed: false })
  server.emit('connection', socket)
  socket.emit('data', Buffer.from(`${JSON.stringify(REQUEST)}\n`))
  return { ...f, server, socket }
}

describe('resource holds in the broker', () => {
  it('releases an admission arriving after socket close without granting', async () => {
    const f = brokerFixture(); f.socket.emit('close'); f.child.answer('ADMITTED late\n')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
    expect(f.socket.write).not.toHaveBeenCalled()
    expect(f.server.releaseAll()).toBe(true)
  })

  it('releases an admission arriving after releaseAll without granting', async () => {
    const f = brokerFixture(); f.server.releaseAll(); f.child.answer('ADMITTED late\n')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.child.stdin.end).toHaveBeenCalledOnce()
    expect(f.socket.write).not.toHaveBeenCalled()
  })

  it('preserves the granted socket after child death until its hold bound and grace', async () => {
    const f = brokerFixture(); f.child.answer('ADMITTED bounded\n')
    await vi.advanceTimersByTimeAsync(0)
    f.child.emit('exit', 7, null)
    expect(f.socket.write.mock.calls).toEqual([['granted bounded\n']])
    expect(f.socket.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1999); expect(f.socket.write).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1); expect(f.socket.write.mock.calls[1]?.[0]).toContain('hold bound:')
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
      f.io.statSync.mockImplementation((file?: unknown) => ({ uid: 42, mode: 0o700, isFile: () => true,
        ...(String(file).endsWith('light-admitter.json') === (target === 'config') ? bad : {}) }))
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
    const f = fixture(); const result = f.request(); f.child.emit('error', new Error('failed'))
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

  it('falls back to queue when the admitted row cannot be appended and releases with grace', async () => {
    const f = fixture(); f.io.appendFileSync.mockImplementation(() => { throw new Error('disk full') })
    const result = f.admit(REQUEST); f.child.answer('ADMITTED unrecorded\n')
    expect(await result).toEqual({ admitted: false, reason: 'admitted journal write failed' })
    expect(f.child.stdin.end).toHaveBeenCalledOnce(); expect(f.child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000); expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
  })
})

describe('light admitter journal identity', () => {
  it('uses an append-only pid/start journal path per broker writer', () => {
    const f = fixture()
    const first = createLightAdmissionJournal({ root: ROOT, label: 'one', deps: f.deps })
    vi.setSystemTime(2000)
    const second = createLightAdmissionJournal({ root: ROOT, label: 'two', deps: { ...f.deps, pid: 124 } })
    first('queued', { reason: 'busy' }); first('released'); second('queued')
    const calls = f.io.appendFileSync.mock.calls
    expect(calls.map((call) => call[0])).toEqual([
      join(ROOT, 'light-admission.d/123-1000.jsonl'), join(ROOT, 'light-admission.d/123-1000.jsonl'),
      join(ROOT, 'light-admission.d/124-2000.jsonl'),
    ])
    expect(calls[0]?.[2]).toEqual({ flag: 'a', mode: 0o600 })
    expect(f.rows().map((row) => row.label)).toEqual(['one', 'one', 'two'])
  })
})
