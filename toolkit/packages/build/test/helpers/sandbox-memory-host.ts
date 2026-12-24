import * as crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolve, posix } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { lotMemoryFiles } from './lot-memory-files.js'
import { constants as nativeConstants } from 'node:fs'

export function sandboxMemoryHost() {
  const memory = lotMemoryFiles(), fs = memory.fs
  fs.mkdirSync('/fixture/tmp', { recursive: true })
  const process = Object.assign(new EventEmitter(), { platform: 'linux', pid: 42, ppid: 1,
    env: {} as Record<string, string>, execPath: '/usr/bin/node', getuid: () => 1000, cwd: () => '/fixture',
    kill() {}, stderr: { on() {}, write: () => true } })
  let instant = 1_800_000_000_000, serial = 0
  class Date extends globalThis.Date {
    constructor(value: string | number = instant) { super(value) }
    static override now() { return instant += 100 }
  }
  const files = { ...fs, constants: nativeConstants,
    accessSync(file: string, mode = 0) {
      const info = fs.statSync(file)
      if (mode && !(info.mode & 0o111)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    },
    readFileSync(file: string | number, encoding?: unknown) {
      if (file === '/proc/self/uid_map') return '         0          0 4294967295\n'
      return fs.readFileSync(file, encoding)
    },
    writeSync: (fd: number, text: string) => { fs.appendFileSync(fd as unknown as string, text); return text.length },
  }
  const childProcess = { spawnSync: () => ({ status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    spawn: () => { throw new Error('unit process forbidden') } }
  const os = { uptime: () => 1000, tmpdir: () => '/fixture/tmp', userInfo: () => ({ uid: 1000, gid: 1000, username: 'lane-account', homedir: '/home/lane-account', shell: '/bin/sh' }), homedir: () => '/home/lane-account', platform: () => 'linux' }
  const randomBytes = (size: number) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++serial, size - 4); return bytes }
  // The host is a Linux one on every runner: its modules resolve paths as Linux does, like its files and accounts.
  const sandbox = moduleSandbox({ 'node:path': posix, 'node:fs': files, 'node:os': os, 'node:child_process': childProcess, '../artifact-server.mjs': { pidAlive: () => true }, './artifact-server.mjs': { pidAlive: () => true },
    'node:crypto': { ...crypto, randomBytes, randomUUID: () => `fixture-${++serial}` } },
  { process, Date, String, Array, console, performance: { now: Date.now }, Atomics: { wait() {} }, SharedArrayBuffer, Int32Array, setTimeout: () => ({ unref() {} }), clearTimeout() {}, AbortController })
  return { fs: files, childProcess, os, process, Date, randomBytes, tmpdir: os.tmpdir, userInfo: os.userInfo,
    load: <T>(file: string) => sandbox.load(resolve(import.meta.dirname, '../../../../../plugin/bin/lib', file)) as T,
    posix }
}
