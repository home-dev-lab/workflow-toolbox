import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const storageRoot = mkdtempSync(join(tmpdir(), 'broker-ownership-'))
let ticks = 100_000
const clock = { now: () => ticks++ }
beforeEach(() => { ticks = 100_000 })
const sandbox = moduleSandbox({ 'node:fs': fs, 'node:os': { tmpdir: () => storageRoot } }, {
  process: { env: {}, platform: 'linux' }, Date: clock,
  Atomics: { wait: (_array: unknown, _index: number, _value: number, milliseconds: number) => { ticks += milliseconds } },
  Int32Array, SharedArrayBuffer, console,
})
const createCodexBrokerOwnership = sandbox.load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/host/codex-broker-ownership.mjs')).createCodexBrokerOwnership as
  (adapter: Record<string, unknown>, env: Record<string, string>, options?: Record<string, unknown>) => {
    env: { CLAUDE_PLUGIN_DATA: string }; capture: (pid: number) => number | null; stop: () => string[]
  }
afterAll(() => rmSync(storageRoot, { recursive: true, force: true }))

// Production makes its root through the sandboxed tmpdir(). The test touches that root only after this check
// proves it is a direct child of the test's own mkdtemp directory, and then through the path built from it.
function privateRoot(data: string) {
  const name = relative(storageRoot, data)
  expect(name).toMatch(/^wt-second-opinion-codex-[A-Za-z0-9]+$/)
  return join(storageRoot, name)
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const broker = (pid: number, ppid: number, elapsedMs = 4_000, startTime = 101_000) => ({
  pid,
  ppid,
  elapsedMs,
  startTime,
  command: `/home/test/.claude/plugins/cache/openai-codex/codex/1.0.5/scripts/app-server-broker.mjs`,
})

const companion = (pid: number, elapsedMs = 5_000, startTime = 100_000) => ({
  pid,
  ppid: 1,
  elapsedMs,
  startTime,
  command: '/home/test/.claude/plugins/cache/openai-codex/codex/1.0.5/scripts/codex-companion.mjs task',
})

const recordBroker = (root: string, pid: number) => {
  const stateDir = join(root, 'state', 'workspace')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid }))
}

describe('second-opinion Codex broker ownership', () => {
  it.each([
    ['ubuntu', [companion(2125), broker(2132, 2125), { pid: 2139, ppid: 2132, elapsedMs: 3_000, startTime: 102_000, command: 'codex app-server' }]],
    ['macOS without a sid column', [companion(4778), broker(4779, 4778), { pid: 4780, ppid: 4779, elapsedMs: 3_000, startTime: 102_000, command: 'codex app-server' }]],
    ['Windows', [companion(3500), broker(984, 3500), { pid: 4000, ppid: 984, elapsedMs: 3_000, startTime: 102_000, command: 'codex.exe app-server' }]],
  ])('identifies only the detached broker descended from the companion in the %s recording shape', (_platform, processes) => {
    processes.push(broker(9999, 1))
    const endProcessFamily = vi.fn((pid: number) => {
      const index = processes.findIndex((item) => item.pid === pid)
      if (index >= 0) processes.splice(index, 1)
      return { status: 'ended' }
    })
    const forceEndProcessFamily = vi.fn(() => ({ status: 'ended' }))
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    const ownedPid = processes[1]!.pid
    ownership.capture(processes[0]!.pid)
    expect(ownership.stop()).toEqual([`stopped broker/app-server process family pid ${ownedPid} started by this call`])
    expect(endProcessFamily).toHaveBeenCalledOnce()
    expect(endProcessFamily).toHaveBeenCalledWith(ownedPid)
    expect(forceEndProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('stops the exact broker recorded in this call private state, not another session broker', () => {
    let processes = [companion(2125), broker(2132, 2125)]
    const endProcessFamily = vi.fn(() => { processes = []; return { status: 'ended', kind: 'process_tree' } })
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { stopTimeoutMs: 0 })
    const root = privateRoot(ownership.env.CLAUDE_PLUGIN_DATA)
    roots.push(root)
    const stateDir = join(root, 'state', 'workspace')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid: 2132 }))

    ownership.capture(2125)
    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
    expect(endProcessFamily).toHaveBeenCalledOnce()
    expect(endProcessFamily).toHaveBeenCalledWith(2132)
    expect(existsSync(root)).toBe(false)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('refuses a stale state PID whose current command is not the owned broker', () => {
    const endProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes: [companion(2125), { pid: 2132, ppid: 2125, elapsedMs: 10, startTime: 101_000, command: 'unrelated process' }] }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {})
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    const stateDir = join(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 'state', 'workspace')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid: 2132 }))

    ownership.capture(2125)
    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity changed before cleanup'])
    expect(endProcessFamily).not.toHaveBeenCalled()
  })

  it('does not walk descendants after the companion has exited', () => {
    const readProcessSnapshot = vi.fn(() => ({ supported: true, processes: [companion(2125), broker(2132, 2125)] }))
    const endProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({ readProcessSnapshot, endProcessFamily, forceEndProcessFamily: vi.fn() }, {})
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable: broker not captured before companion exit'])
    expect(readProcessSnapshot).not.toHaveBeenCalled()
    expect(endProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('revalidates the captured broker start before signalling a reused PID', () => {
    let processes = [companion(2125, 10_000), broker(2132, 2125, 9_000)]
    const endProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { now: () => 20_000, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)
    processes = [broker(2132, 1, 100, 101_001)]

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity changed before cleanup'])
    expect(endProcessFamily).not.toHaveBeenCalled()
  })

  it('rejects a replacement broker within the elapsed-time tolerance', () => {
    let processes = [companion(2125, 10_000), broker(2132, 2125, 9_000)]
    const endProcessFamily = vi.fn()
    const forceEndProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { now: () => 20_000, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)
    processes = [broker(2132, 1, 8_100, 101_900)]

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity changed before cleanup'])
    expect(endProcessFamily).not.toHaveBeenCalled()
    expect(forceEndProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('does not signal a captured broker while its live PID is unreadable', () => {
    let snapshot = { supported: true, processes: [companion(2125), broker(2132, 2125)] } as {
      supported: boolean
      processes: ReturnType<typeof broker>[]
      unknownPids?: number[]
    }
    const endProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => snapshot,
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)
    snapshot = { supported: true, processes: [], unknownPids: [2132] }

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity unknown during cleanup'])
    expect(endProcessFamily).not.toHaveBeenCalled()
  })

  it('captures a broker descendant spawned seconds after a slow companion start', () => {
    let alive = true
    const endProcessFamily = vi.fn(() => { alive = false; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes: alive ? [companion(2125, 10_000), broker(2132, 2125, 1_000)] : [companion(2125, 10_000)] }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { now: () => 20_000 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    expect(ownership.capture(2125)).toBe(2132)
    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
    expect(endProcessFamily).toHaveBeenCalledWith(2132)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('captures a verified Windows broker family when the companion exits during the first snapshot', () => {
    let processes = [
      broker(984, 3500, 500),
      { pid: 4000, ppid: 984, elapsedMs: 250, startTime: 102_000, command: 'codex.exe app-server' },
    ]
    const forceEndProcessFamily = vi.fn(() => { processes = []; return { status: 'ended', kind: 'process_tree' } })
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily,
    }, {}, { now: () => 20_000, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    expect(ownership.capture(3500)).toBe(984)
    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 984 started by this call'])
    expect(forceEndProcessFamily).toHaveBeenCalledWith(984)
  })

  it('rejects a state-file broker PID whose process started before this companion launch', () => {
    const endProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes: [companion(2125, 5_000), broker(2132, 1, 60_000, 40_000)] }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { now: () => 20_000 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    const stateDir = join(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 'state', 'workspace')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid: 2132 }))

    expect(ownership.capture(2125)).toBeNull()
    expect(endProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('confirms SIGTERM and escalates to SIGKILL when the broker remains alive', () => {
    let processes = [companion(2125), broker(2132, 2125)]
    const endProcessFamily = vi.fn(() => ({ status: 'ended' }))
    const forceEndProcessFamily = vi.fn(() => { processes = []; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)

    expect(ownership.stop()).toEqual(['force-stopped broker/app-server process family pid 2132 started by this call'])
    expect(endProcessFamily).toHaveBeenCalledWith(2132)
    expect(forceEndProcessFamily).toHaveBeenCalledWith(2132)
  })

  it('preserves POSIX cleanup when the broker command changes but still matches the broker pattern', () => {
    let processes = [companion(2125), broker(2132, 2125)]
    const endProcessFamily = vi.fn(() => { processes = []; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      platform: 'linux',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily: vi.fn(),
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)
    processes[1] = { ...processes[1]!, command: `${processes[1]!.command} --updated` }

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
    expect(endProcessFamily).toHaveBeenCalledWith(2132)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('force-ends the verified Windows tree before its broker can exit ahead of descendants', () => {
    let processes = [companion(3500), broker(984, 3500), { pid: 4000, ppid: 984, elapsedMs: 3_000, startTime: 102_000, command: 'codex.exe app-server' }]
    const endProcessFamily = vi.fn()
    const forceEndProcessFamily = vi.fn(() => { processes = []; return { status: 'ended', kind: 'process_tree' } })
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 984 started by this call'])
    expect(forceEndProcessFamily).toHaveBeenCalledWith(984)
    expect(endProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('force-ends revalidated captured Windows descendants left behind by the broker tree without signalling a reused PID', () => {
    let processes = [companion(3500), broker(984, 3500)]
    const endProcessFamily = vi.fn()
    const forceEndProcessFamily = vi.fn((pid: number) => {
      if (pid === 984) {
        processes = processes
          .filter((item) => item.pid !== 984)
          .map((item) => item.pid === 4001
            ? { pid: 4001, ppid: 1, elapsedMs: 100, startTime: 104_000, command: 'unrelated reused process' }
            : item)
      } else if (pid === 4000) processes = processes.filter((item) => item.pid !== 4000)
      return { status: 'ended', kind: 'process_tree' }
    })
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)
    processes.push(
      { pid: 4000, ppid: 984, elapsedMs: 3_000, startTime: 102_000, command: 'codex.exe app-server' },
      { pid: 4001, ppid: 4000, elapsedMs: 2_000, startTime: 103_000, command: 'codex helper' },
    )
    ownership.capture(3500)

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 984 started by this call'])
    expect(forceEndProcessFamily.mock.calls.map(([pid]) => pid)).toEqual([984, 4000])
    expect(processes).toContainEqual(expect.objectContaining({ pid: 4001, command: 'unrelated reused process' }))
    expect(endProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('does not capture descendants after the Windows broker identity has changed', () => {
    let processes = [companion(3500), broker(984, 3500)]
    const forceEndProcessFamily = vi.fn()
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)
    processes = [
      { pid: 984, ppid: 1, elapsedMs: 100, startTime: 200_000, command: 'unrelated process' },
      { pid: 4000, ppid: 984, elapsedMs: 50, startTime: 201_000, command: 'unrelated child' },
    ]
    ownership.capture(3500)
    processes = [processes[1]!]

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 984: broker exited before cleanup; descendants cannot be safely discovered'])
    expect(forceEndProcessFamily).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('does not retry a Windows broker PID after its identity changes', () => {
    let processes = [companion(3500), broker(984, 3500), { pid: 4000, ppid: 984, elapsedMs: 3_000, startTime: 102_000, command: 'codex.exe app-server' }]
    const forceEndProcessFamily = vi.fn((pid: number) => {
      if (pid === 984) processes = processes.map((item) => item.pid === 984
        ? { pid: 984, ppid: 1, elapsedMs: 100, startTime: 200_000, command: 'unrelated process' }
        : item)
      return { status: 'ended', kind: 'process_tree' }
    })
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 984: broker identity changed during cleanup'])
    expect(forceEndProcessFamily.mock.calls.filter(([pid]) => pid === 984)).toHaveLength(1)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('reports Windows process discovery failure during cleanup as unavailable', () => {
    let reads = 0
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => {
        reads += 1
        return reads < 4
          ? { supported: true, processes: [companion(3500), broker(984, 3500)] }
          : { supported: false, processes: [], reason: 'CIM read failed' }
      },
      endProcessFamily: vi.fn(),
      forceEndProcessFamily: vi.fn(() => ({ status: 'ended', kind: 'process_tree' })),
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 984: CIM read failed'])
  })

  it('reports a failed Windows termination call instead of claiming cleanup succeeded', () => {
    const forceEndProcessFamily = vi.fn(() => ({ status: 'unavailable', kind: 'process_tree', reason: 'taskkill exited 1' }))
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes: [companion(3500), broker(984, 3500)] }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(3500)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 984: taskkill exited 1'])
    expect(forceEndProcessFamily).toHaveBeenCalledOnce()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('preserves an unknown identity diagnostic after forced termination', () => {
    let reads = 0
    const endProcessFamily = vi.fn(() => ({ status: 'ended' }))
    const forceEndProcessFamily = vi.fn(() => ({ status: 'ended' }))
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => {
        reads += 1
        return reads < 4
          ? { supported: true, processes: [companion(2125), broker(2132, 2125)] }
          : { supported: true, processes: [], unknownPids: [2132] }
      },
      endProcessFamily,
      forceEndProcessFamily,
    }, {}, { stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    ownership.capture(2125)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity unknown during cleanup'])
    expect(forceEndProcessFamily).toHaveBeenCalledWith(2132)
  })

  it('removes its private temp directory even when host termination throws', () => {
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes: [companion(2125), broker(2132, 2125)] }),
      endProcessFamily: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) },
      forceEndProcessFamily: vi.fn(),
    }, {})
    const root = privateRoot(ownership.env.CLAUDE_PLUGIN_DATA)
    roots.push(root)
    ownership.capture(2125)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: EBUSY'])
    expect(existsSync(root)).toBe(false)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('retries a briefly held Windows temp directory without changing truthful cleanup output', () => {
    let processes = [companion(2125), broker(2132, 2125)]
    const removeRoot = vi.fn((root: string, options: { recursive: boolean, force: boolean }) => {
      if (removeRoot.mock.calls.length < 3) throw Object.assign(new Error('held'), { code: 'EPERM' })
      rmSync(privateRoot(root), options)
    })
    const ownership = createCodexBrokerOwnership({
      platform: 'win32',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily: () => { processes = []; return { status: 'ended' } },
    }, {}, { removeRoot, wait: vi.fn() })
    const root = privateRoot(ownership.env.CLAUDE_PLUGIN_DATA)
    roots.push(root)
    ownership.capture(2125)

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
    expect(removeRoot).toHaveBeenCalledTimes(3)
    expect(existsSync(root)).toBe(false)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it.each(['linux', 'darwin', 'win32'])('stops the broker named in private state when the companion exited before any capture saw it (%s)', (platform) => {
    // The companion is gone (reparented broker, ppid 1); no capture() ever ran while it lived.
    let processes = [broker(2132, 1), { pid: 2139, ppid: 2132, elapsedMs: 3_000, startTime: 102_000, command: 'codex app-server' }]
    const end = vi.fn(() => { processes = []; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      platform,
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: end,
      forceEndProcessFamily: end,
    }, {}, { now: () => 100_500, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
    expect(end).toHaveBeenCalledWith(2132)
  })

  it('refuses a private-state broker PID that started before this call when the companion is gone', () => {
    const end = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: true, processes: [broker(2132, 1, 60_000, 40_000)] }),
      endProcessFamily: end,
      forceEndProcessFamily: end,
    }, {}, { now: () => 100_500, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable for owned broker pid 2132: broker identity changed before cleanup'])
    expect(end).not.toHaveBeenCalled()
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('orders the late private-state broker against the companion start read from the SAME process table, not the wall clock', () => {
    // Table starts (ps lstart, whole seconds from an integer boot time) can read seconds before Date.now().
    let processes: Array<Record<string, unknown>> = [companion(2125, 0, 95_000)]
    const end = vi.fn(() => { processes = []; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      platform: 'darwin',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: end,
      forceEndProcessFamily: end,
    }, {}, { now: () => 100_000, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    expect(ownership.capture(2125)).toBeNull()
    // The companion exits; its reparented broker started after it on the table's clock.
    processes = [broker(2132, 1, 0, 95_000)]
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)
    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
  })

  it('allows a coarse process-table clock when no snapshot ever saw the companion', () => {
    let processes = [broker(2132, 1, 0, 98_100)]
    const end = vi.fn(() => { processes = []; return { status: 'ended' } })
    const ownership = createCodexBrokerOwnership({
      platform: 'darwin',
      readProcessSnapshot: () => ({ supported: true, processes }),
      endProcessFamily: end,
      forceEndProcessFamily: end,
    }, {}, { now: () => 100_000, stopTimeoutMs: 0 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)

    expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('names the discovery failure, not an identity change, when private state names a broker that cannot be looked up', () => {
    const end = vi.fn()
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: false, processes: [], reason: 'process discovery unavailable on this platform' }),
      endProcessFamily: end,
      forceEndProcessFamily: end,
    }, {})
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)

    expect(ownership.stop()).toEqual(['app-server cleanup unavailable: broker not captured; process discovery unavailable on this platform'])
    expect(end).not.toHaveBeenCalled()
  })

  it('orders a Linux broker by wall-clock start, not by its boot-relative tick identity, when the companion left the snapshot', () => {
    // Linux rows carry startIdentity in clock ticks since boot and startTime in epoch ms.
    const linuxBroker = { ...broker(2132, 1, 1_000, 101_000), startIdentity: 5_000 }
    const ownership = createCodexBrokerOwnership({
      platform: 'linux',
      readProcessSnapshot: () => ({ supported: true, processes: [linuxBroker] }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily: vi.fn(),
    }, {}, { now: () => 102_000 })
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))
    recordBroker(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA), 2132)

    expect(ownership.capture(2125)).toBe(2132)
  })
})

describe('second-opinion Codex broker ownership', () => {
  it('names the degraded path when neither private state nor process discovery can identify the broker', () => {
    const ownership = createCodexBrokerOwnership({
      readProcessSnapshot: () => ({ supported: false, processes: [], reason: 'process discovery unavailable on this platform' }),
      endProcessFamily: vi.fn(),
      forceEndProcessFamily: vi.fn(),
    }, {})
    roots.push(privateRoot(ownership.env.CLAUDE_PLUGIN_DATA))

    ownership.capture(2125)
    expect(ownership.stop()).toEqual(['app-server cleanup unavailable: broker not captured; process discovery unavailable on this platform'])
  })
})

it('keeps the default clock, pause and removal inside the private ownership fixture', () => {
  const calls: string[] = []
  let processes = [companion(2125), broker(2132, 2125)]
  const ownership = createCodexBrokerOwnership({
    readProcessSnapshot: () => ({ supported: true, processes }),
    endProcessFamily: (pid: number) => { calls.push(`term:${pid}`); return { status: 'ended' } },
    forceEndProcessFamily: (pid: number) => { calls.push(`kill:${pid}`); processes = []; return { status: 'ended' } },
  }, {})
  const root = privateRoot(ownership.env.CLAUDE_PLUGIN_DATA)
  roots.push(root)
  expect(relative(storageRoot, root)).toMatch(/^wt-second-opinion-codex-[A-Za-z0-9]+$/)
  expect(ownership.capture(2125)).toBe(2132)
  const beforeStop = ticks
  expect(ownership.stop()).toEqual(['force-stopped broker/app-server process family pid 2132 started by this call'])
  expect(ticks - beforeStop).toBeGreaterThanOrEqual(750)
  expect(calls).toEqual(['term:2132', 'kill:2132'])
  expect(existsSync(root)).toBe(false)
})

it('orders private state using the default clock when no companion snapshot exists', () => {
  let processes = [broker(2132, 1)]
  const ownership = createCodexBrokerOwnership({
    readProcessSnapshot: () => ({ supported: true, processes }),
    endProcessFamily: () => { processes = []; return { status: 'ended' } },
    forceEndProcessFamily: vi.fn(),
  }, {})
  const root = privateRoot(ownership.env.CLAUDE_PLUGIN_DATA)
  roots.push(root)
  mkdirSync(join(root, 'state', 'workspace'), { recursive: true })
  writeFileSync(join(root, 'state', 'workspace', 'broker.json'), '{"pid":2132}')
  expect(ownership.stop()).toEqual(['stopped broker/app-server process family pid 2132 started by this call'])
  expect(existsSync(root)).toBe(false)
})
