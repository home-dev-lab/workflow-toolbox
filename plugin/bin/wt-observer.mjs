#!/usr/bin/env node

import { watch } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { handleHelpFlag } from './lib/cli-help.mjs'
import { createConfiguredObserverPass } from './lib/host/observer-pass.mjs'
import { queueSnapshotSlug } from './lib/queue-snapshot-path.mjs'

const HELP = `wt-observer — watches this session's own transcript, checks for a mechanical
premature-stop condition, and otherwise asks an external model whether the session's actions match
a recorded lesson. Silence is the steady state; degraded passes explain themselves on stderr.

Options:
  --project <dir>   project whose session transcript to watch (default: cwd)
  --index <path>    lesson knowledge-base index (default: project memory/MEMORY.md)
  --poll <seconds>  unconditional poll floor (default: 60)
  --once            run one pass immediately, then exit
  --help, -h        print this text and exit 0

Environment:
  WT_OBSERVER_LESSON_INDEX          lesson knowledge-base index path
  WT_OBSERVER_LANE_INTERVAL_MINUTES  minimum time between model calls (default: 30)
  WT_OBSERVER_IDLE_MINUTES           transcript quiet time before a stop (minimum: 5)
  WT_OBSERVER_COST_LOG               cost log path (default: state/wt-observer/lane-cost.jsonl)
  WT_OBSERVER_STATE_DIR              shared rate-limit state (default: state/wt-observer)
`

const MAX_TIMER_MS = 0x7fffffff
const MAX_POLL_SECONDS = Math.floor(MAX_TIMER_MS / 1000)
const DEFAULT_POLL_SECONDS = 60
const DEFAULT_TIMEOUT_SECONDS = Number(process.env.WT_OBSERVER_TIMEOUT_SECONDS || 45)
const DEFAULT_MAX_DELTA_BYTES = Number(process.env.WT_OBSERVER_MAX_DELTA_BYTES || 12_000)
const DEFAULT_MANDATE_FRESHNESS_MINUTES = Number(process.env.WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES || 480)

process.stdout.on('error', () => {
  process.exit(0)
})

function writeError(line) {
  try {
    process.stderr.write(`${line}\n`)
  } catch {
    // stderr failure leaves exit status as the remaining signal.
  }
}

function fail(detail) {
  writeError(`WT_OBSERVER FAILED: ${String(detail).replace(/[\r\n]+/g, ' ')}`)
  process.exit(2)
}

function readNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function parseArgs(argv) {
  handleHelpFlag(argv, HELP, {
    valueFlags: ['--project', '--index', '--poll'],
    booleanFlags: ['--once'],
  })
  let projectDir = process.cwd()
  let indexPath = null
  let pollSeconds = DEFAULT_POLL_SECONDS
  let once = false

  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i]
    if (option === '--once') {
      once = true
      continue
    }
    const raw = argv[i + 1]
    const value = typeof raw === 'string' && raw.startsWith('--') ? undefined : raw
    const shown = value === undefined ? '(missing)' : String(value).replace(/[\r\n]+/g, ' ')
    if (option === '--project') {
      if (!value) fail(`missing value for --project (got ${shown})`)
      projectDir = value
      i += 1
      continue
    }
    if (option === '--index') {
      if (!value) fail(`missing value for --index (got ${shown})`)
      indexPath = value
      i += 1
      continue
    }
    if (option === '--poll') {
      const number = readNumber(value)
      if (number === null || number < 1 || number > MAX_POLL_SECONDS) {
        fail(`invalid --poll (minimum 1s, maximum ${MAX_POLL_SECONDS}s): ${shown}`)
      }
      pollSeconds = number
      i += 1
      continue
    }
    fail(`unknown option: ${String(option).replace(/[\r\n]+/g, ' ')}`)
  }

  return { once, pollSeconds, projectDir, indexPath }
}

function projectSlug(dir) {
  return path.resolve(dir).replace(/[^A-Za-z0-9-]/g, '-')
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function wakeSpool() {
  return process.env.WT_WAKE_SPOOL || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'wt-wake-channel', 'inbox')
}

function queueStateDir() {
  return process.env.WT_QUEUE_GATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'wt-queue-gate')
}

function defaultCostLog() {
  return path.join(defaultObserverStateDir(), 'lane-cost.jsonl')
}

function defaultObserverStateDir() {
  return path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'wt-observer')
}

function lessonIndexPath(configuredPath, projectDir, configDir) {
  const selected = configuredPath || process.env.WT_OBSERVER_LESSON_INDEX
  if (typeof selected === 'string' && selected.trim()) return path.resolve(selected)
  return path.join(configDir, 'projects', projectSlug(projectDir), 'memory', 'MEMORY.md')
}

function transcriptPathFor(projectDir, sessionId, configDir) {
  return path.join(configDir, 'projects', projectSlug(projectDir), `${sessionId}.jsonl`)
}

function subagentsDirFor(projectDir, sessionId, configDir) {
  return path.join(configDir, 'projects', projectSlug(projectDir), sessionId, 'subagents')
}

const args = parseArgs(process.argv.slice(2))
const projectDir = path.resolve(args.projectDir)
const sessionId = process.env.CLAUDE_CODE_SESSION_ID || ''
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude')
const transcriptPath = transcriptPathFor(projectDir, sessionId, configDir)
const subagentsDir = subagentsDirFor(projectDir, sessionId, configDir)
const stateDir = queueStateDir()
const mandatePath = path.join(process.env.WT_AUTONOMY_WATCH_MANDATE_DIR || stateDir, `engine-${projectSlug(projectDir)}.json`)
const spoolDir = wakeSpool()
const observerBin = process.env.WT_OBSERVER_BIN || 'opencode'
const observerModel = process.env.WT_OBSERVER_MODEL || 'openai/gpt-5.4'
const indexPath = lessonIndexPath(args.indexPath, projectDir, configDir)
const costLog = process.env.WT_OBSERVER_COST_LOG || defaultCostLog()
const observerStateDir = process.env.WT_OBSERVER_STATE_DIR || defaultObserverStateDir()
const laneState = path.join(observerStateDir, `lane-rate-${queueSnapshotSlug(projectDir)}-${sessionId.replace(/[^A-Za-z0-9-]/g, '-')}.json`)

if (!sessionId) fail('CLAUDE_CODE_SESSION_ID is required')

const triggerPass = createConfiguredObserverPass({
  projectDir, sessionId, transcriptPath, subagentsDir, stateDir, mandatePath, spoolDir,
  observerBin, observerModel, indexPath, costLog, laneState,
  maxDeltaBytes: DEFAULT_MAX_DELTA_BYTES, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  mandateFreshnessMinutes: DEFAULT_MANDATE_FRESHNESS_MINUTES,
}, { env: process.env, pollSeconds: args.pollSeconds }, { writeError })

function watchDir(dir) {
  try {
    const watcher = watch(dir, { persistent: false }, () => {
      void triggerPass('watch')
    })
    watcher.on('error', () => {})
  } catch {
    // Poll floor remains the correctness path.
  }
}

if (args.once) {
  await triggerPass('once')
  process.exit(0)
}

watchDir(path.dirname(transcriptPath))
watchDir(subagentsDir)
watchDir(stateDir)
watchDir(path.dirname(mandatePath))

for (;;) {
  await wait(args.pollSeconds * 1000)
  await triggerPass('poll')
}
