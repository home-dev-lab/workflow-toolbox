// Host models for production modules run in process: the runner's own host, or Node on Windows modelled on any runner.
// A fake `process` that claims a platform must agree with the file system the module sees. Claiming Linux over a real
// Windows file system puts production on its POSIX ownership and mode checks, which Windows stats can never pass.
import * as fs from 'node:fs'

// https://nodejs.org/api/fs.html#fs-constants: "On Windows, only O_APPEND, O_CREAT, O_EXCL, O_RDONLY, O_RDWR,
// O_TRUNC, O_WRONLY, UV_FS_O_FILEMAP, ... are available." The UV_ flags are not O_ names, so they pass the filter.
const WINDOWS_OPEN_FLAGS = new Set(['O_APPEND', 'O_CREAT', 'O_EXCL', 'O_RDONLY', 'O_RDWR', 'O_TRUNC', 'O_WRONLY'])

/** The host the tests run on: its platform, its file system and, where Node has one, its getuid. */
export function runnerHost() {
  const getuid = typeof process.getuid === 'function' ? process.getuid.bind(process) : undefined
  return { platform: process.platform, fs, getuid }
}

// libuv reports Windows stats with uid and gid 0, and permissions 0o666 (0o444 when the file is read-only).
// A `{ bigint: true }` call gets BigIntStats, so the identities keep the number type of the stats they replace.
function windowsStats(stats) {
  if (!stats) return stats
  const number = typeof stats.mode === 'bigint' ? BigInt : Number
  const mode = Number(stats.mode)
  const permissions = (mode & 0o200) !== 0 ? 0o666 : 0o444
  const identity = { uid: number(0), gid: number(0), mode: number((mode & fs.constants.S_IFMT) | permissions) }
  return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, identity)
}

/**
 * Node on Windows, over the runner's real files: platform win32, no getuid ("Not available on Windows",
 * https://nodejs.org/api/process.html#processgetuid), Windows stat identities and the Windows open flags.
 * Path syntax stays the runner's: this models what Node reports on Windows, not drive letters.
 */
export function windowsHost(base = fs) {
  const constants = Object.fromEntries(Object.entries(base.constants)
    .filter(([name]) => !name.startsWith('O_') || WINDOWS_OPEN_FLAGS.has(name)))
  const modelled = { ...base, constants,
    statSync: (...args) => windowsStats(base.statSync(...args)),
    lstatSync: (...args) => windowsStats(base.lstatSync(...args)),
    fstatSync: (...args) => windowsStats(base.fstatSync(...args)) }
  return { platform: 'win32', fs: modelled, getuid: undefined }
}

/** The fake process fields a host decides: its platform and, only where the host has one, getuid. */
export function hostProcessFields(host, uid = host.getuid) {
  return host.getuid ? { platform: host.platform, getuid: uid } : { platform: host.platform }
}
