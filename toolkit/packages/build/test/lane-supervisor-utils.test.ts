import type * as fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { hostProcessFields, windowsHost, type HostModel } from './helpers/host-model.mjs'
// @ts-expect-error Test-only memory host has no declaration surface.
import { memoryHost, fixtureCrypto } from './helpers/tc-fs-3-memory.mjs'
// @ts-expect-error Shared standalone clock helper has no declaration surface.
import { fixedDate } from './helpers/unit-host-clock.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import type * as Core from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'
// @ts-expect-error ESM runtime module
import type * as Host from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

let home = '', now = 1_800_000_000_000
let storage = memoryHost().fs
const writeFileSync = (file: string, text: string) => storage.writeFileSync(file, text)
const readFileSync = (file: string, encoding: string) => storage.readFileSync(file, encoding)
const virtualHost = (): HostModel => ({ platform: 'linux', getuid: () => 1000,
  fs: new Proxy({} as typeof fs, { get: (_target, key) => {
    if (key === 'realpathSync') return Object.assign((...args: unknown[]) => storage.realpathSync(...args),
      { native: (...args: unknown[]) => storage.realpathSync.native(...args) })
    return typeof storage[key] === 'function' ? (...args: unknown[]) => storage[key](...args) : storage[key]
  } }) })
// The fake process takes platform and getuid from the host model: Node on Windows has no getuid.
function supervisorRuntime(model: HostModel = virtualHost(), env: Record<string, string> = {}) {
  const privateFs = new Proxy(model.fs, { get(target, key) {
    if (key !== 'readFileSync') return target[key as keyof typeof fs]
    return ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === '/proc/self/uid_map') throw Object.assign(new Error('fixture has no procfs'), { code: 'ENOENT' })
    return Reflect.apply(model.fs.readFileSync, model.fs, [file, ...args])
    }) as typeof fs.readFileSync
  } })
  const isolated = moduleSandbox({ 'node:fs': privateFs, 'node:os': { userInfo: () => ({ homedir: home }) },
    'node:crypto': fixtureCrypto(), 'node:child_process': { spawnSync: () => { throw new Error('unexpected child') } } },
  { process: { env, pid: 4242, ...hostProcessFields(model), stderr: { on() {}, write() {} } }, Date: fixedDate(() => now++), console })
  const core = isolated.load(fileURLToPath(new URL('../../../../plugin/bin/lib/lane-supervisor-core.mjs', import.meta.url))) as typeof Core
  const hostDir = isolated.load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-host-dir.mjs', import.meta.url))) as typeof Host
  return { core, hostDir }
}
const { core: { argvSummary, laneHardBoundAt, readCurrentSupervision, readCurrentSupervisions, readLogTail, shellQuote, supervisionPaths, supervisionSlots, terminalExit, writeJsonAtomic }, hostDir: { laneHostDir } } = supervisorRuntime()

const roots: string[] = []
const tempRoot = () => {
  storage = memoryHost().fs
  const root = '/supervisor-fixture'; roots.push(root)
  storage.mkdirSync(root)
  home = join(root, 'home'); storage.mkdirSync(home)
  const worktree = join(root, 'worktree'); storage.mkdirSync(worktree)
  return worktree
}

afterEach(() => {
  for (const root of roots.splice(0)) storage.rmSync(root, { recursive: true, force: true })
})

describe('lane supervisor utilities', () => {
  it('quotes shell values, including embedded single quotes', () => {
    expect(shellQuote('two words')).toBe("'two words'")
    expect(shellQuote("it's a test")).toBe("'it'\"'\"'s a test'")
  })

  it('reads complete and byte-bounded log tails and tolerates missing files', () => {
    const root = tempRoot()
    const log = join(root, 'lane.log')
    writeFileSync(log, '0123456789')

    expect(readLogTail(log, 20)).toBe('0123456789')
    expect(readLogTail(log, 4)).toBe('6789')
    expect(readLogTail(join(root, 'missing.log'))).toBe('')
  })

  it('accepts an exit marker only at the end of the log', () => {
    const root = tempRoot()
    const log = join(root, 'lane.log')
    writeFileSync(log, 'work complete\nEXIT=finished\n')
    expect(terminalExit(log)).toBe('finished')

    writeFileSync(log, 'EXIT=1\ncleanup continued\n')
    expect(terminalExit(log)).toBeNull()
    writeFileSync(log, 'work complete\n')
    expect(terminalExit(log)).toBeNull()
  })

  it('writes indented JSON atomically into a new parent directory', () => {
    const root = tempRoot()
    const file = join(root, 'nested', 'state.json')
    const value = { version: 1, runId: '10-20' }

    writeJsonAtomic(file, value)

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(value)
    expect(readFileSync(file, 'utf8')).toBe(`${JSON.stringify(value, null, 2)}\n`)
  })

  it('builds supervision paths with and without a run id', () => {
    const root = tempRoot()
    const dir = join(laneHostDir(root), 'supervision')
    const withoutRun = supervisionPaths(root)
    expect(withoutRun).toEqual({
      dir,
      pointer: join(dir, 'current.json'),
      record: null,
      decision: null,
    })
    expect(supervisionPaths(root, '10-20')).toEqual({
      ...withoutRun,
      record: join(dir, '10-20.json'),
      decision: join(dir, '10-20.decision.json'),
    })
  })

  it('reads only a valid current supervision record', () => {
    const root = tempRoot()
    const paths = supervisionPaths(root, '10-20')
    expect(readCurrentSupervision(root)).toBeNull()

    writeJsonAtomic(paths.pointer, { version: 1, runId: 'invalid' })
    expect(readCurrentSupervision(root)).toBeNull()
    writeJsonAtomic(paths.pointer, { version: 1, runId: '10-20' })
    expect(readCurrentSupervision(root)).toBeNull()

    const record = { runId: '10-20', state: 'running' }
    writeJsonAtomic(paths.record, record)
    expect(readCurrentSupervision(root)).toEqual(record)
  })

  it('discovers every valid supervision slot and reads each current record', () => {
    const root = tempRoot()
    const records = [
      { slot: null, runId: '10-20' },
      { slot: 'critic-A', runId: '11-21' },
      { slot: 'critic-B', runId: '12-22' },
    ]
    for (const record of records) {
      const paths = supervisionPaths(root, record.runId, record.slot)
      writeJsonAtomic(paths.pointer, { version: 1, runId: record.runId })
      writeJsonAtomic(paths.record, { runId: record.runId, state: 'running' })
    }
    writeJsonAtomic(join(root, '.lane', 'supervision-invalid slot', 'current.json'), { runId: '13-23' })

    expect(supervisionSlots(root)).toEqual([null, 'critic-A', 'critic-B'])
    expect(readCurrentSupervisions(root)).toEqual(records.map(({ slot, runId }) => ({ slot, record: { runId, state: 'running' } })))
    expect(readCurrentSupervision(root, 'critic-B')).toEqual({ runId: '12-22', state: 'running' })
  })

  it('requires finite deadline inputs and computes the full hard bound', () => {
    const complete = {
      timeoutAt: '2026-09-18T12:00:00.000Z',
      timeoutSeconds: 10,
      decisionGraceSeconds: 2,
      maxExtensions: 3,
      extensionCount: 1,
      decisionTransitionBoundMs: 500,
    }
    for (const field of ['timeoutAt', 'timeoutSeconds', 'decisionGraceSeconds', 'maxExtensions']) {
      expect(laneHardBoundAt({ ...complete, [field]: undefined })).toBeNull()
    }
    expect(laneHardBoundAt(complete)).toBe(Date.parse(complete.timeoutAt) + 26_500)
    expect(laneHardBoundAt({ ...complete, extensionCount: 4, decisionTransitionBoundMs: -1 })).toBe(Date.parse(complete.timeoutAt) + 2_000)
  })

  it('summarizes at most eight basenames and 300 characters', () => {
    const argv = Array.from({ length: 9 }, (_, index) => `/long/prefix/${String(index).repeat(50)}`)
    const expected = argv.map((part) => part.split('/').at(-1)).slice(0, 8).join(' ').slice(0, 300)
    expect(argvSummary(argv)).toBe(expected)
    expect(argvSummary(argv)).toHaveLength(300)
    expect(argvSummary(argv)).not.toContain('8'.repeat(50))
  })

})

it('builds supervision paths on a modelled Windows host', () => {
  const root = tempRoot()
  // The runner's paths are POSIX, so the state root comes from the documented override, not a win32 AppData spelling.
  const windows = supervisorRuntime(windowsHost(storage), { WT_LANE_HOST_STATE: join(home, 'state') })
  const dir = join(windows.hostDir.laneHostDir(root), 'supervision')
  expect(windows.core.supervisionPaths(root, '10-20')).toMatchObject({ dir, record: join(dir, '10-20.json') })
})
