import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

const SOURCE = new URL('../../plugin/bin/wt-lane-wait.mjs', import.meta.url)
export const runningLane = { runId: '42-1', state: 'running', workerPid: 42, childPid: 43 }
const alive = { status: 'running', worker: 'running', child: 'running' }

function scenarioFiles(options, calls) {
  return {
    realpathSync(dir) { calls.push(['realpath', dir]); return dir },
    readFileSync(file, encoding) {
      calls.push(['read', file, encoding])
      if (file === '/host/pid' && encoding === 'utf8') return '42\n'
      throw new Error(`unexpected read: ${file}`)
    },
    statSync(file) {
      calls.push(['stat', file])
      if (file !== options.report?.path) throw new Error(`unexpected stat: ${file}`)
      return { size: options.report.size }
    },
    resolveLaneReport(dir, start) {
      calls.push(['report', dir, start])
      return options.report ?? { status: 'none', older: null }
    },
  }
}

function scenarioRecords(options, calls, clock) {
  const snapshots = options.snapshots ?? [{ record: runningLane, verdict: alive }]
  const snapshot = () => snapshots[Math.min(clock.tick, snapshots.length - 1)]
  return {
    readCurrentSupervisions(dir) {
      calls.push(['records', dir, clock.tick])
      const record = snapshot().record
      return record ? [{ record }] : []
    },
    classifyLane(record) { calls.push(['classify', record]); return snapshot().verdict ?? alive },
    readProcessLiveness(_process, pid) { calls.push(['liveness', pid]); return { status: 'alive' } },
  }
}

export function runWaitScenario(options = {}, source = readFileSync(SOURCE, 'utf8')) {
  const clock = { now: 0, tick: 0 }, calls = []
  let stdout = '', stderr = ''
  const process = { env: {}, argv: ['node', 'waiter', '--dir', '/fixture', '--timeout', '0.01', '--poll', '0.002', ...(options.args ?? [])],
    stdout: { write(text) { stdout += text } }, stderr: { write(text) { stderr += text } } }
  const context = { process, path: path.posix, Int32Array, SharedArrayBuffer,
    Date: { now() { calls.push(['now', clock.now]); return clock.now } },
    Atomics: { wait(_array, _index, _value, ms) { calls.push(['wait', ms]); clock.now += ms; clock.tick++ } },
    laneHostDir(dir) { calls.push(['host', dir]); return '/host' },
    laneHostPlatform: options.platform ?? 'linux', legacySupervision: () => [],
    laneRunStartMs: () => 1000,
    ...scenarioFiles(options, calls), ...scenarioRecords(options, calls, clock) }
  runInNewContext(source.replace(/^import .*\n/gm, ''), context)
  return { status: process.exitCode, stdout, stderr, calls }
}
