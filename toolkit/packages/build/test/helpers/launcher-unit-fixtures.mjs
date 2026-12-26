import { assert } from './unit-host.mjs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { unitHost } from './unit-host.mjs'
import * as realFs from 'node:fs'
import { tmpdir } from 'node:os'
import { after } from 'node:test'
export { assert } from './unit-host.mjs'

export const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
export const moduleUrl = (file) => pathToFileURL(path.join(repo, 'plugin/bin', file)).href
let active
export const fs = new Proxy({}, { get: (_target, key) => active.fs[key] })
export const process = new Proxy({}, { get: (_target, key) => (active?.process ?? { platform: 'linux', pid: 4242 })[key] })
const moduleProxy = (file) => new Proxy({}, { get: (_target, key) => active.load(moduleUrl(file))[key] })
export const events = moduleProxy('lib/host/launcher-events.mjs')
export const routing = moduleProxy('lib/launcher-routing.mjs')
export const notices = moduleProxy('lib/lane-exit-notices.mjs')
export const journalModule = moduleProxy('lib/host/launcher-journal.mjs')

function launcherHost(options) {
  const host = unitHost(options)
  const hostAdapter = { platform: 'linux', readProcessIdentity: () => ({ status: 'known', startIdentity: 'linux:11111111-2222-3333-4444-555555555555:100' }),
    readProcessExecutionState: () => ({ status: 'alive' }), readProcessLiveness: () => ({ status: 'alive' }) }
  host.cache.set(fileURLToPath(moduleUrl('lib/host/adapter.mjs')), { exports: { hostAdapter } })
  host.cache.set(fileURLToPath(moduleUrl('lib/lane-supervisor-core.mjs')), {
    exports: { classifyLane: () => { throw new Error('unexpected classification') }, writeJsonAtomic: () => { throw new Error('unexpected archive write') } },
  })
  return host
}

// The case filesystem is the host's own, so the sandbox reports the host's own platform: a POSIX
// platform over Windows stats (no owner uid, mode 0o666) refuses every launcher directory as not private.
export function nativeHost(platform = globalThis.process.platform, files = realFs) {
  return { platform, files }
}

// Stats as Node reports them on Windows, over any real filesystem: uid and gid 0, permission bits 0o666.
export function windowsShapedFiles(files = realFs) {
  const shaped = (info) => info && Object.assign(Object.create(Object.getPrototypeOf(info)), info,
    { uid: 0, gid: 0, mode: (info.mode & ~0o777) | 0o666 })
  return { ...files, statSync: (...args) => shaped(files.statSync(...args)),
    lstatSync: (...args) => shaped(files.lstatSync(...args)), fstatSync: (...args) => shaped(files.fstatSync(...args)) }
}

const readOnlyOpen = (flags = 'r') => typeof flags === 'number'
  ? (flags & 3) === realFs.constants.O_RDONLY : !/[wa+]/.test(flags)

// Flushes as Windows refuses them: FlushFileBuffers needs a handle with write access, so fsync of a
// descriptor opened read-only (a directory included) fails with EPERM there, while POSIX accepts it.
export function windowsFlushFiles(files = realFs) {
  const readOnly = new Set()
  return { ...files,
    openSync: (file, flags, ...rest) => {
      const fd = files.openSync(file, flags, ...rest)
      if (readOnlyOpen(flags)) readOnly.add(fd)
      return fd
    },
    closeSync: (fd) => { readOnly.delete(fd); return files.closeSync(fd) },
    fsyncSync: (fd) => {
      if (readOnly.has(fd)) throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM', syscall: 'fsync' })
      return files.fsyncSync(fd)
    } }
}

function nativeProcess(target, native, root) {
  target.platform = native.platform
  target.getuid = native.platform === 'win32' ? undefined : () => native.files.statSync(root).uid
}

export function fixture(t, startMs, native = nativeHost()) {
  const root = realFs.mkdtempSync(path.join(tmpdir(), 'launcher-event-'))
  const cleanup = () => realFs.rmSync(root, { recursive: true, force: true })
  if (t) t.after(cleanup)
  else after(cleanup)
  active = launcherHost({ nativeFs: native.files, ...(startMs === undefined ? {} : { clock: { value: startMs } }) })
  nativeProcess(active.process, native, root)
  active.path = path
  const stateRoot = path.join(root, 'host'), livenessDir = path.join(root, 'live')
  fs.mkdirSync(stateRoot); fs.mkdirSync(livenessDir)
  const options = { stateRoot, livenessDir, now: active.clock.value }
  options.monotonicClock = () => options.now
  const record = { owner: 'session', ownerSessionId: 'session', launcherAgentId: 'delegate',
    runId: '10-20', worktree: root, state: 'exited', exitedAt: new Date(options.now).toISOString(), exit: 0 }
  return { root, options, record, host: active, box: path.join(root, 'wt-launcher-events', 'delegate') }
}

export function live(f, complete = false) {
  fs.writeFileSync(path.join(f.options.livenessDir, 'delegate.json'), JSON.stringify({ agentId: 'delegate', complete }))
}

export function scanner(f, extra = {}) {
  const lines = [], errors = []
  const store = { load: () => ({ entries: new Map(), through: f.through ?? null, baseline: false }),
    records: () => [{ record: f.record, modifiedAt: f.options.now }], resolveLaneReport: () => ({ status: 'none', searched: [], older: null }) }
  const sweep = notices.createLaneExitNotices({ ...f.options, sessionId: 'session', clock: () => f.options.now,
    store, stdout: (line) => { lines.push(line) }, stderr: (line) => { errors.push(line) }, write: () => {}, ...extra })
  return { sweep, lines, errors }
}

export function fresh(f, body, expected = 0) {
  const host = launcherHost({ nativeFs: f.host.fs, clock: f.host.clock })
  host.process.platform = f.host.process.platform
  host.process.getuid = f.host.process.getuid
  host.path = path
  host.run(body.replaceAll('await import(', 'load('), { fs: host.fs, assert, load: host.load,
    syncBuiltinESMExports: () => {}, options: f.options, record: f.record,
    eventUrl: moduleUrl('lib/host/launcher-events.mjs'), routingUrl: moduleUrl('lib/launcher-routing.mjs') })
  host.run('')
  for (const callback of host.callbacks) callback()
  assert.equal(host.process.exitCode, expected, `caller exit must remain ${expected}: ${host.stderr.join('')}`)
  return { status: host.process.exitCode, stdout: Buffer.concat(host.stdout.map((value) => Buffer.from(value))).toString(), stderr: host.stderr.join('') }
}

export function gateFixture(t) {
  const f = fixture(t)
  f.stateRoot = f.options.stateRoot
  f.id = 'synthetic'
  f.env = { WT_LAUNCHER_AGENT: f.id, CLAUDE_CODE_SESSION_ID: 'fake_session' }
  return f
}

export const pendingEvents = (f) => fs.readdirSync(path.join(f.root, 'wt-launcher-events', f.id, 'pending'))
  .map((name) => JSON.parse(fs.readFileSync(path.join(f.root, 'wt-launcher-events', f.id, 'pending', name), 'utf8')))
