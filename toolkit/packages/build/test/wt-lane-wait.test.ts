import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error ESM runtime fixture
import { deadlineCases, runDeadlineCase } from './helpers/lane-wait-deadline-cases.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { inspectProcess } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'
// @ts-expect-error ESM runtime module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const WAITER = join(ROOT, 'plugin/bin/wt-lane-wait.mjs')
const roots: string[] = []
const workers: ReturnType<typeof spawn>[] = []

afterEach(() => {
  for (const worker of workers.splice(0)) {
    if (worker.exitCode !== null) continue
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(worker.pid), '/t', '/f'])
    else try { process.kill(-worker.pid!, 'SIGKILL') } catch { /* fixture may already be gone */ }
  }
  for (const root of roots.splice(0)) { rmSync(laneHostDir(root), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
})

function fixture(script: string, { inspectionDelayMs = 0 } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-lane-wait-')))
  roots.push(root)
  const lane = join(root, '.lane')
  mkdirSync(lane)
  const host = laneHostDir(root)
  mkdirSync(host, { recursive: true })
  const runId = `${process.pid}-${Date.now()}`
  writeFileSync(join(lane, 'run.log'), `LANE_RUN_ID=${runId}\n`)
  const fixtureStderr = join(lane, 'fixture.stderr.log')
  const fixtureStderrFd = openSync(fixtureStderr, 'w')
  const supervision = join(host, 'supervision')
  mkdirSync(supervision)
  const gatedScript = `while (!require('node:fs').existsSync('.lane/start')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); const fsForReceipt=require('node:fs'); const originalAppend=fsForReceipt.appendFileSync; fsForReceipt.appendFileSync=(file,...args)=>{ originalAppend(file,...args); const match=/EXIT=(-?\\d+)/.exec(String(args[0])); if(file==='.lane/run.log' && match && !${script.includes('30_000')}) { const record=${JSON.stringify(join(supervision, `${runId}.json`))}; const state=JSON.parse(fsForReceipt.readFileSync(record)); fsForReceipt.writeFileSync(record,JSON.stringify({...state,state:'exited',exit:Number(match[1])})) } }; ${script.replaceAll('.lane/supervision', supervision.replaceAll('\\', '/'))}`
  const spawnedAt = Date.now()
  const worker = spawn(process.execPath, ['-e', gatedScript], { cwd: root, detached: true, stdio: ['ignore', 'ignore', fixtureStderrFd] })
  closeSync(fixtureStderrFd)
  workers.push(worker)
  worker.unref()
  writeFileSync(join(host, 'pid'), String(worker.pid))
  if (inspectionDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, inspectionDelayMs)
  const identity = fixtureIdentity(worker, spawnedAt)
  writeFileSync(join(supervision, `${runId}.json`), JSON.stringify({ runId, state: 'running', workerPid: worker.pid, workerArgv: identity.argv, workerStartTime: identity.startTime, workerStartTimeApproximate: identity.startTimeApproximate, childPid: worker.pid, childArgv: identity.argv, childStartTime: identity.startTime, childStartTimeApproximate: identity.startTimeApproximate, worktree: root }))
  writeFileSync(join(supervision, 'current.json'), JSON.stringify({ runId }))
  writeFileSync(join(lane, 'start'), '')
  return { root, lane, host, pid: worker.pid!, fixtureStderr }
}

interface FixtureIdentity { pid: number; argv: string[]; startTime: number; startTimeApproximate?: boolean }
type Inspect = (pid: number, options?: Record<string, unknown>) => FixtureIdentity | null
const FIXTURE_CAPTURE_BOUND_MS = 1_000

// The fixture records its child under the launcher's rule (wt-lane.mjs inspectStartedProcess): keep reading
// until the argv is non-empty, within a bound. spawn() returns once the exec pipe closes, which is before the
// kernel publishes the new image's arguments, so a single /proc read at that instant can see an empty argv,
// and a record holding it reads "liveness unknown (identity-unreadable)" for a live lane.
function fixtureIdentity(worker: { pid?: number | undefined; spawnargs: string[] }, spawnedAt: number, inspect: Inspect = inspectProcess, platform: string = process.platform): FixtureIdentity {
  // recordedArgv as the launcher passes it: on win32 the argv comes from the record, never from the OS.
  const options = { platform, recordedArgv: worker.spawnargs }
  const deadline = Date.now() + FIXTURE_CAPTURE_BOUND_MS
  let identity = inspect(worker.pid!, options)
  while (identity && identity.argv.length === 0 && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    identity = inspect(worker.pid!, options)
  }
  return identity ?? { pid: worker.pid!, argv: worker.spawnargs, startTime: spawnedAt, startTimeApproximate: true }
}

describe('wt-lane-wait fixture identity', () => {
  it('records the child argv, never an empty argv read while the child is still inside exec', () => {
    const real = { pid: 4242, argv: [process.execPath, '-e', 'fixture'], startTime: 77, groupId: 4242, cwd: null }
    const reads: FixtureIdentity[] = [{ ...real, argv: [] }, real]
    const identity = fixtureIdentity({ pid: 4242, spawnargs: real.argv }, Date.now(), () => reads.shift() ?? real, 'linux')
    expect(identity.argv).toEqual(real.argv)
    expect(identity.startTime).toBe(77)
  })
})

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [WAITER, '--dir', root, '--poll', '0.02', '--timeout', '30', ...args], {
    encoding: 'utf8',
  })
}

function visibleTail(file: string) {
  try {
    return JSON.stringify(readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-3))
  } catch (error) {
    return JSON.stringify([`unreadable: ${error instanceof Error ? error.message : String(error)}`])
  }
}

function visibleFile(file: string) {
  try {
    return JSON.stringify(readFileSync(file, 'utf8'))
  } catch (error) {
    return JSON.stringify(`unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function failureDiagnostic(f: ReturnType<typeof fixture>, result: ReturnType<typeof run>) {
  return `waiter stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}; fixture stderr=${visibleFile(f.fixtureStderr)}; run.log tail=${visibleTail(join(f.lane, 'run.log'))}`
}

const terminalUpdate = "const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const state = JSON.parse(fs.readFileSync('.lane/supervision/' + file)); fs.writeFileSync('.lane/supervision/' + file, JSON.stringify({ ...state, state: 'exited', exit: 137 }));"

function expectBudgetEndedLaneAlive(result: { status: number | null; stdout: string }, pid: number, platform: string = process.platform) {
  expect(result.status).toBe(125)
  const evidence = ['darwin', 'win32'].includes(platform) ? '(?:still running|liveness unknown \\([^\\r\\n]+\\))' : 'still running'
  expect(result.stdout.trim()).toMatch(new RegExp(`^WAIT BUDGET ENDED: lane pid ${pid} ${evidence}$`))
  expect(() => process.kill(pid, 0)).not.toThrow()
}

interface DeadlineCase { title: string; status: number; output: string }

describe('wt-lane-wait portable liveness expectations', () => {
  it.each(['darwin', 'win32'])('accepts documented unknown identity on %s', (platform) => {
    expect(() => expectBudgetEndedLaneAlive({ status: 125, stdout: `WAIT BUDGET ENDED: lane pid ${process.pid} liveness unknown (identity-unreadable)\n` }, process.pid, platform)).not.toThrow()
  })
})

describe('wt-lane-wait deadline outcomes', () => {
  it.each<DeadlineCase>(deadlineCases as DeadlineCase[])('$title', (scenario) => {
    expect(runDeadlineCase(scenario)).toEqual({ status: scenario.status, stdout: scenario.output })
  })
})

describe('wt-lane-wait', () => {
  it('does not run fixture steps before slow process inspection publishes supervision', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const state = JSON.parse(fs.readFileSync('.lane/supervision/' + file)); fs.writeFileSync('.lane/supervision/' + file, JSON.stringify({ ...state, state: 'exited', exit: 7 })); fs.appendFileSync('.lane/run.log', 'EXIT=7\\n'); }, 40)", { inspectionDelayMs: 120 })
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(7)
  })

  it('waits for the host record to publish the terminal exit', () => {
    const f = fixture("const fs = require('node:fs'); fs.appendFileSync('.lane/run.log', 'echo EXIT=$? >> .lane/test.log\\n'); setTimeout(() => { fs.appendFileSync('.lane/run.log', 'EXIT=7\\n'); setTimeout(() => {}, 80) }, 120)")
    const result = run(f.root)
    expect(result.status).toBe(7)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=7 report=none log=.*run\.log$/)
    expect(result.stdout).not.toContain('echo EXIT=')
  })

  it.each([0, 9])('propagates lane exit %i', (exit) => {
    const f = fixture(`const fs = require('node:fs'); setTimeout(() => { fs.appendFileSync('.lane/run.log', 'EXIT=${exit}\\n'); setTimeout(() => {}, 80) }, 80)`)
    const result = run(f.root)
    expect(result.status).toBe(exit)
  })

  it('ignores a stale exit marker while a nonterminal lane is alive', () => {
    const f = fixture("const fs = require('node:fs'); fs.appendFileSync('.lane/run.log', 'EXIT=9\\n'); setTimeout(() => {}, 30_000)")
    const result = run(f.root, '--timeout', '0.08')
    expectBudgetEndedLaneAlive(result, f.pid)
  })

  it('never accepts an exit marker from an earlier run', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const state = JSON.parse(fs.readFileSync('.lane/supervision/' + file)); fs.writeFileSync('.lane/supervision/' + file, JSON.stringify({ ...state, state: 'exited', exit: 7 })); setTimeout(() => fs.writeFileSync('.lane/run.log', 'LANE_RUN_ID=' + state.runId + '\\nEXIT=7\\n'), 80); }, 40)")
    writeFileSync(join(f.lane, 'run.log'), 'LANE_RUN_ID=earlier-run\nEXIT=0\n')
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(7)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=7/)
  })
})

describe('wt-lane-wait', () => {
  it('prints a recorded OOM cause with the lane exit', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const state = JSON.parse(fs.readFileSync('.lane/supervision/' + file)); fs.writeFileSync('.lane/supervision/' + file, JSON.stringify({ ...state, state: 'exited', exit: 137, killedBy: { signal: 'SIGKILL', cause: 'kernel-oom' } })); fs.appendFileSync('.lane/run.log', 'KILLED_BY=kernel-oom signal SIGKILL\\nEXIT=137\\n'); }, 80)")
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(137)
    expect(result.stdout.trim()).toContain(process.platform === 'win32'
      ? 'cause=unavailable-on-this-platform signal=unavailable'
      : 'cause=kernel-oom signal=SIGKILL')
  })

  it('returns from the terminal host record without waiting for a log marker', () => {
    const f = fixture(`const fs = require('node:fs'); setTimeout(() => { ${terminalUpdate} setTimeout(() => fs.appendFileSync('.lane/run.log', 'EXIT=137\\n'), 100); }, 80)`)
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(137)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=137/)
  })

  it('accepts a published marker from a terminal record while the worker is alive', () => {
    const f = fixture(`const fs = require('node:fs'); setTimeout(() => { ${terminalUpdate} fs.appendFileSync('.lane/run.log', 'EXIT=137\\n'); setTimeout(() => {}, 30_000); }, 40)`)
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(137)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=137/)
  })

  it('accepts a published marker from a terminal record after the worker dies', () => {
    const f = fixture(`const fs = require('node:fs'); setTimeout(() => { ${terminalUpdate} fs.appendFileSync('.lane/run.log', 'EXIT=137\\n'); }, 40)`)
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(137)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=137/)
  })
})

describe('wt-lane-wait', () => {
  it('accepts a terminal host record even without a log marker while the worker is alive', () => {
    const f = fixture('setTimeout(() => {}, 30_000)')
    const record = join(f.host, 'supervision', readFileSync(join(f.host, 'supervision', 'current.json'), 'utf8').match(/"runId":"([^"]+)"/)![1] + '.json')
    const state = JSON.parse(readFileSync(record, 'utf8'))
    writeFileSync(record, JSON.stringify({ ...state, state: 'exited', exit: 137 }))
    // Seconds, not milliseconds: a loaded CI runner can take longer than a sub-second bound to start
    // the fixture worker. A waiter that needs a log marker still fails here, at this timeout.
    const result = run(f.root, '--timeout', '5')
    expect(result.status).toBe(137)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=137/)
  })

  it('accepts a terminal host record even without a log marker after worker exit', () => {
    const f = fixture(`const fs = require('node:fs'); setTimeout(() => { ${terminalUpdate} }, 40)`)
    const result = run(f.root, '--timeout', '5')
    expect(result.status).toBe(137)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=137/)
  })

  it.skipIf(process.platform === 'win32')('uses a terminal host record when the worktree has been removed', () => {
    const f = fixture('setTimeout(() => {}, 30_000)')
    const pointer = JSON.parse(readFileSync(join(f.host, 'supervision', 'current.json'), 'utf8'))
    const record = join(f.host, 'supervision', `${pointer.runId}.json`)
    const state = JSON.parse(readFileSync(record, 'utf8'))
    writeFileSync(record, JSON.stringify({ ...state, state: 'exited', exit: 7 }))
    rmSync(f.root, { recursive: true, force: true })
    const result = run(f.root)
    expect(result.status, result.stderr + result.stdout).toBe(7)
    expect(result.stdout).toMatch(/^LANE DONE exit=7/)
  })
})

describe('wt-lane-wait', () => {
  it('waits for termination publication after the worker and child are gone', () => {
    const f = fixture("const fs = require('node:fs'); const cp = require('node:child_process'); setTimeout(() => { const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const state = JSON.parse(fs.readFileSync('.lane/supervision/' + file)); fs.writeFileSync('.lane/supervision/' + file, JSON.stringify({ ...state, state: 'terminating' })); const code = `const fs = require('node:fs'); setTimeout(() => { const state = JSON.parse(fs.readFileSync(process.argv[1])); fs.writeFileSync(process.argv[1], JSON.stringify({ ...state, state: 'abandoned', exit: 126 })); fs.appendFileSync(process.argv[2], 'EXIT=126\\\\n') }, 80)`; const child = cp.spawn(process.execPath, ['-e', code, '.lane/supervision/' + file, '.lane/run.log'], { detached: true, stdio: 'ignore' }); child.unref(); }, 40)")
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(126)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=126/)
  })

  it('waits for a terminal host publication briefly after a worker exits with a running record', () => {
    const f = fixture("const fs = require('node:fs'); const cp = require('node:child_process'); const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); const record = '.lane/supervision/' + file; const code = `const fs=require('node:fs'); setTimeout(() => { const state=JSON.parse(fs.readFileSync(process.argv[1])); fs.writeFileSync(process.argv[1], JSON.stringify({...state,state:'exited',exit:7})) }, 100)`; const child=cp.spawn(process.execPath,['-e',code,record],{detached:true,stdio:'ignore'}); child.unref(); fs.appendFileSync('.lane/run.log','EXIT=7\\n'); /* 30_000: delay the fixture's automatic host publication */")
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(7)
  })

  it('returns 125 when only the waiter budget ends and leaves the lane running', () => {
    const f = fixture('setTimeout(() => {}, 30_000)')
    const result = run(f.root, '--timeout', '0.08')
    expectBudgetEndedLaneAlive(result, f.pid)
    try {
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(f.pid), '/t', '/f'])
      else process.kill(-f.pid, 'SIGTERM')
    } catch { /* fixture may already be gone */ }
  })

  it('reports a dead lane without inventing an exit code', () => {
    const f = fixture('')
    rmSync(join(f.lane, 'run.log'))
    const result = run(f.root)
    expect(result.status).toBe(1)
    expect(result.stdout.trim()).toMatch(/^LANE DIED exit=unknown$/)
  })
})

describe('wt-lane-wait', () => {
  it('accepts a published marker from a dead lane with a nonterminal record', () => {
    const f = fixture("const fs = require('node:fs'); fs.appendFileSync('.lane/run.log', 'EXIT=9\\n')")
    const result = run(f.root)
    expect(result.status).toBe(9)
    expect(result.stdout.trim()).toMatch(/^LANE DONE exit=9/)
  })

  it.each(['256', '-1', '9'.repeat(400)])('refuses unsupported lane exit %s without throwing', (exit) => {
    const f = fixture(`const fs = require('node:fs'); fs.appendFileSync('.lane/run.log', 'EXIT=${exit}\\n')`)
    const result = run(f.root)
    expect(result.status).toBe(1)
    if (exit.length < 4) expect(result.stdout.trim()).toMatch(new RegExp(`^LANE DONE exit=${exit} `))
    else expect(result.stdout.trim()).toBe('LANE DIED exit=unknown')
    expect(result.stderr).toBe('')
  })

  it('rejects a log marker after its host supervision record disappears', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { const file = fs.readdirSync('.lane/supervision').find((name) => /^\\d+-\\d+\\.json$/.test(name)); fs.rmSync('.lane/supervision/current.json'); fs.rmSync('.lane/supervision/' + file); setTimeout(() => fs.appendFileSync('.lane/run.log', 'EXIT=7\\n'), 60); setTimeout(() => {}, 80); }, 60)")
    const result = run(f.root, '--timeout', '3')
    expect(result.status, failureDiagnostic(f, result)).toBe(1)
    expect(result.stdout.trim()).toBe('LANE DIED exit=unknown')
  })
})

describe('wt-lane-wait', () => {
  it('reports report byte size without reading or printing the log body', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { fs.appendFileSync('.lane/run.log', 'EXIT=0\\n'); setTimeout(() => {}, 80) }, 80)")
    writeFileSync(join(f.lane, 'report.md'), 'report')
    const result = run(f.root)
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toContain('report=6')
    expect(existsSync(join(f.lane, 'run.log'))).toBe(true)
    expect(readFileSync(join(f.lane, 'run.log'), 'utf8')).toContain('EXIT=0')
  })

  it('reports a report written under a brief-chosen name with its size and path', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { fs.appendFileSync('.lane/run.log', 'EXIT=0\\n'); setTimeout(() => {}, 80) }, 80)")
    writeFileSync(join(f.lane, 'B7-lane-report-r2.md'), 'named')
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(0)
    expect(result.stdout.trim()).toContain(` report=5 reportPath=${join(f.lane, 'B7-lane-report-r2.md')} log=`)
  })

  it('names a report older than the run instead of reporting it', () => {
    const f = fixture("const fs = require('node:fs'); setTimeout(() => { fs.appendFileSync('.lane/run.log', 'EXIT=0\\n'); setTimeout(() => {}, 80) }, 80)")
    const old = join(f.lane, 'B7-lane-report-r1.md'); writeFileSync(old, 'old')
    const hour = (Date.now() - 3_600_000) / 1000; utimesSync(old, hour, hour)
    const result = run(f.root)
    expect(result.status, failureDiagnostic(f, result)).toBe(0)
    expect(result.stdout.trim()).toContain(` report=none older=${old} log=`)
  })

  it('shows detached fixture errors and visible receipt lines in failure diagnostics', () => {
    const f = fixture("throw new Error('fixture publication failed')")
    const result = run(f.root)
    const diagnostic = failureDiagnostic(f, result)
    expect(diagnostic).toContain('fixture publication failed')
    expect(diagnostic).toContain('run.log tail=["LANE_RUN_ID=')
  })
})

describe('wt-lane-wait lane-written completion markers', () => {
  it.each([
    ['as the last line', 'EXIT=0\n'],
    ['followed by more output', 'EXIT=0\nstill working\n'],
  ])('ignores lane-written EXIT=0 %s while its host record is nonterminal', (_shape, output) => {
    const f = fixture(`const fs = require('node:fs'); fs.appendFileSync('.lane/run.log', ${JSON.stringify(output)}); setTimeout(() => {}, 30_000)`)
    const result = run(f.root, '--pid', String(f.pid), '--timeout', '1')
    expect(readFileSync(join(f.lane, 'run.log'), 'utf8')).toMatch(new RegExp(`${output}$`))
    expect(() => process.kill(f.pid, 0)).not.toThrow()
    const pointer = JSON.parse(readFileSync(join(f.host, 'supervision', 'current.json'), 'utf8'))
    const record = JSON.parse(readFileSync(join(f.host, 'supervision', `${pointer.runId}.json`), 'utf8'))
    expect(record.state).toBe('running')
    expect(record.exit).toBeUndefined()
    expectBudgetEndedLaneAlive(result, f.pid)
    expect(result.stderr).toBe('')
  })
})
