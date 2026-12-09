#!/usr/bin/env node
// wt-lane-wait.mjs -- wait for one detached external lane without reading its log body.

import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { classifyLane, laneHostPlatform, readCurrentSupervisions } from './lib/lane-supervisor-core.mjs'
import { laneHostDir } from './lib/host/lane-host-dir.mjs'
import { legacySupervision } from './lib/lane-supervisor-core.mjs'
import { launcherId } from './lib/launcher-routing.mjs'
import { startLauncherWait } from './lib/launcher-wait.mjs'
import { laneRunStartMs, resolveLaneReport } from './lib/host/lane-report.mjs'
import { readProcessLiveness } from './lib/host/process-signals.mjs'

const DEFAULT_POLL = 30
const DEFAULT_TIMEOUT = 3300
const TERMINAL_PUBLICATION_MS = 1_000
const WAIT_BUDGET_EXIT = 125
const ABANDONMENT_CAUSES = new Map([
  ['grace-default', 'timeout'], ['extension-ceiling', 'timeout'],
  ['idle', 'idle'], ['owner', 'owner'], ['grace-error', 'grace-error'],
])

function usage() {
  return [
    'Usage: node wt-lane-wait.mjs --dir <worktree> [--pid <n>] [--poll 30] [--timeout <s>]',
    '       node wt-lane-wait.mjs --launcher-agent <id> [--poll 30] [--timeout <s>]',
    'Launcher mode returns 0 on the first unconsumed event; its persistent cursor prevents replay. WT_LAUNCHER_AGENT is the fallback when --dir is absent.',
    '--timeout bounds this waiter only; it does not stop the lane.',
    '--pid must name the recorded lane worker (the pid= line wt-lane.mjs prints), not its launcher. A pid no current record carries while another lane pid is recorded, or a gone pid while none is recorded, is refused with exit 3 and one stderr line naming the recorded pid(s), checked on every poll until a record matches; no LANE line is printed.',
    'Exit codes: lane exit for LANE DONE; 1 unknown exit/refusal; 2 invalid arguments or supervision; 3 pid refused (a lane\'s own exit 3 prints LANE DONE exit=3);',
    '125 WAIT BUDGET ENDED (lane still running or liveness unknown). Read the outcome, since lane exits can also be 125.',
    'A lane exit of 124 is LANE DONE, not evidence of a timeout. Abandonment is LANE DONE exit=126 cause=timeout|idle|owner|grace-error, from decisionSource.',
    'Non-running budget outcomes include state; decision-needed also includes timeoutAt and decisionDueAt.',
  ].join('\n')
}

const waiterArgument = (value, fallback = null) => value ?? fallback

function parseArguments(argv) {
  const out = { dir: null, pid: null, poll: DEFAULT_POLL, timeout: DEFAULT_TIMEOUT }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    switch (arg) {
      case '--dir': out.dir = waiterArgument(argv[++i]); break
      case '--launcher-agent': out.launcherAgentId = waiterArgument(argv[++i], ''); break
      case '--pid': out.pid = waiterArgument(argv[++i]); break
      case '--poll': out.poll = Number(argv[++i]); break
      case '--timeout': out.timeout = Number(argv[++i]); break
      case '--help': case '-h': return { help: true }
      default: return { error: `unknown argument: ${arg}` }
    }
  }
  return out
}

function waiterIdentityError(out) {
  if (!out.dir && !out.launcherAgentId) return 'missing required --dir or --launcher-agent'
  if (out.dir && out.launcherAgentId) return '--dir and --launcher-agent cannot be combined'
  if (out.launcherAgentId !== undefined) {
    try { launcherId(out.launcherAgentId) } catch (error) { return error.message }
  }
  return null
}

function argumentError(out) {
  const identityError = waiterIdentityError(out)
  if (identityError) return identityError
  if (!Number.isFinite(out.poll) || out.poll <= 0) return '--poll must be a positive number of seconds'
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) return '--timeout must be a positive number of seconds'
  if (out.pid !== null && (!/^\d+$/.test(out.pid) || Number(out.pid) <= 0)) return '--pid must be a positive process id'
  return null
}

function parse(argv) {
  const out = parseArguments(argv)
  if (out.help || out.error) return out
  if (!out.dir) out.launcherAgentId ??= process.env.WT_LAUNCHER_AGENT
  const error = argumentError(out)
  if (error) return { error }
  // Keep the waiter and the recorded lane identity on the same spelling when TMPDIR
  // traverses a macOS /private symlink.
  if (out.dir) { try { out.dir = realpathSync(out.dir) } catch { out.dir = path.resolve(out.dir) } }
  return out
}

function pidFromFile(file) {
  try {
    const value = readFileSync(file, 'utf8').trim()
    return /^\d+$/.test(value) ? Number(value) : null
  } catch { return null }
}

function reportSize(file) {
  try { return `${statSync(file).size}` } catch { return 'none' }
}

// `report=<bytes>` for `.lane/report.md`; a report under another name also prints its path.
function reportField(worktree, record) {
  const found = resolveLaneReport(worktree, laneRunStartMs(record))
  if (found.status === 'unknown') return 'report=unknown'
  if (found.status === 'none') return found.older ? `report=none older=${found.older}` : 'report=none'
  const size = reportSize(found.path)
  return path.basename(found.path) === 'report.md' ? `report=${size}` : `report=${size} reportPath=${found.path}`
}

function publicationPending(record) {
  return ['terminating', 'launch-failed', 'exited', 'abandoned'].includes(record?.state)
}

function currentRecordFor(dir, pid) {
  return readCurrentSupervisions(dir).map((item) => item.record).find((item) => item.workerPid === pid) ?? null
}

function awaitingPublication(record, currentRecord, seenRecord) {
  return publicationPending(record) || (!currentRecord && seenRecord)
}

function abandonmentCause(source) {
  const cause = ABANDONMENT_CAUSES.get(source)
  return cause ? ` cause=${cause}` : ''
}

function terminalCause(exit, record) {
  if (record?.state === 'abandoned') return abandonmentCause(record.decisionSource)
  if (laneHostPlatform === 'win32' && exit.text === '137') return ' cause=unavailable-on-this-platform signal=unavailable'
  return record?.killedBy ? ` cause=${record.killedBy.cause} signal=${record.killedBy.signal}` : ''
}

function printDone(exit, record, lane, log) {
  const cause = terminalCause(exit, record)
  process.stdout.write(`LANE DONE exit=${exit.text}${cause} ${reportField(path.dirname(lane), record)} log=${log}\n`)
  return exit.status
}

function terminalResult(record, lane, log) {
  if (['exited', 'abandoned', 'launch-failed'].includes(record?.state) && Number.isInteger(record.exit)) {
    const value = record.exit
    return printDone({ text: String(value), status: value >= 0 && value <= 255 ? value : 1 }, record, lane, record.log ?? log)
  }
  if (['exited', 'abandoned', 'launch-failed'].includes(record?.state) && record.exit !== undefined) {
    process.stdout.write('LANE DIED exit=unknown\n')
    return 1
  }
  return null
}

function budgetState(record) {
  if (!record || record.state === 'running') return ''
  const state = ` state=${record.state}`
  return record.state === 'decision-needed'
    ? `${state} timeoutAt=${record.timeoutAt ?? 'unknown'} decisionDueAt=${record.decisionDueAt ?? 'unknown'}`
    : state
}

function budgetEnded(pid, record, verdict) {
  let evidence = `liveness unknown (${verdict.reason ?? 'process evidence unavailable'})`
  if (verdict.worker === 'running') evidence = 'still running'
  else if (verdict.worker === 'gone' && verdict.child === 'running') {
    evidence = `gone; child pid ${record.childPid} still running`
  }
  process.stdout.write(`WAIT BUDGET ENDED: lane pid ${pid} ${evidence}${budgetState(record)}\n`)
  return WAIT_BUDGET_EXIT
}

function publicationBudgetEnded(record, currentRecord, pid) {
  if (currentRecord) {
    const verdict = classifyLane(record)
    const gone = verdict.worker === 'gone' && verdict.child === 'gone'
    if (!gone && verdict.status !== 'gone') return budgetEnded(pid, record, verdict)
  }
  process.stdout.write('LANE DIED exit=unknown\n')
  return 1
}

function inspectProgress(record, deadline, progress, pid) {
  const verdict = classifyLane(record)
  if (verdict.status === 'gone') {
    // Only a host record can supply the exit. Allow its detached publisher a bounded window.
    progress.goneSince ??= Date.now()
    if (!record || Date.now() >= Math.min(deadline, progress.goneSince + TERMINAL_PUBLICATION_MS)) {
      process.stdout.write('LANE DIED exit=unknown\n')
      return 1
    }
  } else progress.goneSince = null
  if (Date.now() >= deadline) {
    if (!record) { process.stdout.write('LANE DIED exit=unknown\n'); return 1 }
    return budgetEnded(pid, record, verdict)
  }
  return null
}

function waitForLane(opts, lane, pid, log, checkPid) {
  const deadline = Date.now() + opts.timeout * 1000
  let seenRecord = null
  const progress = { goneSince: null }
  while (true) {
    const currentRecord = currentRecordFor(opts.dir, pid)
    if (currentRecord) seenRecord = currentRecord
    // Until a record carries the pid, every poll re-checks it: a record may be published after arming.
    const refusal = seenRecord ? null : checkPid()
    if (refusal !== null) return refusal
    const record = currentRecord ?? seenRecord
    const terminal = terminalResult(record, lane, log)
    if (terminal !== null) return terminal
    if (awaitingPublication(record, currentRecord, seenRecord)) {
      if (Date.now() >= deadline) {
        return publicationBudgetEnded(record, currentRecord, pid)
      }
    } else {
      const result = inspectProgress(record, deadline, progress, pid)
      if (result !== null) return result
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(opts.poll * 1000, Math.max(1, deadline - Date.now())))
  }
}

const PID_REFUSED_EXIT = 3
const TERMINAL_STATES = ['exited', 'abandoned', 'launch-failed']
const isRecordedPid = (pid) => Number.isSafeInteger(pid) && pid > 0

// The host pid file stands in only when no current record names a worker pid.
function recordedLanes(dir, filePid) {
  const lanes = readCurrentSupervisions(dir).filter(({ record }) => isRecordedPid(record.workerPid))
    .map(({ slot, record }) => ({ pid: record.workerPid, slot, state: String(record.state ?? 'unknown') }))
  if (lanes.length === 0 && isRecordedPid(filePid)) lanes.push({ pid: filePid, slot: null, state: 'pid-file' })
  return lanes
}

// Never suggest an ended lane: waiting on it reports a previous run's exit.
function suggestedPid(lanes, filePid) {
  const live = lanes.filter((lane) => !TERMINAL_STATES.includes(lane.state))
  return (live.find((lane) => lane.pid === filePid) ?? live[0])?.pid ?? null
}

function refuseUnrecordedPid(pid, lanes, filePid) {
  const recorded = lanes.map((lane) => `${lane.pid} (${lane.slot ?? 'default'} ${lane.state})`).join(', ')
  const suggestion = suggestedPid(lanes, filePid)
  const advice = suggestion === null ? 'no running lane is recorded; pass the pid= line its launch prints' : `pass --pid ${suggestion}`
  process.stderr.write(`wt-lane-wait: pid ${pid} is not the lane worker; recorded lane pid(s): ${recorded}; ${advice}\n`)
  return PID_REFUSED_EXIT
}

// Runs only while no current record carries the explicit pid; a matched record keeps the base
// wait, whatever its liveness. Existence is not identity, so only a confirmed gone pid is refused.
function unmatchedPidResult(dir, pid, hostDir) {
  const filePid = pidFromFile(path.join(hostDir, 'pid'))
  const lanes = recordedLanes(dir, filePid)
  if (lanes.some((lane) => lane.pid === pid)) return null
  if (lanes.length > 0) return refuseUnrecordedPid(pid, lanes, filePid)
  if (readProcessLiveness(process, pid).status !== 'gone') return null
  process.stderr.write(`wt-lane-wait: pid ${pid} is not running and no lane pid is recorded; launch the lane, then pass the pid= line it prints\n`)
  return PID_REFUSED_EXIT
}

function main(argv = process.argv.slice(2)) {
  const opts = parse(argv)
  if (opts.help) { process.stdout.write(`${usage()}\n`); return 0 }
  if (opts.error) { process.stderr.write(`wt-lane-wait: ${opts.error}\n${usage()}\n`); return 2 }
  if (opts.launcherAgentId) return startLauncherWait(opts.launcherAgentId, opts)
  if (typeof classifyLane !== 'function' || typeof readCurrentSupervisions !== 'function') {
    process.stderr.write('wt-lane-wait: Refused: the installed workflow-toolbox plugin is too old for this adopted waiter; update the plugin and re-adopt wt-lane-wait.mjs.\n')
    return 1
  }
  return waitInDirectory(opts)
}

function waitInDirectory(opts) {
  const lane = path.join(opts.dir, '.lane')
  const hostDir = laneHostDir(opts.dir)
  if (readCurrentSupervisions(opts.dir).length === 0 && legacySupervision(opts.dir).length) {
    process.stderr.write(`wt-lane-wait: legacy lane supervision in ${opts.dir} ignored (written by a pre-upgrade launcher; it lives in lane-writable space)\n`)
    return 2
  }
  const pid = opts.pid === null ? pidFromFile(path.join(hostDir, 'pid')) : Number(opts.pid)
  if (!pid) {
    process.stderr.write('wt-lane-wait: no valid lane pid; pass --pid or launch a lane\n')
    return 2
  }
  const checkPid = opts.pid === null ? () => null : () => unmatchedPidResult(opts.dir, pid, hostDir)
  return waitForLane(opts, lane, pid, path.join(hostDir, 'run.log'), checkPid)
}

try { process.exitCode = main() } catch (error) {
  process.stderr.write(`wt-lane-wait: launcher delivery unknown: ${error.message}\n`)
  process.exitCode = 1
}
