import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createCodexBrokerOwnership } from './process-snapshot-budget.mjs'
import { freemem } from 'node:os'
import * as darwin from './darwin.mjs'
import * as linux from './linux.mjs'
import * as posix from './posix.mjs'
import * as win32 from './win32.mjs'
import { readProcessExecutionState, readProcessGroupLiveness, readProcessLiveness, sendProcessSignal } from './process-signals.mjs'
import { readProcessIdentity } from './process-identity.mjs'

const implementations = { aix: posix, darwin, freebsd: posix, linux, sunos: posix, win32 }
const evidenceLabels = { linux: 'ubuntu-latest', darwin: 'macos-latest', win32: 'windows-latest' }

export function createHostAdapter({ platform = process.platform, invoke, evidenceRoot, mutate = (value) => value, unavailableFallback = false } = {}) {
  const implementation = implementations[platform]
  if (!implementation && unavailableFallback) return unavailableAdapter(platform, `host adapter unavailable on ${platform}`)
  if (!implementation) throw new Error(`host adapter unavailable on ${platform}`)
  const captured = evidenceRoot ? readEvidence(platform, evidenceRoot, mutate) : null
  const invocation = adapterInvocation(implementation, captured, invoke)
  const adapter = {
    platform,
    readProcessRelationships: () => implementation.readProcessRelationships(invocation),
    readProcessSnapshot: (options) => implementation.readProcessSnapshot(invocation, options),
    readAvailableMemory: () => readAvailableMemory(platform, invocation),
    resolveCanonicalPath: (input) => implementation.resolveCanonicalPath(invocation, input),
    endProcessFamily: (pid) => implementation.endProcessFamily(invocation, pid),
    forceEndProcessFamily: (pid) => implementation.forceEndProcessFamily(invocation, pid),
    readProcessLiveness: (pid) => readProcessLiveness(invocation, pid),
    readProcessExecutionState: (pid) => readProcessExecutionState(platform, invocation, pid),
    readProcessIdentity: (pid) => readProcessIdentity(platform, invocation, pid),
    sendProcessSignal: (pid, signal) => sendProcessSignal(invocation, pid, signal),
    readProcessGroupLiveness: (pid) => readProcessGroupLiveness(platform, invocation, pid),
    createCodexBrokerOwnership: (env) => createCodexBrokerOwnership(adapter, env),
  }
  if (!captured) return adapter
  return { ...adapter, evidence: () => evidenceSummary(platform, captured) }
}

function adapterInvocation(implementation, captured, invoke) {
  return captured ? evidenceInvocation(implementation, captured) : invoke ?? realInvocation()
}

// A busy host's process table (`ps`, or the PowerShell snapshot) can exceed the 1 MiB child-output default;
// past it spawnSync fails with ENOBUFS and discovery would read as unavailable.
const COMMAND_OUTPUT_MAX_BYTES = 64 * 1024 * 1024

function realInvocation() {
  return {
    run(command, args, options = {}) {
      try {
        const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, maxBuffer: COMMAND_OUTPUT_MAX_BYTES, ...options })
        return { status: result.status ?? 'unavailable', stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ?? null }
      } catch (error) {
        return { status: 'unavailable', stdout: '', stderr: '', error }
      }
    },
    read(file) {
      try { return { status: 'read', value: readFileSync(file, 'utf8') } } catch (error) { return { status: 'unavailable', value: '', reason: error?.code ?? String(error) } }
    },
    listProcesses() {
      return linux.readLinuxProcProcesses({ readFile: readFileSync, readDirectory: readdirSync, observedAt: Date.now() })
    },
    freeMemory: () => freemem(),
    kill: (pid, signal) => process.kill(pid, signal),
    realpath(input) {
      try { return { status: 'resolved', path: realpathSync.native(input) } } catch (error) { return { status: 'unavailable', path: null, reason: error?.code ?? String(error) } }
    },
    killGroup(pid, signal = 'SIGTERM') {
      try { process.kill(-Number(pid), signal); return { status: 'ended', kind: 'posix_process_group' } } catch (error) { return { status: 'unavailable', kind: 'posix_process_group', reason: error?.code ?? String(error) } }
    },
    killTree(pid, force = false) {
      const args = ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])]
      const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true })
      return result.status === 0 ? { status: 'ended', kind: 'process_tree' } : { status: 'unavailable', kind: 'process_tree', reason: `taskkill exited ${String(result.status)}` }
    },
  }
}

// A platform with no implementation degrades to a named "unavailable" adapter instead of throwing at import:
// every consumer already turns a throwing read into a legible "unavailable on this platform".
function unavailableAdapter(platform, reason) {
  const unavailable = () => { throw new Error(reason) }
  const adapter = { available: false, platform, reason, readAvailableMemory: () => ({ mib: null, source: `available memory on ${platform}`, reason: 'unsupported platform' }), readProcessRelationships: unavailable, readProcessSnapshot: unavailable, endProcessFamily: () => ({ status: 'unavailable', reason }), forceEndProcessFamily: () => ({ status: 'unavailable', reason }) }
  adapter.readProcessExecutionState = adapter.readProcessLiveness = adapter.readProcessGroupLiveness = () => ({ status: 'unknown', reason })
  adapter.readProcessIdentity = () => ({ status: 'unknown', reason })
  adapter.sendProcessSignal = () => ({ status: 'unknown', reason })
  return { ...adapter, createCodexBrokerOwnership: (env) => createCodexBrokerOwnership(adapter, env) }
}

export const hostAdapter = createHostAdapter({ unavailableFallback: true })

function readEvidence(platform, evidenceRoot, mutate) {
  const label = evidenceLabels[platform]
  const plainDirectory = join(evidenceRoot, label)
  const directory = existsSync(plainDirectory) ? plainDirectory : join(evidenceRoot, `host-platform-evidence-${label}`)
  return mutate({
    processTable: JSON.parse(readFileSync(join(directory, 'process-table.json'), 'utf8')),
    termination: JSON.parse(readFileSync(join(directory, 'process-group-terminate.json'), 'utf8')),
    path: JSON.parse(readFileSync(join(directory, 'path-resolve.json'), 'utf8')),
    memory: JSON.parse(readFileSync(join(directory, 'memory-available.json'), 'utf8')),
  })
}

const evidenceSummary = (platform, captured) => ({
  platform,
  runnerLabel: captured.processTable.provenance.runnerImage.label,
  runId: captured.processTable.provenance.runId,
  path: captured.path,
  termination: { childPid: captured.termination.pids.childPid, ...captured.termination.operation },
})

const operationKey = ({ command, args }) => JSON.stringify([command, args])

function evidenceInvocation(implementation, captured) {
  const operations = new Map([
    [operationKey(implementation.processRelationshipOperation), captured.processTable.processTable],
    [operationKey(implementation.processSnapshotOperation), captured.processTable.processSnapshot],
    [operationKey({ command: 'vm_stat', args: [] }), captured.memory.macos.vmStat],
  ].filter(([, result]) => result))
  return {
    run(command, args) {
      const key = operationKey({ command, args })
      const result = operations.get(key)
      if (!result) throw new Error(`captured host evidence has no invocation for ${command} ${args.join(' ')}`)
      const stdout = result.raw ?? result.stdout ?? ''
      return { status: result.exitCode, stdout, stderr: result.stderr ?? (result.exitCode === 0 ? '' : stdout) }
    },
    read(file) {
      if (file !== '/proc/meminfo' || captured.memory.linux.status !== 'measured') return { status: 'unavailable', value: '', reason: 'file absent from captured evidence' }
      return { status: 'read', value: `${captured.memory.linux.raw}\n` }
    },
    freeMemory() {
      if (captured.memory.osMemory.status !== 'measured') throw new Error('free memory absent from captured evidence')
      return captured.memory.osMemory.freeBytes
    },
    realpath(input) {
      const samples = [captured.path.tempDirectory.machineEvidence, captured.path.symlinkedDirectory, captured.path.windowsUnc?.machineEvidence].filter(Boolean)
      const sample = samples.find((item) => item.input === input)
      return sample?.realpath ? { status: 'resolved', path: sample.realpath } : { status: 'unavailable', path: null, reason: 'path absent from captured evidence' }
    },
    killGroup(pid) {
      return pid === captured.termination.pids.childPid && captured.termination.termination.exitCode === 0
        ? { status: 'ended', kind: 'posix_process_group' }
        : { status: 'unavailable', kind: 'posix_process_group', reason: 'termination absent from captured evidence' }
    },
    killTree(pid) {
      return pid === captured.termination.pids.childPid && captured.termination.termination.exitCode === 0
        ? { status: 'ended', kind: 'process_tree' }
        : { status: 'unavailable', kind: 'process_tree', reason: 'termination absent from captured evidence' }
    },
  }
}

function readAvailableMemory(platform, invoke) {
  if (platform === 'linux') {
    const result = invoke.read('/proc/meminfo')
    const match = result.status === 'read' ? /^MemAvailable:\s+(\d+)\s+kB$/m.exec(result.value) : null
    return match
      ? { mib: Math.floor(Number(match[1]) / 1024), source: 'MemAvailable from /proc/meminfo' }
      : { mib: null, source: 'MemAvailable from /proc/meminfo', reason: result.status === 'read' ? 'field missing' : 'unreadable' }
  }
  if (platform === 'darwin') {
    const result = invoke.run('vm_stat', [], { timeout: 3_000 })
    const pageSize = /page size of (\d+) bytes/.exec(result.stdout)
    const pages = [...String(result.stdout).matchAll(/^Pages (?:free|inactive|speculative):\s+(\d+)\./gm)].reduce((sum, match) => sum + Number(match[1]), 0)
    return result.status === 0 && pageSize && pages > 0
      ? { mib: Math.floor(pages * Number(pageSize[1]) / 1024 / 1024), source: 'free, inactive, and speculative pages from vm_stat' }
      : { mib: null, source: 'free, inactive, and speculative pages from vm_stat', reason: result.status === 0 ? 'fields missing' : 'unreadable' }
  }
  if (platform === 'win32') {
    try {
      const bytes = invoke.freeMemory()
      return Number.isFinite(bytes) && bytes > 0
        ? { mib: Math.floor(bytes / 1024 / 1024), source: 'free memory from os.freemem()' }
        : { mib: null, source: 'free memory from os.freemem()', reason: 'invalid value' }
    } catch { return { mib: null, source: 'free memory from os.freemem()', reason: 'unreadable' } }
  }
  try {
    const bytes = invoke.freeMemory()
    return Number.isFinite(bytes) && bytes > 0
      ? { mib: Math.floor(bytes / 1024 / 1024), source: `free memory from os.freemem() on ${platform}` }
      : { mib: null, source: `free memory from os.freemem() on ${platform}`, reason: 'invalid value' }
  } catch { return { mib: null, source: `free memory from os.freemem() on ${platform}`, reason: 'unreadable' } }
}
