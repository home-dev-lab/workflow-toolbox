import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { posix } from 'node:path'

export const DEFAULT_PROC_ROOT = '/proc'
export const PROCFS_LOAD_SOURCE = '/proc/loadavg'

function requireProcfs(platform) {
  if (platform !== 'linux') {
    throw Object.assign(new Error(`procfs unavailable on ${platform}`), { code: 'PROCFS_UNAVAILABLE' })
  }
}

function procfsRootExists(exists, stat) {
  if (exists()) return true
  // existsSync also returns false for lookup errors. Only an error-preserving
  // lookup can distinguish a missing root from evidence that could not be read.
  try { stat(); return true } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return false
    throw error
  }
}

// Plain names only: with `withFileTypes` Node lstats every entry to fill in its type, and a
// process that exits mid-scan fails the whole listing with ENOENT. Numeric names in the
// root are always pid directories, so no type is needed. A listing failure still throws.
export function procPidNames(readdir, root = DEFAULT_PROC_ROOT) {
  return readdir(root).filter((name) => /^\d+$/.test(name))
}

// The seam is below path construction: injected readers see the same paths and arguments
// as the real filesystem. Errors stay intact so a caller can distinguish exit races from
// unreadable evidence. No operation substitutes an empty listing or zero for unavailable.
export function createProcfs({
  root = DEFAULT_PROC_ROOT, platform = process.platform,
  readFile = readFileSync, readdir = readdirSync, readlink = readlinkSync,
  realpath = realpathSync, stat = statSync, exists = existsSync,
} = {}) {
  const invoke = (reader, parts, args) => {
    requireProcfs(platform)
    return reader(parts.length ? posix.join(root, ...parts) : root, ...args)
  }
  return Object.freeze({
    available: platform === 'linux',
    rootExists: () => procfsRootExists(() => invoke(exists, [], []), () => invoke(stat, [], [])),
    listProcesses: (...args) => invoke(readdir, [], args),
    listProcessIds: () => invoke((dir) => procPidNames(readdir, dir), [], []),
    processDirectoryStat: (pid, ...args) => invoke(stat, [String(pid)], args),
    readCommandLine: (pid, ...args) => invoke(readFile, [String(pid), 'cmdline'], args),
    readProcessStat: (pid, ...args) => invoke(readFile, [String(pid), 'stat'], args),
    readProcessStatus: (pid, ...args) => invoke(readFile, [String(pid), 'status'], args),
    listProcessThreads: (pid, ...args) => invoke(readdir, [String(pid), 'task'], args),
    readThreadStatus: (pid, thread, ...args) => invoke(readFile, [String(pid), 'task', String(thread), 'status'], args),
    readEnvironment: (pid, ...args) => invoke(readFile, [String(pid), 'environ'], args),
    readWorkingDirectory: (pid, ...args) => invoke(readlink, [String(pid), 'cwd'], args),
    statWorkingDirectory: (pid, ...args) => invoke(stat, [String(pid), 'cwd'], args),
    readRootDirectory: (pid, ...args) => invoke(readlink, [String(pid), 'root'], args),
    statRootDirectory: (pid, ...args) => invoke(stat, [String(pid), 'root'], args),
    readExecutable: (pid, ...args) => invoke(readlink, [String(pid), 'exe'], args),
    statExecutable: (pid, ...args) => invoke(stat, [String(pid), 'exe'], args),
    readMaps: (pid, ...args) => invoke(readFile, [String(pid), 'maps'], args),
    readMountInfo: (...args) => invoke(readFile, ['self', 'mountinfo'], args),
    readPidNamespace: (pid = 'self', ...args) => invoke(readlink, [String(pid), 'ns', 'pid'], args),
    readSelfLink: (...args) => invoke(readlink, ['self'], args),
    resolveWorkingDirectory: (pid, ...args) => invoke(realpath, [String(pid), 'cwd'], args),
    listDescriptors: (pid, ...args) => invoke(readdir, [String(pid), 'fd'], args),
    readDescriptorTarget: (pid, fd, ...args) => invoke(readlink, [String(pid), 'fd', String(fd)], args),
    statDescriptor: (pid, fd, ...args) => invoke(stat, [String(pid), 'fd', String(fd)], args),
    readDescriptorInfo: (pid, fd, ...args) => invoke(readFile, [String(pid), 'fdinfo', String(fd)], args),
    readUptime: (...args) => invoke(readFile, ['uptime'], args),
    readLoadAverage: (...args) => invoke(readFile, ['loadavg'], args),
  })
}

export function procfsProcessPresence(pid, options = {}) {
  const procfs = createProcfs(options)
  if (!procfs.available) return { status: 'unavailable' }
  try {
    procfs.processDirectoryStat(pid)
    return { status: 'present' }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ESRCH'].includes(error?.code)) return { status: 'absent' }
    return { status: 'unknown', code: error?.code ?? 'read-failed' }
  }
}

// Nullable boolean for identity classifiers: unreadable is not authority to call a pid gone.
export function procfsProcessExists(pid, options = {}) {
  const { status } = procfsProcessPresence(pid, options)
  if (status === 'present') return true
  if (status === 'absent') return false
  return null
}

export function readProcfsProcessTable(options = {}) {
  const procfs = createProcfs(options)
  return { entries: procfs.listProcesses(), readCommandLine: procfs.readCommandLine }
}

export const hostProcfs = createProcfs()
