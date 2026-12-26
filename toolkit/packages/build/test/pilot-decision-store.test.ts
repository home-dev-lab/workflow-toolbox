import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as url from 'node:url'
import { dirname, join, posix, win32 } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { awaitMarkers, childJson, startWhenReady, type JsonChild } from './helpers/decision-race.js'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'
import { inProcessCli } from './helpers/in-process-cli.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { bindPilotDecision, decidePilotRun, displayedDecisionStateRoot, initializePilotDecisionStore, pilotDecisionCommand, pilotDecisionStateRoot, readPilotDecisions, registerPilotDecisionRequest, unregisterPilotDecisionRequest } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'

const CLI = fileURLToPath(new URL('../../../../plugin/bin/wt-pilot-runner.mjs', import.meta.url))
const STORE = fileURLToPath(new URL('../../../../plugin/bin/lib/host/pilot-decision-store.mjs', import.meta.url))
// The fixed instant the in-process CLI's clock reads; deadlines are written relative to it.
const DECIDED = Date.parse('2026-05-04T03:02:01.000Z')

const refuseHome = () => { throw new Error('the real home directory was read') }
type StoreHost = { fs?: typeof fs, env?: Record<string, string>, platform?: string, home?: () => string, clock?: () => number }
// The real store module, loaded from source with its host supplied: the real fs (rooted in each case's
// private temp dir), a private env, platform and home, and a fixed clock for its default `now`.
type SandboxedStore = { pilotDecisionStateRoot: () => string, initializePilotDecisionStore: (runId: string) => string, registerPilotDecisionRequest: typeof registerPilotDecisionRequest }
function sandboxStore(host: StoreHost = {}): SandboxedStore {
  return moduleSandbox(STORE, {
    modules: { 'node:fs': host.fs ?? fs, 'node:os': { homedir: host.home ?? refuseHome } },
    process: { pid: 4242, env: host.env ?? {}, platform: host.platform ?? 'linux' },
    clock: host.clock ?? (() => DECIDED),
  }) as SandboxedStore
}
// Every import the decide route never reaches refuses on first use.
const unreached = (name: string) => new Proxy({}, { get: (_target, key) => { throw new Error(`decide route reached ${name}.${String(key)}`) } })
// The complete real CLI entry, in-process: its argv dispatch, exit code and the unreferenced exit timer it arms.
async function decideCli(args: string[], store: unknown = sandboxStore()) {
  const timers: number[] = []
  const modules = {
    'node:fs': fs, 'node:url': url, './lib/host/pilot-decision-store.mjs': store,
    './lib/pilot-runner-core.mjs': unreached('pilot-runner-core'), './lib/pilot-model-config.mjs': unreached('pilot-model-config'),
    './lib/sdk-resolution.mjs': unreached('sdk-resolution'), './lib/session-env-log.mjs': unreached('session-env-log'),
    './lib/pilot-admission.mjs': unreached('pilot-admission'), './lib/plugin-options.mjs': unreached('plugin-options'),
  }
  const setTimeout = (_callback: unknown, ms: number) => { timers.push(ms); return { unref: () => {} } }
  const result = inProcessCli(pathToFileURL(CLI), { args, modules, globals: { setTimeout } })
  await new Promise((resolve) => setImmediate(resolve))
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, timers }
}

describe('childJson settles a race child only once its output is complete', () => {
  const fakeChild = (): JsonChild => Object.assign(new EventEmitter(), { stdout: new EventEmitter() })

  it('stays pending at exit and reads the whole stdout when the last chunk arrives after exit', async () => {
    const child = fakeChild()
    let settled = false
    const result = childJson(child, '0')
    void result.then(() => { settled = true }, () => { settled = true })
    child.stdout!.emit('data', '{"source":"parent",')
    child.emit('exit', 0, null)
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    child.stdout!.emit('data', '"winner":"0"}')
    child.emit('close', 0, null)
    await expect(result).resolves.toEqual({ source: 'parent', winner: '0' })
  })

  it('rejects, rather than hangs, when a child that exited 0 wrote nothing', async () => {
    const child = fakeChild()
    const result = childJson(child, '3')
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    await expect(result).rejects.toThrow('child 3 wrote unparseable output ""')
  })
})

describe('awaitMarkers polls until the markers exist or a child settles', () => {
  it('keeps waiting across pauses while every child is pending and markers are missing', async () => {
    let pauses = 0
    await awaitMarkers(() => pauses >= 3, [new Promise(() => {})], async () => { pauses++ })
    expect(pauses).toBe(3)
  })

  it('names a child that fails while polling is under way', async () => {
    let fail!: (error: Error) => void
    const child = new Promise((_, reject) => { fail = reject })
    let pauses = 0
    const pause = async () => {
      if (++pauses === 3) fail(new Error('killed'))
      if (pauses > 100) throw new Error('still polling after 100 polls')
    }
    await expect(awaitMarkers(() => false, [child], pause)).rejects.toThrow('child 0 failed before every ready marker existed: killed')
  })
})

describe('startWhenReady opens the gate and drains survivors on a failed wait', () => {
  it('lets a surviving child exit before reporting the failure', async () => {
    const order: string[] = []
    let release!: () => void
    const survivor = new Promise<void>((resolve) => { release = () => setImmediate(() => { order.push('survivor exited'); resolve() }) })
    const openGate = () => { order.push('gate opened'); release() }
    await expect(startWhenReady(() => false, [Promise.reject(new Error('spawn ENOENT')), survivor], async () => {}, openGate))
      .rejects.toThrow('child 0 failed before every ready marker existed: spawn ENOENT')
    expect(order).toEqual(['gate opened', 'survivor exited'])
  })

  it('opens the gate once when every marker exists', async () => {
    let opened = 0
    await startWhenReady(() => true, [new Promise(() => {})], async () => {}, () => { opened++ })
    expect(opened).toBe(1)
  })
})

describe('awaitMarkers stops waiting for ready markers once a child has settled', () => {
  const boundedPause = () => {
    let polls = 0
    return async () => { if (++polls > 100) throw new Error('still polling after 100 polls') }
  }

  it('names a child that failed before every marker existed', async () => {
    await expect(awaitMarkers(() => false, [new Promise(() => {}), Promise.reject(new Error('spawn ENOENT'))], boundedPause()))
      .rejects.toThrow('child 1 failed before every ready marker existed: spawn ENOENT')
  })

  it('names a child that exited cleanly before every marker existed', async () => {
    await expect(awaitMarkers(() => false, [Promise.resolve({ source: undefined, loser: true })], boundedPause()))
      .rejects.toThrow('child 0 settled before every ready marker existed')
  })
})

it('rejects a repeated decide for the same request and leaves binding bytes unchanged', () => {
  const decide = decidePilotRun
  const root = mkdtempSync(join(tmpdir(), 'wt-decide-repeat-'))
  try {
    const runId = 'repeat'; const requestId = 'request-repeat'; const criterion = 1
    const file = initializePilotDecisionStore(runId, { root })
    registerPilotDecisionRequest(file, { requestId, criteria: [criterion], deadline: 100 })
    const options = { runId, requestId, criterion, root, decidedAt: 1, reading: 'parent reading' }
    decide(options)
    const binding = join(dirname(file), 'bindings', `${Buffer.from(requestId).toString('hex')}-${criterion}.json`)
    const before = readFileSync(binding)
    expect(() => decide({ ...options, reading: 'replacement reading', decidedAt: 2 })).toThrow('already bound')
    expect(readFileSync(binding)).toEqual(before)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

describe('pilot parent decision store', () => {
  it('accepts only a registered criterion and exposes one shared atomic record', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-pilot-decisions-'))
    const file = initializePilotDecisionStore('card-123', { root })
    registerPilotDecisionRequest(file, { requestId: 'request-1', criteria: [2], deadline: 10_000 })

    expect(() => decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 1, reading: 'forged', root, decidedAt: 0 })).toThrow('no open decision request for DoD 1')
    decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 2, reading: 'literal parent reading', root, decidedAt: 0 })

    expect(readPilotDecisions(file)).toEqual([{ requestId: 'request-1', criterion: 2, reading: 'literal parent reading', decidedAt: '1970-01-01T00:00:00.000Z', boundAt: '1970-01-01T00:00:00.000Z' }])
    expect(() => decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 2, reading: 'overwritten', root, decidedAt: 1 })).toThrow('already bound (parent)')
    expect(readFileSync(file, 'utf8')).not.toContain('.tmp')
  })

  it('writes through the public decide CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-pilot-cli-'))
    const file = initializePilotDecisionStore('card-456', { root })
    registerPilotDecisionRequest(file, { requestId: 'request-2', criteria: [1], deadline: DECIDED + 60_000 })
    const result = await decideCli(['decide', '--run', 'card-456', '--request', 'request-2', '--dod', '1', '--reading', 'parent via cli', '--state-root', root])
    expect(result.status, result.stderr).toBe(0)
    expect(file).toBe(join(root, 'card-456', 'dod-decisions.json'))
    expect(readPilotDecisions(file)[0]).toMatchObject({ criterion: 1, reading: 'parent via cli' })
    expect(result).toEqual({ status: 0, stdout: `decided run=card-456 dod=1 state=${file}\n`, stderr: '', timers: [2_000] })
    expect(readPilotDecisions(file)[0].decidedAt).toBe('2026-05-04T03:02:01.000Z')
  })

  it('creates the state directories for a first decision in a fresh state root', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'wt-pilot-fresh-')), 'new-state')
    expect(existsSync(root)).toBe(false)
    expect(existsSync(join(root, 'first'))).toBe(false)
    const file = initializePilotDecisionStore('first', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    // The store prepares both record directories.
    expect(decidePilotRun({ runId: 'first', requestId: 'r', criterion: 1, reading: 'first answer', root, now: () => 50 }).file).toBe(file)
    expect(existsSync(dirname(file))).toBe(true)
  })

})

describe('pilot parent decision store', () => {
  it('resolves host state roots on Linux, macOS, and Windows', () => {
    expect(pilotDecisionStateRoot({ platform: 'linux', env: { XDG_STATE_HOME: '/state' }, home: '/home/u' })).toBe(posix.join('/state', 'workflow-toolbox', 'pilot-runs'))
    expect(pilotDecisionStateRoot({ platform: 'darwin', env: {}, home: '/Users/u' })).toBe(posix.join('/Users/u', 'Library', 'Application Support', 'workflow-toolbox', 'pilot-runs'))
    expect(pilotDecisionStateRoot({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, home: 'C:\\Users\\u' })).toBe(win32.join('C:\\Users\\u\\AppData\\Local', 'workflow-toolbox', 'pilot-runs'))
  })

  it('refuses a run id that could escape the state root', () => {
    expect(() => initializePilotDecisionStore('../lane-forgery', { root: tmpdir() })).toThrow('invalid pilot run id')
    for (const id of ['', '.', '..']) expect(() => initializePilotDecisionStore(id, { root: tmpdir() })).toThrow('invalid pilot run id')
  })

  it('refuses late answers and answers after a fallback binding', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-decision-late-'))
    const file = initializePilotDecisionStore('late', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1, 2], deadline: 100 })
    expect(() => decidePilotRun({ runId: 'late', requestId: 'r', criterion: 1, reading: 'late', decidedAt: 101, root })).toThrow('late: deadline 1970-01-01T00:00:00.100Z')
    bindPilotDecision(file, { requestId: 'r', criterion: 2, source: 'fallback', at: 100 })
    expect(() => decidePilotRun({ runId: 'late', requestId: 'r', criterion: 2, reading: 'late', decidedAt: 100, root })).toThrow('already bound (fallback) at')
  })

  it('quotes both shell dialects and includes a non-default state root', async () => {
    expect(pilotDecisionCommand('/a b/runner.mjs', 'run 1', '/a b/node', '/state dir', 'linux')).toContain("'/a b/node' '/a b/runner.mjs' decide --run 'run 1' --state-root '/state dir'")
    expect(pilotDecisionCommand('C:\\Program Files\\runner.mjs', 'run', 'C:\\Program Files\\node.exe', 'D:\\state dir', 'win32')).toMatch(/^'C:\\Program Files\\node.exe' .*--state-root 'D:\\state dir'\nPowerShell: & 'C:\\Program Files\\node.exe' /)
    const root = mkdtempSync(join(tmpdir(), 'wt-state root-'))
    const file = initializePilotDecisionStore('quoted', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: DECIDED + 60_000 })
    const result = await decideCli(['decide', '--run', 'quoted', '--request', 'r', '--dod', '1', '--reading', 'yes', '--state-root', root])
    expect(result.status, result.stderr).toBe(0)
    expect(readPilotDecisions(file)[0]).toMatchObject({ reading: 'yes' })
  })

})

describe('pilot parent decision store', () => {
  it('prints two separately copyable complete Windows commands', () => {
    expect(pilotDecisionCommand('C:\\runner.mjs', 'run', 'C:\\node.exe', 'D:\\state', 'win32', ' --dod 2 --reading <text>')).toBe(
      "'C:\\node.exe' 'C:\\runner.mjs' decide --run 'run' --state-root 'D:\\state' --dod 2 --reading <text>\nPowerShell: & 'C:\\node.exe' 'C:\\runner.mjs' decide --run 'run' --state-root 'D:\\state' --dod 2 --reading <text>",
    )
  })

  it('prints the root even when XDG_STATE_HOME supplied the computed default', () => {
    const env = { XDG_STATE_HOME: '/custom/state' }
    const root = pilotDecisionStateRoot({ platform: 'linux', env, home: '/home/u' })
    expect(displayedDecisionStateRoot(root, root, { platform: 'linux', env })).toBe(root)
    expect(pilotDecisionCommand('/runner', 'run', '/node', displayedDecisionStateRoot(root, root, { platform: 'linux', env }), 'linux', ' --dod 1 --reading yes')).toContain("--state-root '/custom/state/workflow-toolbox/pilot-runs' --dod 1 --reading yes")
    expect(displayedDecisionStateRoot(root, root, { platform: 'linux', env: {} })).toBeNull()
    expect(displayedDecisionStateRoot(root, root, { platform: 'linux', env: {}, injected: true })).toBe(root)
  })

  it('keeps request identifiers and criteria distinct even when punctuation would sanitize alike', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-request-names-'))
    const file = initializePilotDecisionStore('names', { root })
    registerPilotDecisionRequest(file, { requestId: 'a.b', criteria: [1], deadline: 100 })
    registerPilotDecisionRequest(file, { requestId: 'a-b', criteria: [2], deadline: 100 })
    bindPilotDecision(file, { requestId: 'a.b', criterion: 1, source: 'fallback', at: 1 })
    bindPilotDecision(file, { requestId: 'a-b', criterion: 2, source: 'fallback', at: 1 })
    expect(fs.readdirSync(join(dirname(file), 'bindings'))).toHaveLength(2)
    expect(fs.readdirSync(join(dirname(file), 'requests'))).toHaveLength(2)
    expect(() => bindPilotDecision(file, { requestId: 'a.b', criterion: '../2', source: 'fallback', at: 1 })).toThrow('invalid pilot decision criterion')
  })

})

describe('pilot parent decision store', () => {
  it('ignores an answer bound to a rolled-back request and allows a new request', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-rollback-'))
    const file = initializePilotDecisionStore('rollback', { root })
    registerPilotDecisionRequest(file, { requestId: 'old', criteria: [1], deadline: 100 })
    decidePilotRun({ runId: 'rollback', requestId: 'old', criterion: 1, reading: 'old', root, decidedAt: 1 })
    unregisterPilotDecisionRequest(file, { requestId: 'old', criteria: [1] })
    expect(() => decidePilotRun({ runId: 'rollback', requestId: 'old', criterion: 1, reading: 'invalid', root, decidedAt: 2 })).toThrow('no open')
    registerPilotDecisionRequest(file, { requestId: 'new', criteria: [1], deadline: 100 })
    decidePilotRun({ runId: 'rollback', requestId: 'new', criterion: 1, reading: 'new', root, decidedAt: 2 })
    expect(readPilotDecisions(file).map((decision: { requestId: string }) => decision.requestId).sort()).toEqual(['new', 'old'])
  })

})

describe('pilot parent decision store', () => {
  it('refuses unsupported links without leaving a binding', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-no-links-'))
    const file = initializePilotDecisionStore('no-links', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    const noLinks = { ...fs, linkSync: () => { throw Object.assign(new Error('unsupported'), { code: 'EPERM' }) } }
    expect(() => decidePilotRun({ runId: 'no-links', requestId: 'r', criterion: 1, reading: 'winner', root, decidedAt: 1, bindingOptions: { fs: noLinks } })).toThrow(/pilot decisions need hard links.*EPERM/)
    expect(fs.readdirSync(join(dirname(file), 'bindings'))).toEqual([])
  })
  it('reports corrupt bindings independently of healthy decisions', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-corrupt-'))
    const file = initializePilotDecisionStore('corrupt', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    decidePilotRun({ runId: 'corrupt', requestId: 'r', criterion: 1, reading: 'healthy', root, decidedAt: 1 })
    writeFileSync(join(dirname(file), 'bindings', 'bad.json'), '{')
    const records = readPilotDecisions(file)
    expect(records).toContainEqual(expect.objectContaining({ reading: 'healthy' }))
    expect(records).toContainEqual(expect.objectContaining({ error: expect.objectContaining({ path: expect.stringContaining('bad.json'), code: 'CORRUPT' }) }))
  })
  it('refuses a second owner of one run directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-owner-'))
    initializePilotDecisionStore('owned', { root })
    expect(() => initializePilotDecisionStore('owned', { root })).toThrow(/already exists|already owned/)
  })
  it('reports withdrawal after publication rather than success', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-withdraw-'))
    const file = initializePilotDecisionStore('withdraw', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    expect(() => decidePilotRun({ runId: 'withdraw', requestId: 'r', criterion: 1, reading: 'answer', root, decidedAt: 1, bindingOptions: { afterTempWrite: () => unregisterPilotDecisionRequest(file, { requestId: 'r', criteria: [1] }) } })).toThrow('request withdrawn after your decision was recorded')
  })
})

describe('pilot parent decision store', () => {
  it('exits nonzero without a success receipt when the CLI request is withdrawn after link', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-withdraw-cli-'))
    const file = initializePilotDecisionStore('withdraw-cli', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: DECIDED + 60_000 })
    const requestPath = join(dirname(file), 'requests', `${Buffer.from('r').toString('hex')}.json`)
    // The same withdrawal the original preload made: run the real link, then empty the request's criteria.
    const withdrawAfterLink = { ...fs, linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      fs.linkSync(...args)
      const request = JSON.parse(fs.readFileSync(requestPath, 'utf8'))
      fs.writeFileSync(requestPath, JSON.stringify({ ...request, criteria: [] }))
    } }
    const result = await decideCli(['decide', '--run', 'withdraw-cli', '--request', 'r', '--dod', '1', '--reading', 'answer', '--state-root', root], sandboxStore({ fs: withdrawAfterLink }))
    expect(result.status).toBe(1)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('request withdrawn after your decision was recorded')
    expect(result.stdout).not.toContain('decided run=')
  })
  it('rejects invalid and mismatched request ids', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-invalid-'))
    const file = initializePilotDecisionStore('invalid', { root })
    expect(() => registerPilotDecisionRequest(file, { requestId: '\ud800', criteria: [1], deadline: 100 })).toThrow('invalid pilot request id')
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    expect(() => decidePilotRun({ runId: 'invalid', requestId: '../r', criterion: 1, reading: 'answer', root, decidedAt: 1 })).toThrow('invalid pilot request id')
    expect(() => decidePilotRun({ runId: 'invalid', requestId: 'other', criterion: 1, reading: 'answer', root, decidedAt: 1 })).toThrow('no open decision request')
  })

})

describe('pilot parent decision store', () => {
  it('returns the previously recorded binding rather than overwriting it', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-winner-'))
    const file = initializePilotDecisionStore('winner', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    decidePilotRun({ runId: 'winner', requestId: 'r', criterion: 1, reading: 'parent', root, now: () => 100 })
    expect(bindPilotDecision(file, { requestId: 'r', criterion: 1, source: 'fallback', at: 101 })).toMatchObject({ source: 'parent', reading: 'parent' })
  })
})

describe('pilot decide CLI — clock, argv and defaults through the real entry', () => {
  const openRequest = (runId: string, deadline: number) => {
    const root = mkdtempSync(join(tmpdir(), `wt-decide-${runId}-`))
    const file = initializePilotDecisionStore(runId, { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline })
    return { root, file }
  }
  const decideArgs = (runId: string, root: string) => ['decide', '--run', runId, '--request', 'r', '--dod', '1', '--reading', 'answer', '--state-root', root]
  it('accepts an answer at exactly the deadline and refuses one millisecond after it', async () => {
    const onTime = openRequest('edge', DECIDED)
    expect((await decideCli(decideArgs('edge', onTime.root))).status).toBe(0)
    const late = openRequest('late', DECIDED - 1)
    const result = await decideCli(decideArgs('late', late.root))
    expect(result).toEqual({ status: 1, stdout: '', stderr: 'wt-pilot-runner: late: deadline 2026-05-04T03:02:01.000Z\n'.replace('01.000Z', '00.999Z'), timers: [2_000] })
    expect(readPilotDecisions(late.file)).toEqual([])
  })
  it('the CLI decision time follows the clock, not a constant', async () => {
    const { root, file } = openRequest('clock', DECIDED + 60_000)
    expect((await decideCli(decideArgs('clock', root), sandboxStore({ clock: () => DECIDED + 30_000 }))).status).toBe(0)
    expect(readPilotDecisions(file)[0].decidedAt).toBe('2026-05-04T03:02:31.000Z')
  })
  it('refuses a malformed decide argv with exit 2 before touching the store', async () => {
    const result = await decideCli(['decide', '--run', 'x', '--bogus'], unreached('pilot-decision-store'))
    expect(result.status).toBe(2)
    expect(result.stderr.split('\n')[0]).toBe('wt-pilot-runner: unknown decide argument: --bogus')
    for (const dod of ['0', '1.5', 'x']) {
      const refused = await decideCli(['decide', '--run', 'x', '--request', 'r', '--dod', dod, '--reading', 'y'], unreached('pilot-decision-store'))
      expect(refused.status).toBe(2)
      expect(refused.stderr.split('\n')[0]).toBe('wt-pilot-runner: decide requires --run <id> --request <id> --dod <positive integer> --reading <text>')
    }
  })
})

describe('pilot decision store — production defaults', () => {
  it('decidePilotRun without now or decidedAt reads Date.now', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-decide-default-now-'))
    const file = initializePilotDecisionStore('default-now', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 2_000 })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_234)
    try { decidePilotRun({ runId: 'default-now', requestId: 'r', criterion: 1, reading: 'answer', root }) } finally { clock.mockRestore() }
    expect(readPilotDecisions(file)[0].decidedAt).toBe('1970-01-01T00:00:01.234Z')
  })
  it('the default state root comes from process.env, process.platform and the injected home directory', () => {
    const state = mkdtempSync(join(tmpdir(), 'wt-decide-default-root-'))
    expect(sandboxStore({ env: { XDG_STATE_HOME: state }, home: () => '/home-not-chosen' }).pilotDecisionStateRoot()).toBe(posix.join(state, 'workflow-toolbox/pilot-runs'))
    expect(sandboxStore({ env: { XDG_STATE_HOME: '' }, home: () => state }).pilotDecisionStateRoot()).toBe(posix.join(state, '.local/state/workflow-toolbox/pilot-runs'))
    expect(sandboxStore({ platform: 'darwin', home: () => '/Users/u' }).pilotDecisionStateRoot()).toBe('/Users/u/Library/Application Support/workflow-toolbox/pilot-runs')
    expect(sandboxStore({ platform: 'win32', env: { LOCALAPPDATA: '' }, home: () => 'C:\\Users\\u' }).pilotDecisionStateRoot()).toBe('C:\\Users\\u\\AppData\\Local\\workflow-toolbox\\pilot-runs')
    const store = sandboxStore({ env: { XDG_STATE_HOME: state }, home: () => '/home-not-chosen' })
    expect(store.initializePilotDecisionStore('default-root')).toBe(join(state, 'workflow-toolbox/pilot-runs/default-root/dod-decisions.json'))
  })
  it('XDG_STATE_HOME unset and LOCALAPPDATA set (|| on both): unset falls back to home, set wins over home', () => {
    expect(sandboxStore({ env: {}, home: () => '/home/u' }).pilotDecisionStateRoot()).toBe('/home/u/.local/state/workflow-toolbox/pilot-runs')
    expect(sandboxStore({ platform: 'win32', env: { LOCALAPPDATA: 'D:\\Local' }, home: () => 'C:\\Users\\u' }).pilotDecisionStateRoot()).toBe('D:\\Local\\workflow-toolbox\\pilot-runs')
    expect(sandboxStore({ platform: 'win32', env: {}, home: () => 'C:\\Users\\u' }).pilotDecisionStateRoot()).toBe('C:\\Users\\u\\AppData\\Local\\workflow-toolbox\\pilot-runs')
  })
  it('the in-process CLI with no --state-root uses the store default root', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wt-decide-cli-default-'))
    const store = sandboxStore({ env: { XDG_STATE_HOME: state }, home: () => '/home-not-chosen' })
    const file = store.initializePilotDecisionStore('cli-default')
    store.registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: DECIDED })
    const result = await decideCli(['decide', '--run', 'cli-default', '--request', 'r', '--dod', '1', '--reading', 'answer'], store)
    expect(result.stdout).toBe(`decided run=cli-default dod=1 state=${join(state, 'workflow-toolbox/pilot-runs/cli-default/dod-decisions.json')}\n`)
  })
})
