import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, posix, win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { fileEvent } from './helpers/file-event.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { bindPilotDecision, decidePilotRun, displayedDecisionStateRoot, initializePilotDecisionStore, pilotDecisionCommand, pilotDecisionStateRoot, readPilotDecisions, registerPilotDecisionRequest, unregisterPilotDecisionRequest } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'

const CLI = fileURLToPath(new URL('../../../../plugin/bin/wt-pilot-runner.mjs', import.meta.url))
const PROCESS = fileURLToPath(new URL('./fixtures/pilot-decision-process.mjs', import.meta.url))
// Node's --import takes a URL: a bare Windows path (d:\...) is read as the scheme 'd:'.
const WITHDRAW = pathToFileURL(fileURLToPath(new URL('./fixtures/pilot-decision-withdraw.mjs', import.meta.url))).href

type RaceResult = { source: string, winner?: string, loser?: boolean }
type JsonChild = EventEmitter & { stdout: EventEmitter | null }

// Settle on 'close', not 'exit': Node may emit 'exit' while the child's stdout still holds data.
// A parse failure rejects, so a torn read fails the test at once instead of hanging Promise.all.
function childJson(child: JsonChild, label: string): Promise<RaceResult> {
  return new Promise((resolve, reject) => {
    let output = ''
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child ${label} exited ${code}: ${output}`))
      try { resolve(JSON.parse(output)) } catch (error) { reject(new Error(`child ${label} wrote unparseable output ${JSON.stringify(output)}`, { cause: error })) }
    })
  })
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

// Children block on the start gate until every ready marker exists, so a child that settles first
// died or gave up; stop polling at once and name it instead of waiting out the test timeout.
async function awaitMarkers(markersReady: () => boolean, children: Promise<unknown>[], pause: () => Promise<unknown>): Promise<void> {
  let early: Error | undefined
  children.forEach((child, index) => child.then(
    () => { early ??= new Error(`child ${index} settled before every ready marker existed`) },
    (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      early ??= new Error(`child ${index} failed before every ready marker existed: ${reason}`, { cause: error })
    },
  ))
  while (!markersReady()) {
    await pause()
    if (early) throw early
  }
}

// Open the start gate once the markers exist. On a failed wait, open it too and let every surviving
// child finish before failing, so none of them is still writing after the test has ended.
async function startWhenReady(markersReady: () => boolean, children: Promise<unknown>[], pause: () => Promise<unknown>, openGate: () => void): Promise<void> {
  try {
    await awaitMarkers(markersReady, children, pause)
  } catch (error) {
    openGate()
    await Promise.allSettled(children)
    throw error
  }
  openGate()
}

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

    expect(() => decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 1, reading: 'forged', root })).toThrow('no open decision request for DoD 1')
    decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 2, reading: 'literal parent reading', root, decidedAt: 0 })

    expect(readPilotDecisions(file)).toEqual([{ requestId: 'request-1', criterion: 2, reading: 'literal parent reading', decidedAt: '1970-01-01T00:00:00.000Z', boundAt: '1970-01-01T00:00:00.000Z' }])
    expect(() => decidePilotRun({ runId: 'card-123', requestId: 'request-1', criterion: 2, reading: 'overwritten', root, decidedAt: 1 })).toThrow('already bound (parent)')
    expect(readFileSync(file, 'utf8')).not.toContain('.tmp')
  })

  it('writes through the public decide CLI', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-pilot-cli-'))
    const file = initializePilotDecisionStore('card-456', { root })
    registerPilotDecisionRequest(file, { requestId: 'request-2', criteria: [1], deadline: Date.now() + 60_000 })
    const result = spawnSync(process.execPath, [CLI, 'decide', '--run', 'card-456', '--request', 'request-2', '--dod', '1', '--reading', 'parent via cli', '--state-root', root], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(file).toBe(join(root, 'card-456', 'dod-decisions.json'))
    expect(readPilotDecisions(file)[0]).toMatchObject({ criterion: 1, reading: 'parent via cli' })
  })

  it('creates the state directories for a first decision in a fresh state root', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'wt-pilot-fresh-')), 'new-state')
    expect(existsSync(root)).toBe(false)
    expect(existsSync(join(root, 'first'))).toBe(false)
    const file = initializePilotDecisionStore('first', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: Date.now() + 60_000 })
    // The store prepares both record directories.
    expect(decidePilotRun({ runId: 'first', requestId: 'r', criterion: 1, reading: 'first answer', root }).file).toBe(file)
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

  it('quotes both shell dialects and includes a non-default state root', () => {
    expect(pilotDecisionCommand('/a b/runner.mjs', 'run 1', '/a b/node', '/state dir', 'linux')).toContain("'/a b/node' '/a b/runner.mjs' decide --run 'run 1' --state-root '/state dir'")
    expect(pilotDecisionCommand('C:\\Program Files\\runner.mjs', 'run', 'C:\\Program Files\\node.exe', 'D:\\state dir', 'win32')).toMatch(/^'C:\\Program Files\\node.exe' .*--state-root 'D:\\state dir'\nPowerShell: & 'C:\\Program Files\\node.exe' /)
    const root = mkdtempSync(join(tmpdir(), 'wt-state root-'))
    const file = initializePilotDecisionStore('quoted', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: Date.now() + 60_000 })
    const result = spawnSync(process.execPath, [CLI, 'decide', '--run', 'quoted', '--request', 'r', '--dod', '1', '--reading', 'yes', '--state-root', root], { encoding: 'utf8' })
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
  it('exits nonzero without a success receipt when the CLI request is withdrawn after link', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-withdraw-cli-'))
    const file = initializePilotDecisionStore('withdraw-cli', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: Date.now() + 60_000 })
    const requestPath = join(dirname(file), 'requests', `${Buffer.from('r').toString('hex')}.json`)
    const result = spawnSync(process.execPath, ['--import', WITHDRAW, CLI, 'decide', '--run', 'withdraw-cli', '--request', 'r', '--dod', '1', '--reading', 'answer', '--state-root', root], {
      encoding: 'utf8', env: sealedPluginCliEnv(root, { WT_DECISION_WITHDRAW_REQUEST: requestPath }),
    })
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

  it('preserves both decisions from simultaneous CLI processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-pilot-concurrent-'))
    const file = initializePilotDecisionStore('concurrent', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1, 2], deadline: Date.now() + 60_000 })
    const run = (number: number) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'decide', '--run', 'concurrent', '--request', 'r', '--dod', String(number), '--reading', `answer ${number}`, '--state-root', root])
      child.on('exit', resolve)
    })
    expect(await Promise.all([run(1), run(2)])).toEqual([0, 0])
    expect(readPilotDecisions(file).map((entry: { criterion: number }) => entry.criterion).sort()).toEqual([1, 2])
  })

})

describe('pilot parent decision store', () => {
  it('claims one winner across 16 parent processes and a fallback, fifty times', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-claim-race-'))
    for (let iteration = 0; iteration < (process.env.WT_DECISION_MUTANT ? 1 : 50); iteration++) {
      const runId = `race-${iteration}`
      const file = initializePilotDecisionStore(runId, { root })
      registerPilotDecisionRequest(file, { requestId: runId, criteria: [1], deadline: Date.now() + 120_000 })
      const gate = join(root, `start-${iteration}`)
      const children = Array.from({ length: 17 }, (_, index) => {
        const label = String(index)
        return childJson(spawn(process.execPath, [PROCESS, file, root, runId, index === 16 ? 'fallback' : 'parent', gate, label, process.env.WT_DECISION_MUTANT || '']), label)
      })
      const markersReady = () => Array.from({ length: 17 }, (_, index) => existsSync(`${gate}.${index}.ready`)).every(Boolean)
      const ready = fileEvent(root, markersReady)
      const pause = () => Promise.race([ready.promise, ...children.map(child => child.then(() => {}, () => {}))])
      try { await startWhenReady(markersReady, children, pause, () => writeFileSync(gate, '')) }
      finally { ready.close() }
      const results = await Promise.all(children)
      const winners = results.filter((result) => !result.loser)
      expect(winners, `iteration ${iteration}`).toHaveLength(1)
      const winner = winners[0]!
      expect(results.every((result) => result.source === winner.source), `iteration ${iteration}`).toBe(true)
      expect(fs.readdirSync(join(dirname(file), 'bindings')).filter((name) => name.endsWith('.json'))).toHaveLength(1)
      expect(readPilotDecisions(file).length).toBe(winner.source === 'parent' ? 1 : 0)
      if (winner.source === 'parent') expect(readPilotDecisions(file)[0].reading).toBe(winner.winner)
    }
  }, 300_000)

})

describe('pilot parent decision store', () => {
  it('a crashed publisher leaves only an orphan temp, never a binding to wait on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-crash-'))
    const file = initializePilotDecisionStore('crash', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: Date.now() + 60_000 })
    const ready = join(root, 'ready')
    const readyEvent = fileEvent(root, () => existsSync(ready))
    const child = spawn(process.execPath, [PROCESS, file, root, 'crash', 'ready', ready])
    try { await readyEvent.promise } finally { readyEvent.close() }
    child.kill('SIGKILL')
    await new Promise((resolve) => child.on('exit', resolve))
    const start = Date.now()
    decidePilotRun({ runId: 'crash', requestId: 'r', criterion: 1, reading: 'survivor', root })
    expect(Date.now() - start).toBeLessThan(500)
    expect(readPilotDecisions(file)[0].reading).toBe('survivor')
  }, 10_000)
  it('returns the previously recorded binding rather than overwriting it', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-winner-'))
    const file = initializePilotDecisionStore('winner', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: 100 })
    decidePilotRun({ runId: 'winner', requestId: 'r', criterion: 1, reading: 'parent', root, now: () => 100 })
    expect(bindPilotDecision(file, { requestId: 'r', criterion: 1, source: 'fallback', at: 101 })).toMatchObject({ source: 'parent', reading: 'parent' })
  })
})
