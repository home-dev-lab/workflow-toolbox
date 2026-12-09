import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { readProcessLiveness } from '../../../../../plugin/bin/lib/host/process-signals.mjs'

const WAITER = fileURLToPath(new URL('../../../../../plugin/bin/wt-lane-wait.mjs', import.meta.url))
const running = { runId: '1-1', workerPid: 42, childPid: 43, state: 'running' }
const exitedZero = { ...running, state: 'exited', exit: 0 }
const RUNNING = { status: 'running', worker: 'running', child: 'running' }
const GONE = { status: 'gone', worker: 'gone', child: 'gone' }
const ORPHAN = { status: 'worker-gone-child-alive', worker: 'gone', child: 'running' }

// Every case runs main() with the production liveness mapping: the fake process.kill throws the
// scenario's error code (ESRCH, EPERM, EIO) or succeeds, and every probe is recorded.
export const pidCases = [
  { title: 'wrong live pid is refused before waiting', pid: 99, filePid: 42, records: [running], status: 3, numbers: [99, 42], suggest: 42, waits: 0, probes: [] },
  { title: 'wrong pid is refused using the pid file alone', pid: 99, filePid: 42, records: [], status: 3, numbers: [99, 42], suggest: 42, waits: 0, probes: [] },
  { title: 'wrong pid is refused using supervision alone', pid: 99, records: [running], status: 3, numbers: [99, 42], suggest: 42, waits: 0, probes: [] },
  { title: 'a stale pid file cannot override current supervision', pid: 88, filePid: 88, records: [running], status: 3, numbers: [88, 42], suggest: 42, waits: 0, probes: [] },
  { title: 'a wrong pid never reports the exit-0 record of a lane it does not own', pid: 99, filePid: 42, records: [exitedZero], status: 3, numbers: [99, 42], noDone: true, suggest: null, waits: 0, probes: [] },
  { title: 'the suggested pid is a running lane, not the first slot', pid: 99, records: [{ ...exitedZero, slot: 'a' }, { ...running, workerPid: 77, slot: 'b' }], status: 3, numbers: [99, 42, 77], suggest: 77, waits: 0, probes: [] },
  { title: 'a pid file naming an ended lane is not suggested', pid: 99, filePid: 42, records: [{ ...exitedZero, slot: 'a' }, { ...running, workerPid: 77, slot: 'b' }], status: 3, numbers: [99, 77], suggest: 77, waits: 0, probes: [] },
  { title: 'a gone pid with nothing recorded is refused at once', pid: 42, probe: 'ESRCH', records: [], status: 3, numbers: [42], waits: 0, probes: [[42, 0]] },
  { title: 'permission denial means alive: nothing recorded keeps waiting', pid: 42, probe: 'EPERM', records: [], status: 1, waits: 1, minProbes: 1 },
  { title: 'an unexpected probe failure is unknown: nothing recorded keeps waiting', pid: 42, probe: 'EIO', records: [], status: 1, waits: 1, minProbes: 1 },
  { title: 'a waiter armed before publication is refused when another pid is published', pid: 99, records: [], later: [running], timeout: '60', status: 3, numbers: [99, 42], suggest: 42, waits: 1 },
  { title: 'a waiter armed before publication waits on when its own pid is published', pid: 42, records: [], later: [running], status: 125, waits: 1 },
  { title: 'dead pid with an end marker reports completion', filePid: 42, records: [{ ...running, state: 'exited', exit: 7 }], verdict: GONE, probe: 'ESRCH', status: 7, done: true, waits: 0, probes: [] },
  { title: 'right pid still waits', filePid: 42, records: [running], status: 125, waits: 1, probes: [] },
  { title: 'right pid of a dead lane with no end marker gets the base died line', filePid: 42, records: [running], verdict: GONE, probe: 'ESRCH', status: 1, died: true, waits: 1, probes: [] },
  { title: 'an orphaned lane (worker gone, child alive) is waited on, never refused', filePid: 42, records: [running], verdict: ORPHAN, probe: 'ESRCH', status: 125, stdout: /gone; child pid 43 still running/, waits: 1, probes: [] },
  { title: 'a terminating lane is waited on, never refused', filePid: 42, records: [{ ...running, state: 'terminating' }], verdict: ORPHAN, probe: 'ESRCH', status: 125, stdout: /state=terminating/, waits: 1, probes: [] },
  { title: 'a matching supervision slot wins over a different pid file', filePid: 88, records: [{ ...running, workerPid: 88 }, running], status: 125, waits: 1, probes: [] },
  { title: 'omitted pid retains the existing dead-lane result', implicit: true, filePid: 42, records: [running], verdict: GONE, probe: 'ESRCH', status: 1, waits: 1, probes: [] },
  { title: 'terminal state without an exit retains unknown completion', filePid: 42, records: [{ ...running, state: 'exited' }], verdict: GONE, probe: 'ESRCH', status: 1, waits: 1, probes: [] },
  { title: 'a recorded exit without a terminal state keeps the base dead-lane result', filePid: 42, records: [{ ...running, exit: 7 }], verdict: GONE, probe: 'ESRCH', status: 1, waits: 1, probes: [] },
]

function fakeProcess(scenario, result) {
  return { argv: ['node', 'waiter', '--help'], env: {},
    stdout: { write: (text) => { result.stdout += text } },
    stderr: { write: (text) => { result.stderr += text } },
    kill: (target, signal) => {
      result.probes.push([target, signal])
      if (scenario.probe && scenario.probe !== 'none') throw Object.assign(new Error('fake process table'), { code: scenario.probe })
    } }
}

function currentRecords(scenario, result) {
  const records = result.waits > 0 && scenario.later ? scenario.later : scenario.records
  return records.map(({ slot = null, ...record }) => ({ slot, record }))
}

function fakeContext(scenario, result) {
  return { process: fakeProcess(scenario, result), path, Int32Array, SharedArrayBuffer, readProcessLiveness,
    Date: { now: () => result.now }, Atomics: { wait: (_a, _i, _v, ms) => { result.waits++; result.now += ms } },
    readFileSync: () => { if (!scenario.filePid) throw new Error('no pid'); return String(scenario.filePid) },
    realpathSync: (value) => value, statSync: () => { throw new Error('no report') },
    resolveLaneReport: () => ({ status: 'none' }), laneRunStartMs: () => Number.NaN,
    laneHostDir: () => '/host', laneHostPlatform: 'linux', legacySupervision: () => [],
    readCurrentSupervisions: () => currentRecords(scenario, result),
    classifyLane: (record) => !record ? { status: 'unknown', worker: 'unknown', child: 'unknown' } : scenario.verdict ?? RUNNING,
    result }
}

function caseArgs(scenario) {
  const pid = scenario.pid ?? 42
  return ['--dir', '/fixture', '--timeout', scenario.timeout ?? '0.01', ...(scenario.implicit ? [] : ['--pid', String(pid)])]
}

// The module's own top-level call runs first (with --help); the reset then isolates main(testArgs).
function runWaiter(scenario, testArgs, source) {
  const result = { stdout: '', stderr: '', waits: 0, now: 0, probes: [] }
  const context = { ...fakeContext(scenario, result), testArgs }
  const script = readFileSync(source, 'utf8').replace(/^import .*\n/gm, '')
  runInNewContext(`${script}\nresult.stdout = ''; result.stderr = ''; result.probes.length = 0; process.argv = ['node', 'waiter', ...testArgs]; result.status = main()`, context)
  return result
}

export const runPidCase = (scenario, source = WAITER) => runWaiter(scenario, caseArgs(scenario), source)
export const runWaiterHelp = (source = WAITER) => runWaiter({ records: [] }, ['--help'], source)

export const WAITER_DOCS = ['plugin/agent-templates/pilot.md', 'plugin/launch-agents/agents/pilot.md']
  .map((file) => ({ file, text: readFileSync(fileURLToPath(new URL(`../../../../../${file}`, import.meta.url)), 'utf8') }))
