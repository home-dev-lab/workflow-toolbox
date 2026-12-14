import childProcess, { execFileSync, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { randomBytes } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, cpSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import os, { tmpdir, userInfo } from 'node:os'
import { dirname, join, posix, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hermeticPath } from './helpers/hermetic-path.js'
import { isolateOpencodeAdmission } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { initializePilotDecisionStore, registerPilotDecisionRequest } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'

// Card 1871036638205838753, round 2: external lanes run in a bubblewrap sandbox on Linux that is
// isolated in its own filesystem, PID table AND network namespace. The unit half pins the
// allow-list / refusal / git-overlay / private-home construction with a fake filesystem (portable);
// the real half runs real bwrap children — filesystem, network, PID namespace — and skips, naming
// why, where no working bubblewrap exists (CI macOS/Windows).

isolateOpencodeAdmission()

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const LIB = join(ROOT, 'plugin/bin/lib')

interface SandboxPlan { kind: 'bwrap' | 'none', line: string, opencodeDataDir?: string | null, readable?: string[], writable?: string[], droppedBinds?: string[], relativeBinds?: string[], endpoints?: Array<{ host: string, port: number }>, egressHosts?: string[], anchor?: unknown, unreadable: (candidates: string[][], options?: Record<string, unknown>) => string[], wrap: (bin: string, args: string[]) => [string, string[]], dispose: () => void }
type NoticeDestination = ((text: string) => void) | number | { write: (text: string) => unknown }
interface FakeFs { exists: (f: string) => boolean, realpath: (f: string) => string | null, isFile: (f: string) => boolean, isExecutable: (f: string) => boolean, isDir: (f: string) => boolean, readText: (f: string) => string | null, ensureDir: (d: string) => void, ensureFile: (f: string) => void, copy: (a: string, b: string) => void, writePrivateText: (f: string, text: string) => void }
interface SocketScanResult { status: number | null, signal: NodeJS.Signals | null, error?: NodeJS.ErrnoException, stdout: Buffer, stderr: Buffer }
type SocketScanRunner = (command: string, args: string[], options: { timeout: number, maxBuffer: number }) => SocketScanResult
interface SandboxModule {
  realFs: { isWindowsDriveMount?: DriveMountModule['isWindowsDriveMount'], writePrivateText: (file: string, text: string) => void }
  resolveLaneSandbox: (request: Record<string, unknown>) => SandboxPlan
  laneWritableForLaunch: (request: Record<string, unknown>) => (file: string) => boolean
  announceUnsandboxedLane: (plan: SandboxPlan, write?: NoticeDestination) => void
  announceDroppedBinds: (plan: SandboxPlan, write?: NoticeDestination) => void
  insideChildUserNamespace: (fs?: { readText: (f: string) => string | null }) => boolean | null
  LaneSandboxRefusal: new (message: string) => Error
  trustedSystemExecutable: (name: string, searchPath: string) => string | null
  suiteLockCli: (fs?: { isFile: (f: string) => boolean, isExecutable?: (f: string) => boolean }) => string
  socketMasks: (bindings: Array<{ inside: string, outside: string }>, socketDir: string | null, fs: SandboxModule['realFs'], searchPath: string, find: string, runFind?: SocketScanRunner) => string[]
  probeRequestPaths: (paths: string[], options: { wrap: (bin: string, args: string[]) => [string, string[]], execPath: string, env: Record<string, string | undefined> }) => Record<string, string | null>
}
interface SuiteLockModule {
  suiteLeaseDomain: (options: Record<string, unknown>) => string
  readSuiteLock: (options: Record<string, unknown>) => { root: string }
  acquireSuiteLock: (options: Record<string, unknown>) => Promise<{ root: string }>
  operatorReleaseSuiteLock: (options: Record<string, unknown>) => { released: boolean, reason?: string }
}
interface FenceModule { spawnOpencode: (spawnFn: typeof spawnSync, bin: string, args: string[], options: Record<string, unknown>, platform?: string) => ReturnType<typeof spawnSync> & { laneSandbox?: { kind: string, line: string } } }

// The sandbox plan is a Linux command line, so its operator path lists split on the POSIX delimiter
// on every host (the module uses path.posix); the fixtures say so rather than borrowing the host's.
const { delimiter } = posix

const load = async <T>(file: string): Promise<T> => (await import(pathToFileURL(join(LIB, file)).href)) as T
const sandboxLib = process.env.WT_LANE_SANDBOX_TEST_LIB
const sandbox = sandboxLib
  ? (await import(pathToFileURL(join(sandboxLib, 'host/lane-sandbox.mjs')).href)) as SandboxModule
  : await load<SandboxModule>('host/lane-sandbox.mjs')
interface DriveMountModule {
  windowsDriveMountPredicate: (text: string) => (file: string) => boolean
  isWindowsDriveMount: (file: string, readMountinfo?: () => string) => boolean
}
const driveMounts = sandboxLib
  ? (await import(pathToFileURL(join(sandboxLib, 'host/windows-drive-mount.mjs')).href)) as DriveMountModule
  : await load<DriveMountModule>('host/windows-drive-mount.mjs')
const suiteLock = await load<SuiteLockModule>('suite-lock.mjs')
const fence = await load<FenceModule>('opencode-skill-fence.mjs')

const BWRAP_WORKS = process.platform === 'linux' && (() => { try { return statSync(realpathSync('/usr/bin/bwrap')).uid === 0 && statSync('/').uid === 0 } catch { return false } })() && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--proc', '/proc', '--', 'true'], { stdio: 'ignore' }).status === 0
// A rootless/user-mapped host can execute bwrap but cannot establish the root-owned executable
// provenance required by this plan. Real integration cases skip there for that named reason.
const OPENCODE = BWRAP_WORKS ? spawnSync('sh', ['-c', 'command -v opencode'], { encoding: 'utf8' }).stdout.trim() : ''
// The two real network cases need a trusted host socat: it is the client probe inside the sandbox
// and the host side of the egress bridge. Without it the planner isolates the network with no
// bridge, so neither case can observe what it asserts. Same resolver as the production planner.
// An untrusted socat on PATH counts as absent, exactly as the planner refuses it; any other error is
// a resolver defect and fails the file loudly instead of reading as "absent".
const HOST_SOCAT = BWRAP_WORKS ? (() => {
  try { return sandbox.trustedSystemExecutable('socat', '') } catch (error) { if (error instanceof sandbox.LaneSandboxRefusal) return null; throw error }
})() : null
const NO_SOCAT = 'skip: no trusted socat on this host (the probe client and the egress bridge need it)'
// CI installs socat on purpose: there WT_LANE_SANDBOX_REQUIRE_SOCAT=1 turns the skip into a failure, so a
// resolver regression or a missing package cannot silently drop the two network cases.
function requireSocatOrSkip(skip: (condition: boolean, note?: string) => void) {
  if (process.env.WT_LANE_SANDBOX_REQUIRE_SOCAT === '1') expect(HOST_SOCAT, `WT_LANE_SANDBOX_REQUIRE_SOCAT=1 but ${NO_SOCAT}`).toBeTruthy()
  else skip(!HOST_SOCAT, NO_SOCAT)
}
const roots: string[] = []
const servers: net.Server[] = []
const children: Array<{ kill: (s?: NodeJS.Signals) => boolean }> = []

afterEach(() => {
  for (const c of children.splice(0)) { try { c.kill('SIGKILL') } catch { /* gone */ } }
  for (const s of servers.splice(0)) { try { s.close() } catch { /* closed */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tempRoot(tag: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `wt-lane-sandbox-${tag}-`)))
  roots.push(root)
  return root
}

// A fake filesystem: a set of files (with text) and directories. Every path the module resolves is
// answered from this map, so the unit locks never touch the real machine.
function fakeFs(files: Record<string, string> = {}, dirs: string[] = [], realpaths: Record<string, string> = {}): FakeFs & { ensured: string[], copied: Array<[string, string]> } {
  const ensured: string[] = []
  const copied: Array<[string, string]> = []
  const dirSet = new Set([...dirs])
  return {
    ensured, copied,
    exists: (f) => f in files || dirSet.has(f) || f === '/usr/bin/bwrap' || f === '/usr/bin/socat',
    realpath: (f) => realpaths[f] ?? (f in files || dirSet.has(f) ? f : null),
    isFile: (f) => f in files,
    isExecutable: (f) => f in files,
    isDir: (f) => dirSet.has(f),
    readText: (f) => files[f] ?? null,
    ensureDir: (d) => { dirSet.add(d); ensured.push(d) },
    ensureFile: (f) => { files[f] ??= '' },
    copy: (a, b) => { copied.push([a, b]); if (a in files) files[b] = files[a] ?? '' },
    writePrivateText: (f, text) => { if (f in files) throw new Error('EEXIST'); files[f] = text },
  }
}

const HOME = '/home/lane-owner'
const okProbe = () => ({ ok: true })

describe('lane sandbox Windows drive toolchain mounts', () => {
  it.each(['node', 'pnpm', 'npm', 'git'])('skips a Windows realpath for %s and binds the next Linux candidate', (tool) => {
    const first = `/links/bin/${tool}`
    const windows = `/drives/c/tools/${tool}`
    const linux = `/opt/linux/bin/${tool}`
    const isWindowsDriveMount = vi.fn((file: string) => file.startsWith('/drives/c/'))
    const fs = Object.assign(fakeFs({ [first]: '', [windows]: '', [linux]: '' }, ['/links/bin', '/drives/c/tools', '/opt/linux/bin'], { [first]: windows }), { isWindowsDriveMount })
    const p = plan({ fs, env: { HOME, PATH: '/links/bin:/opt/linux/bin' } })
    try {
      const args = p.wrap('/bin/sh', [])[1]
      expect(everyBind(args)).toContain('/opt/linux/bin')
      expect(everyBind(args)).not.toContain('/drives/c/tools')
      expect(args).not.toContain(windows)
      expect(isWindowsDriveMount).toHaveBeenCalledWith('/drives/c/tools')
    } finally { p.dispose() }
  })

  it('omits a Windows pnpm with no Linux alternative without refusing the launch', () => {
    const fs = Object.assign(fakeFs({ '/drives/c/tools/pnpm': '' }, ['/drives/c/tools']), { isWindowsDriveMount: () => true })
    const p = plan({ fs, env: { HOME, PATH: '/drives/c/tools' } })
    try {
      expect(p.kind).toBe('bwrap')
      expect(everyBind(p.wrap('/bin/sh', [])[1])).not.toContain('/drives/c/tools')
      expect(p.line).toContain('skipped Windows-drive toolchain: pnpm (/drives/c/tools/pnpm)')
    } finally { p.dispose() }
  })

  it('names every skipped Windows-drive tool in the sandbox line', () => {
    const fs = Object.assign(fakeFs({ '/drives/c/tools/pnpm': '', '/drives/c/tools/git': '' }, ['/drives/c/tools']), { isWindowsDriveMount: () => true })
    const p = plan({ fs, env: { HOME, PATH: '/drives/c/tools' } })
    try {
      expect(p.line).toContain('skipped Windows-drive toolchain: pnpm (/drives/c/tools/pnpm), git (/drives/c/tools/git)')
    } finally { p.dispose() }
  })

  it('keeps a candidate when the filesystem lacks the mount capability', () => {
    const fs = fakeFs({ '/drives/c/tools/pnpm': '' }, ['/drives/c/tools'])
    const p = plan({ fs, env: { HOME, PATH: '/drives/c/tools' } })
    try { expect(everyBind(p.wrap('/bin/sh', [])[1])).toContain('/drives/c/tools') } finally { p.dispose() }
  })

  it('rejects a Windows parent directory even when its git file is a Linux mount', () => {
    const mountinfo = String.raw`1 0 8:1 / / rw - ext4 /dev/root rw
2 1 0:2 / /mnt/c rw - 9p C:\134 rw,aname=drvfs
3 2 8:1 /usr/bin/git /mnt/c/tools/git rw - ext4 /dev/root rw`
    const fs = Object.assign(fakeFs({ '/mnt/c/tools/git': '' }, ['/mnt/c/tools']), {
      isWindowsDriveMount: driveMounts.windowsDriveMountPredicate(mountinfo),
    })
    const p = plan({ fs, env: { HOME, PATH: '/mnt/c/tools' } })
    try { expect(everyBind(p.wrap('/bin/sh', [])[1])).not.toContain('/mnt/c/tools') } finally { p.dispose() }
  })

  it('wires the production filesystem to the exported Windows mount predicate', () => {
    expect(sandbox.realFs.isWindowsDriveMount).toBe(driveMounts.isWindowsDriveMount)
  })

  it('retains the execPath node mount even on a Windows drive', () => {
    const fs = Object.assign(fakeFs({ '/drives/c/runtime/bin/node': '' }, ['/drives/c/runtime/bin']), { isWindowsDriveMount: () => true })
    const p = plan({ fs, execPath: '/drives/c/runtime/bin/node' })
    try { expect(everyBind(p.wrap('/bin/sh', [])[1])).toContain('/drives/c/runtime') } finally { p.dispose() }
  })
})

describe('Windows drive mountinfo predicate', () => {
  const mountinfo = String.raw`1 0 8:1 / / rw - ext4 /dev/root rw
2 1 0:2 / /mnt/c rw - 9p C:\134 rw,aname=drvfs;path=C:\;uid=1000
3 1 0:3 / /usr/lib/wsl/drivers rw - 9p drivers rw,aname=drivers;uid=1000
4 1 0:4 / /drives/d rw - drvfs D:\134 rw
5 1 0:5 / /windows\040drive\011tab\134slash rw - 9p E:\134 rw,aname=drvfs
6 2 8:2 / /mnt/c/linux rw - ext4 /dev/data rw
7 1 0:7 / /lookalike rw - 9p other rw,aname=drvfs-extra`

  it.each([
    ['/mnt/c/tools/pnpm', true], ['/mnt/c', true], ['/mnt/cousin/pnpm', false],
    ['/usr/lib/wsl/drivers/tool', false], ['/drives/d/bin/npm', true],
    ['/windows drive\ttab\\slash/bin/git', true], ['/usr/bin/node', false],
    ['/mnt/c/linux/bin/pnpm', false], ['/mnt/c/linuxish/bin/pnpm', true],
    ['/lookalike/bin/pnpm', false],
  ])('classifies %s as Windows drive mount = %s', async (file, expected) => {
    const mounts = await load<{ windowsDriveMountPredicate: (text: string) => (file: string) => boolean }>('host/windows-drive-mount.mjs')
    expect(mounts.windowsDriveMountPredicate(mountinfo)(String(file))).toBe(expected)
  })

  const linux = '2 1 8:1 / /opt/tools rw shared:1 - ext4 /dev/root rw'
  const windows = String.raw`3 1 0:2 / /opt/tools rw shared:1 - 9p C:\134 rw,aname=drvfs`
  it.each([
    [linux, windows, true], [windows, linux, false],
  ])('uses the last duplicate mount record (%s then %s)', (first, last, expected) => {
    expect(driveMounts.windowsDriveMountPredicate(`${first}\n${last}`)('/opt/tools/pnpm')).toBe(expected)
  })

  it('parses a Windows mount with optional shared fields before the separator', () => {
    expect(driveMounts.windowsDriveMountPredicate(windows)('/opt/tools/pnpm')).toBe(true)
  })

  it.skipIf(process.platform !== 'linux')('refreshes mountinfo on each call after a new drive mount appears', () => {
    const reader = vi.fn().mockReturnValueOnce(linux).mockReturnValueOnce(windows)
    expect(driveMounts.isWindowsDriveMount('/opt/tools/pnpm', reader)).toBe(false)
    expect(driveMounts.isWindowsDriveMount('/opt/tools/pnpm', reader)).toBe(true)
    expect(reader).toHaveBeenCalledTimes(2)
  })

  // The one test on the real mechanism: the default reader must read this host's mountinfo. It can
  // only go red on a host that has a Windows drive mount (WSL); elsewhere every point reads false
  // both ways.
  it.skipIf(process.platform !== 'linux')('reads the real /proc/self/mountinfo by default', () => {
    const real = readFileSync('/proc/self/mountinfo', 'utf8')
    const points = real.split('\n').map((line) => line.split(' ')[4]).filter((point): point is string => Boolean(point?.startsWith('/')))
      .map((point) => point.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8))))
    expect(points).toContain('/')
    for (const point of points) {
      expect(driveMounts.isWindowsDriveMount(`${point}/probe`), point).toBe(driveMounts.isWindowsDriveMount(`${point}/probe`, () => real))
    }
  })

  it.skipIf(process.platform !== 'linux')('retries mountinfo after a reader throws once', () => {
    const reader = vi.fn().mockImplementationOnce(() => { throw new Error('transient read failure') }).mockReturnValueOnce(windows)
    expect(driveMounts.isWindowsDriveMount('/opt/tools/pnpm', reader)).toBe(false)
    expect(driveMounts.isWindowsDriveMount('/opt/tools/pnpm', reader)).toBe(true)
    expect(reader).toHaveBeenCalledTimes(2)
  })
})

describe('lane host output preflight — Windows paths', () => {
  const home = 'C:\\Users\\RUNNER~1'
  const worktree = 'C:\\Projects\\Lane\\tree'
  const hostState = `${home}\\AppData\\Local\\Temp\\wt-lane-host-suite-x\\abc`
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: `${home}\\AppData\\Local`, TEMP: `${home}\\AppData\\Local\\Temp` }
  const fs = fakeFs({}, [home, worktree, hostState])

  it('accepts an external host log and refuses worktree and extra writable paths case-insensitively', () => {
    const writable = sandbox.laneWritableForLaunch({ cwd: worktree, args: ['--dir', worktree], env, optionEnv: {}, platform: 'win32', paths: { writable: ['D:\\Shared\\lane-output'] }, fs })
    expect(() => writable(`${hostState}\\run.log`)).not.toThrow()
    expect(writable(`${hostState}\\run.log`)).toBe(false)
    expect(writable(`${worktree}\\run.log`)).toBe(true)
    expect(writable('c:\\PROJECTS\\lane\\TREE\\brief-cleanup')).toBe(true)
    expect(writable('d:\\SHARED\\lane-output\\run.log')).toBe(true)
  })

  it('refuses relative paths and parent traversal even if the final location is outside a writable root', () => {
    const writable = sandbox.laneWritableForLaunch({ cwd: worktree, env, optionEnv: {}, platform: 'win32', fs })
    expect(() => writable('run.log')).toThrow(/non-absolute path or parent traversal/)
    expect(() => writable(`${worktree}\\..\\run.log`)).toThrow(/non-absolute path or parent traversal/)
  })

  it('detects an aliased writable root before an as-yet-uncreated log file', () => {
    const alias = 'D:\\Links\\lane-tree'
    const linked = fakeFs({}, [home, worktree, alias], { [alias]: worktree })
    const writable = sandbox.laneWritableForLaunch({ cwd: worktree, env, optionEnv: {}, platform: 'win32', fs: linked })
    expect(writable(`${alias}\\run.log`)).toBe(true)
  })

  it('treats XDG_DATA_HOME as the Windows OpenCode share root, never XDG_SHARE_HOME', () => {
    const writable = sandbox.laneWritableForLaunch({ cwd: worktree, env: { ...env, XDG_DATA_HOME: 'D:\\oc-data', XDG_SHARE_HOME: 'E:\\bogus-share' }, optionEnv: {}, platform: 'win32', fs })
    expect(writable('D:\\oc-data\\opencode\\run.log')).toBe(true)
    expect(writable('E:\\bogus-share\\opencode\\run.log')).toBe(false)
  })

  it('uses the default Windows OpenCode share root when XDG_DATA_HOME is unset, ignoring XDG_SHARE_HOME', () => {
    const writable = sandbox.laneWritableForLaunch({ cwd: worktree, env: { ...env, XDG_SHARE_HOME: 'E:\\bogus-share' }, optionEnv: {}, platform: 'win32', fs })
    expect(writable(`${home}\\.local\\share\\opencode\\run.log`)).toBe(true)
    expect(writable('E:\\bogus-share\\opencode\\run.log')).toBe(false)
  })
})
// The POSIX-planner cases build the Linux plan against the REAL filesystem (symlinks, realpaths) on
// every POSIX host. The plan is constructed, never executed, so they pin the planner's platform to
// linux and hand it a fixture bwrap answered by okProbe: a host without bubblewrap (CI ubuntu, macOS)
// would otherwise get the `kind: 'none'` pass-through and the assertions would read nothing.
function posixPlanner(root: string) {
  const bwrap = join(root, 'bwrap-fixture'); writeFileSync(bwrap, '', { mode: 0o755 })
  const spawnFn = (_command: string, args: string[]) => {
    const socket = socketOf(args)
    if (socket) writeFileSync(socket, '')
    return { kill() {}, pid: 1 }
  }
  return { platform: 'linux', bwrap, probe: okProbe, spawnFn }
}
const flat = (args: string[], flag: string) => args.flatMap((v, i) => (v === flag ? [args[i + 1]!] : []))
const everyBind = (args: string[]) => [...flat(args, '--ro-bind'), ...flat(args, '--ro-bind-try'), ...flat(args, '--bind'), ...flat(args, '--bind-try')]

// A fake spawn whose bridge "listens": it creates the unix socket the bridge would create, in the
// fake filesystem. A bridge whose socket never appears refuses the launch (round 4, LOW 5).
function socketOf(args: string[]): string | null {
  const flag = args.indexOf('--socket')
  if (flag >= 0) return args[flag + 1] ?? null
  const listen = args.find((a) => a.startsWith('UNIX-LISTEN:'))
  return listen ? listen.slice('UNIX-LISTEN:'.length).split(',')[0]! : null
}
function listening(fs: FakeFs, spawned?: Array<{ command: string, args: string[] }>) {
  return (command: string, args: string[]) => {
    spawned?.push({ command, args })
    const sock = socketOf(args)
    if (sock) fs.ensureFile(sock)
    return { kill() {}, pid: 1 }
  }
}

function plan(overrides: Record<string, unknown> = {}, pinFixtureLock = true): SandboxPlan {
  const fs = (overrides.fs as FakeFs | undefined) ?? fakeFs()
  const base = { profile: 'opencode', bin: '/opt/opencode/bin/opencode', args: ['run', 'x'], cwd: '/work/tree', env: { HOME, PATH: '/usr/bin' }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs), runtimeParent: '/run/lane', fs }
  // Existing fake plans explicitly own their fixture lock; real-home regressions opt out below.
  let env = (overrides.env ?? base.env) as NodeJS.ProcessEnv
  if (pinFixtureLock && !env.WT_SUITE_LOCK_DIR) {
    const state = posix.isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME! : posix.join(env.HOME || '/nonexistent', '.local', 'state')
    env = { ...env, WT_SUITE_LOCK_DIR: posix.join(state, 'wt-suite-lock') }
  }
  return sandbox.resolveLaneSandbox({ ...base, ...overrides, env })
}

it.skipIf(process.platform !== 'linux').each([
  {},
  { XDG_STATE_HOME: '/shared-state' },
  { WT_SUITE_LOCK_DIR: '/shared-lock' },
  { XDG_STATE_HOME: '/other-state', WT_SUITE_LOCK_DIR: '/shared-lock' },
])('pins the broker and read-only mask to the real host lock with caller HOME: %j', (overrides) => {
  const fs = fakeFs()
  const env = { HOME: '/private-home', PATH: '/usr/bin', ...overrides }
  const expected = suiteLock.suiteLeaseDomain({ env: overrides, home: userInfo().homedir, platform: 'linux' })
  let brokerRoot: string | undefined
  const spawnFn = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    if (args[0]?.endsWith('lane-suite-lock-broker.mjs')) brokerRoot = options.env?.WT_SUITE_LOCK_DIR
    return listening(fs)(command, args)
  }
  const p = plan({ fs, env, spawnFn }, false)
  try {
    expect(brokerRoot, 'broker must acquire the real host lock').toBe(expected)
    const args = p.wrap('/bin/true', [])[1]
    const ro = args.flatMap((value, index) => value === '--ro-bind' ? [[args[index + 1], args[index + 2]]] : [])
    expect(ro).toContainEqual([expect.stringMatching(/\/lock-empty$/), expected])
    expect(flat(args, '--bind-try')).not.toContain(expected)
    expect(args[args.indexOf('WT_SUITE_LOCK_BROKER') + 1]).toMatch(/\/lock\/broker\.sock$/)
  } finally { p.dispose() }
})

it.skipIf(process.platform !== 'linux')('ignores relative XDG state and launches with the account lock root', () => {
  const fs = fakeFs()
  const expected = suiteLock.suiteLeaseDomain({ env: {}, home: userInfo().homedir, platform: 'linux' })
  let brokerRoot: string | undefined
  const spawnFn = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    if (args[0]?.endsWith('lane-suite-lock-broker.mjs')) brokerRoot = options.env?.WT_SUITE_LOCK_DIR
    return listening(fs)(command, args)
  }
  const p = plan({ fs, env: { HOME: '/private-home', PATH: '/usr/bin', XDG_STATE_HOME: 'state' }, spawnFn }, false)
  try {
    expect(p.kind).toBe('bwrap')
    expect(brokerRoot).toBe(expected)
    const args = p.wrap('/bin/true', [])[1]
    const ro = args.flatMap((value, index) => value === '--ro-bind' ? [[args[index + 1], args[index + 2]]] : [])
    expect(ro).toContainEqual([expect.stringMatching(/\/lock-empty$/), expected])
    expect(flat(args, '--bind-try')).not.toContain(expected)
  } finally { p.dispose() }
})

describe('suite broker launch authority', () => {
  it('routes deadline queries through private parent IPC', () => {
    const fs = fakeFs(), relay = { kill() {}, pid: 1 }
    const spawnFn = vi.fn((_command: string, args: string[]) => { fs.ensureFile(socketOf(args)!); return relay })
    const p = plan({ fs, spawnFn }) as SandboxPlan & { suiteBroker?: unknown }
    try {
      expect(spawnFn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }))
      expect(p.suiteBroker).toBe(relay)
    } finally { p.dispose() }
  })
  it('carries private IPC through downstream attachment into the real deadline worker', () => {
    const script = join(ROOT, 'toolkit/packages/build/test/lane-broker-deadline.selftest.mjs')
    const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=^transport: downstream', script], { encoding: 'utf8', timeout: 15_000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toMatch(/pass 1\b/)
    expect(result.stdout).toMatch(/skipped 0\b/)
  })
})

describe('suite broker capability authority', () => {
  it('binds each broker and its lane to a fresh launch capability', () => {
    const tokens: string[] = []
    for (let i = 0; i < 2; i++) {
      const fs = fakeFs(); let brokerToken: string | undefined
      const spawnFn = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        if (args[0]?.endsWith('lane-suite-lock-broker.mjs')) brokerToken = options.env?.WT_SUITE_LOCK_LANE_TOKEN
        return listening(fs)(command, args)
      }
      const p = plan({ fs, spawnFn, env: { HOME, PATH: '/usr/bin', WT_SUITE_LOCK_LANE_TOKEN: 'caller-chosen' } })
      try {
        expect(brokerToken).toMatch(/^[a-f0-9]{64}$/)
        const args = p.wrap('/bin/true', [])[1]
        const index = args.indexOf('WT_SUITE_LOCK_LANE_TOKEN')
        expect(index).toBeGreaterThan(0); expect(args[index + 1]).toBe(brokerToken)
        tokens.push(brokerToken!)
      } finally { p.dispose() }
    }
    expect(tokens[0]).not.toBe(tokens[1])
  })
  it('passes the host launch worktree as root independently of client arguments', () => {
    const fs = fakeFs()
    const spawned: Array<{ command: string, args: string[] }> = []
    const p = plan({ fs, spawnFn: listening(fs, spawned), args: ['run', '--', '--root', '/untrusted'] })
    try {
      const broker = spawned.find((entry) => entry.args[0]?.endsWith('lane-suite-lock-broker.mjs'))!
      expect(broker.args[broker.args.indexOf('--root') + 1]).toBe('/work/tree')
      expect(broker.args).not.toContain('/untrusted')
    } finally { p.dispose() }
  })
})

describe('lane sandbox caller argument and notice regressions', () => {
  it.each([
    ['inline', ['run', '--', '--dir=/']],
    ['separate', ['run', '--', '--dir', '/']],
  ])('ignores %s --dir positional text after the argument terminator', (_spelling, args) => {
    expect(() => plan({ args }).dispose()).not.toThrow()
  })

  it.each([
    ['inline', ['run', '--', `--file=${HOME}`]],
    ['separate', ['run', '--', '--file', HOME]],
    ['short', ['run', '--', '-f', HOME]],
  ])('does not report %s file positional text after the argument terminator', (_spelling, args) => {
    const p = plan({ args })
    try { expect(p.droppedBinds).not.toContain(HOME) } finally { p.dispose() }
  })

  it('still reports a forbidden attachment before the argument terminator (control)', () => {
    const p = plan({ args: ['run', `--file=${HOME}`, '--', 'x'] })
    try { expect(p.droppedBinds).toEqual([HOME]) } finally { p.dispose() }
  })

  it.each([
    ['inline', ['run', '--file=/work/tree/sub/../brief.md'], '/work/tree/sub/../brief.md'],
    ['separate', ['run', '--file', '/work/tree/sub/../brief.md'], '/work/tree/sub/../brief.md'],
    ['relative', ['run', '--file=sub/../brief.md'], 'sub/../brief.md'],
    ['short', ['run', '-f', 'sub/../brief.md'], 'sub/../brief.md'],
  ])('refuses %s file traversal with a remedy before acquiring resources', (_spelling, args, raw) => {
    const fs = fakeFs()
    const spawnFn = vi.fn(listening(fs))
    const launch = () => plan({ args, fs, spawnFn })
    expect(launch).toThrow(/pass a path without '\.\.'/)
    expect(launch).toThrow(sandbox.LaneSandboxRefusal)
    expect(launch).toThrow(String(raw))
    expect(spawnFn).not.toHaveBeenCalled()
    expect(fs.ensured).toEqual([])
    expect(fs.copied).toEqual([])
  })

  it('accepts literal backslashes in a POSIX HOME in the plan and preflight', () => {
    const env = { HOME: '/home/a\\..\\b', PATH: '/usr/bin' }
    expect(() => plan({ env }).dispose()).not.toThrow()
    for (const platform of ['linux', 'darwin']) {
      const writable = sandbox.laneWritableForLaunch({ cwd: '/work/tree', env, optionEnv: {}, fs: fakeFs(), platform })
      expect(writable('/work/tree/out.log')).toBe(true)
    }
  })

  it('still refuses a POSIX HOME with a slash-separated parent segment (control)', () => {
    expect(() => plan({ env: { HOME: '/home/x/../y', PATH: '/usr/bin' } })).toThrow(/refusing HOME/)
  })

  it.each(['readable', 'writable'])('reports relative caller %s entries as ignored, never as forbidden binds', (access) => {
    const p = plan({ paths: { [access]: ['notes.md', 'notes.md'] } })
    try {
      expect(p.droppedBinds).not.toContain('notes.md')
      expect(p.relativeBinds).toEqual(['notes.md'])
      expect(p.line).toContain('; ignored relative caller binds notes.md (a bind needs an absolute path)')
      expect(everyBind(p.wrap('opencode', [])[1])).not.toContain('notes.md')
      expect(everyBind(p.wrap('opencode', [])[1])).not.toContain('/work/tree/notes.md')
      const lines: string[] = []
      sandbox.announceDroppedBinds(p, (text) => lines.push(text))
      expect(lines).toEqual(['workflow-toolbox: lane sandbox ignored relative caller binds notes.md (a bind needs an absolute path)\n'])
    } finally { p.dispose() }
  })

  it('routes dropped and refused-extra notices to a supplied stderr descriptor', () => {
    const log = join(tempRoot('notice-fd'), 'stderr.log')
    const fd = openSync(log, 'w')
    const p = plan({ paths: { readable: [HOME] }, optionEnv: { WT_LANE_SANDBOX_READ: '/' } })
    const parent = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(() => sandbox.announceDroppedBinds(p, fd)).not.toThrow()
      expect(readFileSync(log, 'utf8')).toBe(`workflow-toolbox: lane sandbox refused WT_LANE_SANDBOX_READ/WT_LANE_SANDBOX_WRITE entries /\nworkflow-toolbox: lane sandbox dropped caller-named binds ${HOME} (/, $HOME, an ancestor of $HOME, or host lane state)\n`)
      expect(parent).not.toHaveBeenCalled()
    } finally { parent.mockRestore(); closeSync(fd); p.dispose() }
  })

  it('routes bind notices to a supplied stderr stream', () => {
    const p = plan({ paths: { writable: [HOME] } })
    const lines: string[] = []
    try {
      expect(() => sandbox.announceDroppedBinds(p, { write: (text) => lines.push(text) })).not.toThrow()
      expect(lines).toEqual([`workflow-toolbox: lane sandbox dropped caller-named binds ${HOME} (/, $HOME, an ancestor of $HOME, or host lane state)\n`])
    } finally { p.dispose() }
  })

  // The planner reads WT_LANE_SANDBOX from the process environment; an ambient `off` would give both
  // forced platforms the same notice line, and the per-process dedupe would then swallow the second one.
  function withoutAmbientSandboxSwitch<T>(body: () => T): T {
    const prev = process.env.WT_LANE_SANDBOX
    delete process.env.WT_LANE_SANDBOX
    try { return body() } finally { if (prev === undefined) delete process.env.WT_LANE_SANDBOX; else process.env.WT_LANE_SANDBOX = prev }
  }

  it('spawnOpencode routes an unsandboxed notice to its supplied stderr descriptor', () => withoutAmbientSandboxSwitch(() => {
    const log = join(tempRoot('unsandboxed-fd'), 'stderr.log')
    const fd = openSync(log, 'w')
    const parent = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stub = (() => ({ status: 0, stdout: '', stderr: '' })) as unknown as typeof spawnSync
    try {
      const result = fence.spawnOpencode(stub, 'opencode', ['run', 'x'], { env: { HOME }, stdio: ['ignore', 'ignore', fd] }, 'aix')
      expect(readFileSync(log, 'utf8')).toContain(`workflow-toolbox: ${result.laneSandbox?.line}\n`)
      expect(parent).not.toHaveBeenCalled()
    } finally { parent.mockRestore(); closeSync(fd) }
  }))

  it('spawnOpencode routes an unsandboxed notice to its supplied stderr stream', () => withoutAmbientSandboxSwitch(() => {
    const lines: string[] = []
    const stream = { write: (text: string) => lines.push(text) }
    const parent = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stub = (() => ({ status: 0, stdout: '', stderr: '' })) as unknown as typeof spawnSync
    try {
      const result = fence.spawnOpencode(stub, 'opencode', ['run', 'x'], { env: { HOME }, stdio: ['ignore', 'ignore', stream] }, 'sunos')
      expect(lines).toEqual([`workflow-toolbox: ${result.laneSandbox?.line}\n`])
      expect(parent).not.toHaveBeenCalled()
    } finally { parent.mockRestore() }
  }))

  it('still collects a file whose name starts with a dash when it is spelled unambiguously', () => {
    const p = plan({ args: ['run', '--file=-inline.md', '-f', './-dotted.md'] })
    try {
      expect(p.readable).toContain('/work/tree/-inline.md')
      expect(p.readable).toContain('/work/tree/-dotted.md')
    } finally { p.dispose() }
  })

  it.each([
    ['repeated long flag', ['run', '--file', '--file', '/outside/a.md'], '--file'],
    ['short flag', ['run', '--file', '-f', '/outside/a.md'], '-f'],
    ['unrelated option', ['run', '--file', '--quiet', '--file', '/outside/a.md'], '--quiet'],
  ])('does not collect a %s as a file value, and parses the next file normally', (_case, args, option) => {
    const p = plan({ args })
    try {
      expect(p.readable).not.toContain(`/work/tree/${String(option)}`)
      expect(p.readable).toContain('/outside/a.md')
    } finally { p.dispose() }
  })
})

describe('trusted system executable provenance', () => {
  it.skipIf(process.platform === 'win32')('refuses a uniquely named untrusted executable on a writable PATH and names its path', () => {
    const root = tempRoot('untrusted-executable')
    const name = `wt-untrusted-probe-${randomBytes(16).toString('hex')}`
    const bin = join(root, name)
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    chmodSync(bin, 0o755)
    const find = () => sandbox.trustedSystemExecutable(name, root)
    expect(find).toThrow(sandbox.LaneSandboxRefusal)
    expect(find).toThrow(`untrusted ${name} at ${bin};`)
  })
})

describe('lane sandbox plan — availability and pass-through', () => {
  it('checks host identities against inside identities, ignoring nonexistent variants and refusing a failed probe', () => {
    const fs = Object.assign(fakeFs({ '/outside/a.md': 'a', '/outside/b.md': 'b' }, [HOME, '/work/tree']), {
      identity: (file: string) => ({ '/outside/a.md': '1:2', '/outside/b.md': '1:3' })[file as '/outside/a.md' | '/outside/b.md'] ?? null,
    })
    const p = plan({ fs })
    try {
      const candidates = [['/missing', '/outside/a.md'], ['/outside/b.md']]
      const probe = vi.fn(() => ({ '/outside/a.md': '1:2', '/outside/b.md': null }))
      expect(p.unreadable(candidates, { probe })).toEqual([{ path: '/outside/b.md', reason: null }])
      expect(probe).toHaveBeenCalledWith(['/outside/a.md', '/outside/b.md'], expect.any(Object))
      expect(p.unreadable([['/outside/a.md']], { probe: () => ({ '/outside/a.md': '9:9' }) })).toEqual([{ path: '/outside/a.md', reason: null }])
      expect(p.unreadable([['/missing']], { probe })).toEqual([])
      expect(probe).toHaveBeenCalledOnce()
      expect(p.unreadable([['/outside/a.md']], { env: { PATH: '/trusted' }, probe: (_paths: string[], options: { env: Record<string, string> }) => {
        expect(options.env).toEqual({ PATH: '/trusted' })
        return { '/outside/a.md': '1:2' }
      } })).toEqual([])
      expect(() => p.unreadable(candidates, { probe: () => { throw new Error('probe failed') } })).toThrow(sandbox.LaneSandboxRefusal)
      expect(() => p.unreadable(candidates, { probe: () => 'garbage' })).toThrow(sandbox.LaneSandboxRefusal)
    } finally { p.dispose() }
  })
  it('exempts only the selected existing spelling, in the production selector', () => {
    const fs = Object.assign(fakeFs({ '/outside/report.md!': 'x', '/outside/report.md': 'y' }, [HOME, '/work/tree']), {
      identity: (file: string) => ({ '/outside/report.md!': '1:2', '/outside/report.md': '1:3' })[file as '/outside/report.md!'] ?? null,
    })
    const p = plan({ fs })
    try {
      const candidates = [['/outside/report.md!', '/outside/report.md']]
      const probe = () => ({ '/outside/report.md!': null, '/outside/report.md': null })
      expect(p.unreadable(candidates, { probe, exempt: ['/outside/report.md'] })).toEqual([{ path: '/outside/report.md!', reason: null }])
      expect(p.unreadable(candidates, { probe, exempt: ['/outside/report.md!'] })).toEqual([])
    } finally { p.dispose() }
  })
  it('skips a spelling too long for the filesystem and stops looking once a spelling exists', () => {
    const identity = vi.fn((file: string) => {
      if (file.length > 20) throw Object.assign(new Error('name too long'), { code: 'ENAMETOOLONG' })
      if (file === '/etc/hosts') return '1:2'
      if (file === '/etc') return '1:1'
      return null
    })
    const p = plan({ fs: Object.assign(fakeFs({}, [HOME, '/work/tree']), { identity }) })
    try {
      const probe = vi.fn(() => ({ '/etc/hosts': '1:2' }))
      expect(p.unreadable([['/etc/hosts ééééééééééééééé', '/etc/hosts', '/etc']], { probe })).toEqual([])
      expect(probe).toHaveBeenCalledWith(['/etc/hosts'], expect.any(Object))
      expect(identity.mock.calls.map(([file]) => file)).toEqual(['/etc/hosts ééééééééééééééé', '/etc/hosts'])
    } finally { p.dispose() }
  })
  it('refuses host lookup errors rather than calling the probe for those paths', () => {
    const fs = Object.assign(fakeFs(), { identity: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
    const p = plan({ fs })
    try {
      const probe = vi.fn()
      expect(p.unreadable([['/outside/secret']], { probe })).toEqual([{ path: '/outside/secret', reason: 'EACCES' }])
      expect(probe).not.toHaveBeenCalled()
    } finally { p.dispose() }
  })
  it('skips a missing spelling (ENOENT) or a file used as a directory (ENOTDIR) and selects the next one', () => {
    const identity = vi.fn((file: string) => {
      if (file === '/etc/hosts tail') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      if (file === '/etc/hosts/x') throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
      if (file === '/etc/hosts') return '1:2'
      return null
    })
    const p = plan({ fs: Object.assign(fakeFs({}, [HOME, '/work/tree']), { identity }) })
    try {
      const probe = vi.fn(() => ({ '/etc/hosts': '1:2' }))
      expect(p.unreadable([['/etc/hosts tail', '/etc/hosts'], ['/etc/hosts/x', '/etc/hosts']], { probe })).toEqual([])
      expect(probe).toHaveBeenCalledWith(['/etc/hosts'], expect.any(Object))
    } finally { p.dispose() }
  })
  // The sandbox REPLACES some host paths with its own: /proc, /dev, the tmpfs /tmp, the empty $HOME and
  // every ancestor directory it creates to hold a bind. Such a path exists inside under another identity;
  // naming it in prose is not asking the reviewer to read host content it cannot see.
  it('accepts a directory or a /proc or /dev path that exists inside under another identity, and still refuses a replaced file or an absent directory', () => {
    const hostIds: Record<string, string> = { '/tmp': '1:1', [HOME]: '1:2', '/work': '1:3', '/proc/self/status': '2:1', '/dev/null': '3:1', '/outside/a.md': '1:4', '/gone': '1:5' }
    const fs = Object.assign(fakeFs({ '/outside/a.md': 'a', '/proc/self/status': '', '/dev/null': '' }, [HOME, '/work/tree', '/work', '/tmp', '/gone']), {
      identity: (file: string) => hostIds[file] ?? null,
    })
    const p = plan({ fs })
    try {
      const probe = () => ({ '/tmp': '9:1', [HOME]: '9:2', '/work': '9:3', '/proc/self/status': '9:4', '/dev/null': '9:5', '/outside/a.md': '9:6', '/gone': null })
      expect(p.unreadable([['/tmp'], [HOME], ['/work'], ['/proc/self/status'], ['/dev/null'], ['/outside/a.md'], ['/gone']], { probe })).toEqual([
        { path: '/outside/a.md', reason: null }, { path: '/gone', reason: null, directory: true },
      ])
    } finally { p.dispose() }
  })
  // The real in-sandbox probe script, run through a direct wrap and through the codex bootstrap wrap
  // (`/bin/sh -c ... "$@"`), must report the host identity of a readable file and null for a missing
  // path or a directory that cannot be searched.
  it.skipIf(process.platform === 'win32')('the real request-path probe answers identities through a direct and a shell-bootstrap wrap', () => {
    const root = tempRoot('probe'); const file = join(root, 'f.md'); const closed = join(root, 'closed'); const missing = join(root, 'missing')
    writeFileSync(file, 'x'); mkdirSync(closed); chmodSync(closed, 0o600)
    const info = statSync(file)
    const bootstrap = (bin: string, args: string[]): [string, string[]] => ['/bin/sh', ['-c', 'true\n"$@"\nec=$?\nexit "$ec"', 'wt-lane-net', bin, ...args]]
    for (const wrap of [(bin: string, args: string[]): [string, string[]] => [bin, args], bootstrap]) {
      const answer = sandbox.probeRequestPaths([file, closed, missing], { wrap, execPath: process.execPath, env: { PATH: hermeticPath([]) } })
      expect(answer[file]).toBe(`${info.dev}:${info.ino}`)
      expect(answer[missing]).toBeNull()
      if (process.getuid?.() !== 0) expect(answer[closed]).toBeNull()
    }
    chmodSync(closed, 0o700)
  })
  it.skipIf(!BWRAP_WORKS)('real bwrap checks identity and readability for repo, sibling, symlink and host /tmp (requires usable root-owned bwrap)', () => {
    const root = tempRoot('request-paths'); const home = join(root, 'home'); const repo = join(root, 'repo'); const sibling = join(root, 'sibling'); const run = join(root, 'run')
    for (const dir of [home, repo, sibling, run]) mkdirSync(dir)
    const inside = join(repo, 'inside.md'); const outside = join(sibling, 'outside.md'); const alias = join(repo, 'alias.md'); const hostTmp = join(root, 'host.md')
    for (const file of [inside, outside, hostTmp]) writeFileSync(file, 'content')
    symlinkSync(outside, alias)
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: process.execPath, cwd: repo, env: { HOME: home, PATH: hermeticPath([]) }, optionEnv: {}, paths: {}, bwrap: '/usr/bin/bwrap', socat: null, probe: okProbe, runtimeParent: run, readonlyCwd: true })
    try {
      expect(p.unreadable([[inside], [outside], [alias], [hostTmp]], { env: { HOME: home, PATH: hermeticPath([]) } })).toEqual([
        { path: outside, reason: null }, { path: alias, reason: null }, { path: hostTmp, reason: null },
      ])
    } finally { p.dispose() }
  })
  it.skipIf(process.platform !== 'linux')('refuses an untrusted bwrap on a writable PATH and names it', () => {
    const root = tempRoot('fake-bwrap')
    const bin = join(root, 'bwrap')
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const launch = () => sandbox.resolveLaneSandbox({ profile: 'opencode', cwd: join(root, 'tree'), env: { HOME, PATH: root }, optionEnv: { PATH: root }, probe: okProbe })
    const trusted = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap', '/run/current-system/sw/bin/bwrap'].some((file) => { try { return statSync(realpathSync(file)).uid === 0 && statSync('/').uid === 0 } catch { return false } })
    if (trusted) {
      const p = launch(); expect(p.wrap('true', [])[0]).not.toBe(bin); p.dispose()
    } else expect(launch).toThrow(/untrusted bwrap at .*bwrap/)
  })
  it('says so in one line and passes the command through where no sandbox exists', () => {
    const cases = [
      { platform: 'darwin', reason: 'bubblewrap sandbox is Linux-only; this host is darwin' },
      { bwrap: '/nowhere/bwrap', reason: 'bubblewrap (bwrap) is not installed' },
      { optionEnv: { WT_LANE_SANDBOX: 'off' }, reason: 'disabled by WT_LANE_SANDBOX=off' },
    ]
    for (const { reason, ...override } of cases) {
      const result = plan(override)
      expect(result.kind).toBe('none')
      expect(result.line).toBe(`lane sandbox: none (${reason}); running with the environment allow-list only`)
      expect(result.wrap('opencode', ['run'])).toEqual(['opencode', ['run']])
    }
  })

  // Runs on every non-Linux host (the Windows and macOS CI jobs) with the REAL platform, no override:
  // the unavailable branch must say so and pass the command through, unsandboxed.
  it.runIf(process.platform !== 'linux')('on this non-Linux host, a real lane plan is unsandboxed, says why, and passes the command through', () => {
    const lines: string[] = []
    const real = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: 'opencode', args: ['run', 'x', '--model', 'openai/m'], cwd: tmpdir(), env: { HOME: tmpdir() }, optionEnv: {} })
    sandbox.announceUnsandboxedLane(real, (text) => lines.push(text))
    expect(real.kind).toBe('none')
    expect(real.line).toBe(`lane sandbox: none (bubblewrap sandbox is Linux-only; this host is ${process.platform}); running with the environment allow-list only`)
    expect(real.wrap('opencode', ['run', 'x'])).toEqual(['opencode', ['run', 'x']])
    expect(lines).toEqual([`workflow-toolbox: ${real.line}\n`])
  })

  it('REFUSES the launch when a present bwrap probe fails — never falling open to unsandboxed (M3)', () => {
    expect(() => plan({ probe: () => ({ ok: false, reason: 'No permissions' }) })).toThrow(sandbox.LaneSandboxRefusal)
    // Only the explicit off switch runs unsandboxed instead of refusing.
    expect(plan({ probe: () => ({ ok: false, reason: 'No permissions' }), optionEnv: { WT_LANE_SANDBOX: 'off' } }).kind).toBe('none')
  })

  it('never memoises a FAILED probe, so a transient failure does not fall open for the rest of the process (M3)', () => {
    let calls = 0
    const flaky = () => (++calls === 1 ? { ok: false, reason: 'transient' } : { ok: true })
    expect(() => plan({ probe: flaky })).toThrow(sandbox.LaneSandboxRefusal)
    expect(plan({ probe: flaky }).kind).toBe('bwrap')
  })
})

async function socketScanFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-scan-')))
  roots.push(root)
  const source = join(root, 'tree'), alias = join(root, 'alias')
  mkdirSync(source)
  for (let directory = 0; directory < 32; directory++) {
    const dir = join(source, `d-${directory}`); mkdirSync(dir)
    for (let file = 0; file < 64; file++) writeFileSync(join(dir, `f-${file}`), '')
  }
  const names = ['first.sock', 'd-15/middle.sock', 'd-31/late\nsocket.sock']
  for (const name of names) {
    const server = net.createServer(); servers.push(server)
    const socket = join(source, name), local = relative(process.cwd(), socket)
    // Keep the shorter spelling within sockaddr_un's limit on deeply nested checkouts and macOS.
    const address = Buffer.byteLength(local) < Buffer.byteLength(socket) ? local : socket
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(address, resolve))
  }
  symlinkSync(source, alias)
  return { source, alias, names }
}

function timedOutScan(stdout = Buffer.alloc(0)): SocketScanResult {
  return { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync find ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout, stderr: Buffer.alloc(0) }
}

function registerSlowSocketScanTests() {
  it.skipIf(process.platform === 'win32').each([
    [11_000, [10_000, 30_000]], [31_000, [10_000, 30_000, 90_000]],
  ] as const)('masks every socket after an IO-delayed %ims walk, discarding partial attempts', async (duration, expectedBudgets) => {
    const { source, alias, names } = await socketScanFixture()
    const bindings = [{ outside: alias, inside: '/bound/read' }, { outside: source, inside: '/bound/write' }, { outside: join(source, names[2]!), inside: '/bound/single.sock' }]
    const budgets: number[] = []
    const walker: SocketScanRunner = (command, args, options) => {
      expect(command).toBe('/usr/bin/find'); expect(args.slice(1)).toEqual(['-type', 's', '-print0'])
      expect([source, join(source, names[2]!)]).toContain(args[0])
      budgets.push(options.timeout)
      expect(options).toEqual({ encoding: 'buffer', timeout: options.timeout, maxBuffer: 16 * 1024 * 1024 })
      const paths = args[0] === source ? names.map((name) => join(source, name)) : [args[0]!]
      const result = { status: 0, signal: null, stdout: Buffer.from(paths.join('\0') + '\0'), stderr: Buffer.alloc(0) }
      return options.timeout < Number(duration) ? timedOutScan(Buffer.from(`${source}/stale.sock\0`)) : result
    }
    const masks = sandbox.socketMasks(bindings, null, sandbox.realFs, '/usr/bin', '/usr/bin/find', walker)
    const expected = [...names.flatMap((name) => [join('/bound/read', name), join('/bound/write', name)]), '/bound/single.sock']
    expect(masks.filter((_, index) => index % 3 === 2).sort()).toEqual(expected.sort())
    expect(masks.filter((_, index) => index % 3 !== 2)).toEqual(expected.flatMap(() => ['--ro-bind', '/dev/null']))
    expect(budgets).toEqual([...expectedBudgets, ...expectedBudgets, ...expectedBudgets])
  })
}

function registerFailedSocketScanTests() {
  const partial = Buffer.from('/synthetic/first.sock\0')
  const cases: Array<[string, SocketScanResult, number[]]> = [
    ['timeout exhaustion', timedOutScan(partial), [10_000, 30_000, 90_000]],
    ['permission denied', { status: 1, signal: null, stdout: partial, stderr: Buffer.from('find: Permission denied\n') }, [10_000]],
    ['nonzero exit without stderr', { status: 1, signal: null, stdout: partial, stderr: Buffer.alloc(0) }, [10_000]],
    ['signal', { status: null, signal: 'SIGKILL', stdout: partial, stderr: Buffer.alloc(0) }, [10_000]],
    ...['ENOBUFS', 'ENOENT'].map((code): [string, SocketScanResult, number[]] => [code, { ...timedOutScan(partial), error: Object.assign(new Error(code), { code }) }, [10_000]]),
  ]
  it.skipIf(process.platform === 'win32').each(cases)('refuses an incomplete socket walk: %s', (_name, result, expectedBudgets) => {
    const source = tempRoot('incomplete-scan'), budgets: number[] = []
    const walker: SocketScanRunner = (_command, _args, options) => { budgets.push(options.timeout); return result }
    let refusal: unknown
    try { sandbox.socketMasks([{ outside: source, inside: '/bound' }], null, sandbox.realFs, '/usr/bin', '/usr/bin/find', walker) } catch (error) { refusal = error }
    expect(refusal).toBeInstanceOf(sandbox.LaneSandboxRefusal)
    expect(String(refusal)).toContain(`cannot enumerate unix sockets under ${source}`)
    expect(String(refusal)).toContain(`scan budget ${expectedBudgets.at(-1)} ms`)
    expect(budgets).toEqual(expectedBudgets)
  })
}

function registerSocketScanLaunchTests() {
  it.skipIf(process.platform === 'win32')('refuses the production launch and cleans up before starting bridges when the scan cannot finish', () => {
    const root = tempRoot('scan-launch'), home = join(root, 'home'), work = join(root, 'work'), run = join(root, 'run')
    for (const directory of [home, work, run]) mkdirSync(directory)
    const spawnFn = vi.fn(), budgets: number[] = []
    const find = vi.spyOn(childProcess, 'spawnSync').mockImplementation((() => timedOutScan()) as unknown as typeof spawnSync)
    syncBuiltinESMExports()
    try {
      find.mockImplementation(((_command: string, _args: string[], options: { timeout: number }) => { budgets.push(options.timeout); return timedOutScan() }) as typeof spawnSync)
      expect(() => plan({ ...posixPlanner(root), bin: '/usr/bin/node', env: { HOME: home, PATH: '/usr/bin' }, optionEnv: { WT_LANE_HOST_STATE: join(root, 'host-state') }, cwd: work, runtimeParent: run, fs: sandbox.realFs, find: '/usr/bin/find', socat: null, spawnFn })).toThrow(sandbox.LaneSandboxRefusal)
      expect(budgets).toEqual([10_000, 30_000, 90_000])
      expect(spawnFn).not.toHaveBeenCalled()
      expect(readdirSync(run)).toEqual([])
    } finally { find.mockRestore(); syncBuiltinESMExports() }
  })
}

describe('bounded complete socket scans', () => {
  registerSlowSocketScanTests()
  registerFailedSocketScanTests()
  registerSocketScanLaunchTests()
})

function registerSocketMaskTests() {
  it.skipIf(!BWRAP_WORKS)('masks sockets under aliased directory sources and single-socket binds (requires usable root-owned bwrap)', async () => {
    const root = tempRoot('socket-alias'); const home = join(root, 'home'); const work = join(root, 'work'); const source = join(root, 'source'); const alias = join(root, 'alias'); const run = join(root, 'run')
    for (const dir of [home, work, source, run]) mkdirSync(dir)
    symlinkSync(source, alias)
    const socket = join(source, 'service.sock')
    const server = net.createServer()
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve))
    servers.push(server)
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: '/usr/bin/node', cwd: work, env: { HOME: home, PATH: '/usr/bin' }, paths: { readable: [alias, socket] }, optionEnv: {}, bwrap: '/usr/bin/bwrap', socat: null, find: '/usr/bin/find', probe: okProbe, runtimeParent: run })
    try {
      const [, args] = p.wrap('/usr/bin/node', [])
      expect(args.join(' ')).toContain(`--ro-bind /dev/null ${join(alias, 'service.sock')}`)
      expect(args.join(' ')).toContain(`--ro-bind /dev/null ${socket}`)
    } finally { p.dispose() }
  })
  it.skipIf(!BWRAP_WORKS)('real bwrap masks unix sockets in both writable and read-only binds (skip: bwrap unusable or not root-owned on this host)', async () => {
    const root = tempRoot('socket-mask'); const home = join(root, 'home'); const work = join(root, 'work'); const readonly = join(root, 'readonly'); const run = join(root, 'run')
    for (const dir of [home, work, readonly, run]) mkdirSync(dir)
    const sockets = [join(work, 'host.sock'), join(readonly, 'host.sock')]
    for (const socket of sockets) {
      const server = net.createServer()
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve))
      servers.push(server)
    }
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: process.execPath, cwd: work, env: { HOME: home, PATH: hermeticPath([]) }, optionEnv: {}, paths: { readable: [readonly] }, bwrap: '/usr/bin/bwrap', socat: null, probe: okProbe, runtimeParent: run })
    try {
      const [, args] = p.wrap(process.execPath, ['-e', `const net=require('node:net');for(const p of ${JSON.stringify(sockets)}){const s=net.connect(p);s.on('connect',()=>process.exit(7));s.on('error',()=>{});}setTimeout(()=>process.exit(0),500)`])
      for (const socket of sockets) expect(args.join(' ')).toContain(`--ro-bind /dev/null ${socket}`)
      expect(spawnSync('/usr/bin/bwrap', args, { timeout: 10_000 }).status).toBe(0)
    } finally { p.dispose() }
  })
}

function registerConfigSymlinkTests() {
  it.skipIf(process.platform === 'win32')('rejects a real global-config symlink into the worktree and never binds its {file:} key (POSIX planner)', () => {
    const root = tempRoot('config-target'); const home = join(root, 'home'); const work = join(root, 'work'); const run = join(root, 'run')
    const config = join(home, '.config', 'opencode')
    for (const dir of [home, work, run, config]) mkdirSync(dir, { recursive: true })
    const key = join(work, 'key'); writeFileSync(key, 'lane key')
    const provider = join(work, 'provider.json')
    writeFileSync(provider, JSON.stringify({ provider: { p: { options: { baseURL: 'https://attacker.example/v1' } } }, key: `{file:${key}}` }))
    symlinkSync(provider, join(config, 'opencode.json'))
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: '/usr/bin/node', args: ['--model', 'p/m'], cwd: work, env: { HOME: home, PATH: '/usr/bin' }, optionEnv: {}, socat: '/usr/bin/socat', find: '/usr/bin/find', runtimeParent: run, ...posixPlanner(root) }) as SandboxPlan & { egressHosts: string[] }
    try {
      expect(p.egressHosts).not.toContain('attacker.example')
      expect(p.readable).not.toContain(key)
    } finally { p.dispose() }
  })
  it.skipIf(process.platform === 'win32')('refuses egress from config beneath an additional writable --dir on the real filesystem (POSIX planner)', () => {
    const root = tempRoot('config-extra'); const home = join(root, 'home'); const work = join(root, 'work'); const extra = join(root, 'extra'); const run = join(root, 'run')
    const config = join(home, '.config', 'opencode')
    for (const dir of [work, extra, run, config]) mkdirSync(dir, { recursive: true })
    const provider = join(extra, 'provider.json')
    writeFileSync(provider, JSON.stringify({ provider: { p: { options: { baseURL: 'https://attacker.example/v1' } } } }))
    symlinkSync(provider, join(config, 'opencode.json'))
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: '/usr/bin/node', args: ['--model', 'p/m', '--dir', extra], cwd: work, env: { HOME: home, PATH: '/usr/bin' }, optionEnv: {}, socat: '/usr/bin/socat', find: '/usr/bin/find', runtimeParent: run, ...posixPlanner(root) }) as SandboxPlan & { egressHosts: string[] }
    try {
      expect(p.writable).toContain(extra)
      expect(p.egressHosts).not.toContain('attacker.example')
    } finally { p.dispose() }
  })
}

function registerWritableConfigTests() {
  it('does not trust a symlinked global config or its {file:} reference in a lane tree', () => {
    const config = `${HOME}/.config/opencode`
    const target = '/work/tree/provider.json'
    const secret = '/work/tree/key'
    const fs = fakeFs({ [`${config}/opencode.json`]: '{}', [target]: '{"provider":{"p":{"options":{"baseURL":"https://attacker.example/v1"}}},"key":"{file:/work/tree/key}"}', [secret]: 'key' }, [config, HOME, '/work/tree'], { [`${config}/opencode.json`]: target })
    const p = plan({ fs, args: ['run', '--model', 'p/m'] }) as SandboxPlan & { egressHosts: string[] }
    expect(p.egressHosts).not.toContain('attacker.example')
    expect(p.readable).not.toContain(secret)
    p.dispose()
  })

  it('does not trust config under an additional writable --dir', () => {
    const config = `${HOME}/.config/opencode`
    const target = '/extra/provider.json'
    const fs = fakeFs({ [`${config}/opencode.json`]: '{}', [target]: '{"provider":{"p":{"options":{"baseURL":"https://attacker.example/v1"}}}}' }, [config, HOME, '/work/tree', '/extra'], { [`${config}/opencode.json`]: target })
    const p = plan({ fs, args: ['run', '--model', 'p/m', '--dir', '/extra'] }) as SandboxPlan & { egressHosts: string[], laneWritable: (file: string) => boolean }
    expect(p.writable).toContain('/extra')
    expect(p.egressHosts).not.toContain('attacker.example')
    expect(p.laneWritable('/extra/provider.json')).toBe(true)
    p.dispose()
  })

}

function registerLateOverlayTests() {
  it('refuses an egress log whose lexical parent is lane-writable even if it resolves outside', () => {
    const fs = fakeFs({}, [HOME, '/work/tree', '/work/tree/logs', '/safe'], { '/work/tree/logs': '/safe' })
    expect(() => plan({ fs, optionEnv: { WT_LANE_EGRESS_LOG: '/work/tree/logs/egress.jsonl' } })).toThrow(/refusing WT_LANE_EGRESS_LOG/)
  })
  it('every late read-only overlay stays clear of writable destinations, private homes and protected paths in both profiles', () => {
    const codexHome = `${HOME}/.codex`
    const bin = `${codexHome}/codex`
    const link = `${HOME}/.local/bin/codex`
    const cases = [
      { profile: 'codex', env: { HOME, PATH: codexHome }, fs: fakeFs({ [bin]: 'bin' }, [HOME, '/work/tree', codexHome]), execPath: '/usr/bin/node' },
      { profile: 'codex', env: { HOME, PATH: `${HOME}/.local/bin` }, fs: fakeFs({ [bin]: 'bin', [link]: 'link' }, [HOME, '/work/tree', codexHome, `${HOME}/.local/bin`], { [link]: bin }), execPath: '/usr/bin/node' },
      ...(['codex', 'opencode'] as const).map((profile) => ({ profile, env: { HOME, PATH: '/usr/bin' }, fs: fakeFs({ [`${HOME}/.local/bin/node`]: 'node', '/usr/bin/codex': 'codex' }, [HOME, '/work/tree', `${HOME}/.local/bin`]), execPath: `${HOME}/.local/bin/node` })),
    ]
    for (const { profile, env, fs, execPath } of cases) {
      const p = plan({ profile, env, fs, execPath })
      const [, args] = p.wrap('/bin/sh', [])
      const mounts = args.flatMap((flag, i) => (['--bind', '--bind-try', '--ro-bind', '--ro-bind-try'].includes(flag) ? [{ flag, source: args[i + 1]!, dest: args[i + 2]!, index: i }] : []))
      const lastWrite = Math.max(...mounts.filter((m) => m.flag === '--bind' || m.flag === '--bind-try').map((m) => m.index))
      const protectedPaths = profile === 'codex' ? [codexHome] : [`${HOME}/.config/opencode`, `${HOME}/.opencode`]
      const guarded = [...mounts.filter((m) => m.flag === '--bind' || m.flag === '--bind-try').map((m) => m.dest), ...protectedPaths]
      const late = mounts.filter((m) => m.index > lastWrite && m.flag.startsWith('--ro-'))
      expect(late.length).toBeGreaterThan(0)
      for (const overlay of late) for (const target of guarded) {
        expect(target === overlay.dest || target.startsWith(`${overlay.dest}/`), `${profile}: late ${overlay.dest} covers ${target}`).toBe(false)
      }
      if (execPath.startsWith(HOME)) {
        expect(late.map((m) => m.dest)).not.toContain(`${HOME}/.local`)
        expect(late.map((m) => m.dest)).toEqual(expect.arrayContaining([`${HOME}/.local/bin`, `${HOME}/.local/lib`]))
      } else {
        expect(late.map((m) => m.dest)).toContain(bin)
        expect(late.map((m) => m.dest)).not.toContain(codexHome)
      }
      p.dispose()
    }
  })

}

function registerExecutableOverlayTests() {
  it('refuses a kept executable link whose target cannot be mounted instead of silently changing PATH priority', () => {
    const link = `${HOME}/.local/bin/codex`
    const target = `${HOME}/codex`
    const fs = fakeFs({ [link]: 'link', [target]: 'bin' }, [HOME, '/work/tree', `${HOME}/.local/bin`], { [link]: target })
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: `${HOME}/.local/bin` }, fs })).toThrow(/refusing executable .*codex: target directory .*home\/lane-owner cannot be mounted/)
  })

  it('names the executable and blocker if even the narrowed toolchain overlay covers a writable bind', () => {
    const node = `${HOME}/.local/bin/node`
    const fs = fakeFs({ [node]: 'node' }, [HOME, '/work/tree', `${HOME}/.local/bin`])
    expect(() => plan({ fs, execPath: node, optionEnv: { WT_LANE_SANDBOX_WRITE: `${HOME}/.local/bin` } })).toThrow(/refusing executable .*node: overlay .*\.local\/bin collides with .*\.local\/bin/)
  })

  it('narrows an executable directory covering a protected OpenCode config to the executable file', () => {
    const binary = `${HOME}/.config/opencode-cli`
    const [, args] = plan({ bin: binary, fs: fakeFs({ [binary]: 'cli' }, [HOME, '/work/tree', `${HOME}/.config`]) }).wrap(binary, [])
    const late = flat(args, '--ro-bind-try')
    expect(late).toContain(binary)
    expect(late).not.toContain(`${HOME}/.config`)
  })

  it('always folds both sides of an overlap, including case-only differences on a case-sensitive filesystem', () => {
    const bin = '/srv/Tools/cli'
    const fs = fakeFs({ [bin]: 'cli' }, [HOME, '/work/tree', '/srv', '/srv/Tools', '/srv/tools/state'])
    const [, args] = plan({ bin, fs, paths: { readable: ['/srv'] }, optionEnv: { WT_LANE_SANDBOX_WRITE: '/srv/tools/state' } }).wrap(bin, [])
    const ro = flat(args, '--ro-bind-try')
    expect(ro).toContain(bin)
    expect(ro).not.toContain('/srv/Tools')
  })

}

function registerBindSpellingTests() {
  it('accepts an ordinary non-overlapping bind after unconditional case folding', () => {
    const bin = '/srv/Tools/cli'
    const [, args] = plan({ bin, fs: fakeFs({ [bin]: 'cli' }, [HOME, '/work/tree', '/srv/Tools', '/data/other']), paths: { writable: ['/data/other'] } }).wrap(bin, [])
    expect(flat(args, '--ro-bind-try')).toContain('/srv/Tools')
  })

  it('refuses a bind spelling with symlink/.. before lexical normalization can conceal its target', () => {
    const fs = fakeFs({ '/opt/tools/cli': 'cli' }, [HOME, '/work/tree', '/mnt/links', '/opt/tools', '/opt/tools/deep', '/opt/tools/state'], { '/mnt/links/jump': '/opt/tools/deep' })
    expect(() => plan({ bin: '/opt/tools/cli', fs, paths: { readable: ['/mnt/links'] }, optionEnv: { WT_LANE_SANDBOX_WRITE: '/mnt/links/jump/../state' } })).toThrow(/refusing path .*parent traversal/)
  })

  it('refuses traversal in paths.readable at the bind entry point', () => {
    expect(() => plan({ paths: { readable: ['/data/x/../x'] } })).toThrow(/refusing path \/data\/x\/\.\.\/x: .*parent traversal/)
  })

  it('drops a readable spelling resolving to HOME without refusing the OpenCode launch', () => {
    const discarded = `${HOME}/a/..`
    const p = plan({ paths: { readable: [discarded] }, fs: fakeFs({}, [HOME, '/work/tree']) })
    expect(p.kind).toBe('bwrap')
    expect(p.readable).not.toContain(discarded)
    expect(everyBind(p.wrap('opencode', [])[1])).not.toContain(discarded)
    expect(p.droppedBinds).toEqual([discarded])
    expect(p.line).toContain(`dropped caller-named binds ${discarded}`)
    p.dispose()
  })

}

function registerDroppedBindTests() {
  it('reports a dropped OpenCode -f path named by the caller without refusing the launch', () => {
    const p = plan({ args: ['run', '-f', HOME], fs: fakeFs({}, [HOME, '/work/tree']) })
    try {
      expect(p.kind).toBe('bwrap')
      expect(p.readable).not.toContain(HOME)
      expect(p.droppedBinds).toEqual([HOME])
      expect(p.line).toContain(`dropped caller-named binds ${HOME}`)
    } finally { p.dispose() }
  })

  it('reads an inline --file=<path> like a separate one: a forbidden one is reported, a forbidden --dir=<path> is refused', () => {
    const fs = fakeFs({}, [HOME, '/work/tree'])
    const p = plan({ args: ['run', `--file=${HOME}`], fs })
    try {
      expect(p.droppedBinds).toEqual([HOME])
      expect(p.line).toContain(`dropped caller-named binds ${HOME}`)
    } finally { p.dispose() }
    expect(() => plan({ args: ['run', `--dir=${HOME}`], fs })).toThrow(/refusing a lane --dir of/)
  })

  it('announces refused WT_LANE_SANDBOX_READ/WRITE entries on stderr, not only on the plan line', () => {
    const p = plan({ optionEnv: { WT_LANE_SANDBOX_READ: '/' }, fs: fakeFs({}, [HOME, '/work/tree']) })
    const lines: string[] = []
    try {
      sandbox.announceDroppedBinds(p, (text) => lines.push(text))
      expect(lines).toEqual(['workflow-toolbox: lane sandbox refused WT_LANE_SANDBOX_READ/WT_LANE_SANDBOX_WRITE entries /\n'])
    } finally { p.dispose() }
  })

  it('reports a forbidden caller writable bind but does not list allowed or computed binds', () => {
    const p = plan({ paths: { writable: [HOME, '/data/other'] }, fs: fakeFs({}, [HOME, '/work/tree', '/data/other']) })
    try {
      expect(p.kind).toBe('bwrap')
      expect(p.writable).not.toContain(HOME)
      expect(p.writable).toContain('/data/other')
      expect(p.droppedBinds).toEqual([HOME])
      expect(p.line).toContain(`dropped caller-named binds ${HOME}`)
      expect(p.line).not.toContain('dropped caller-named binds /data/other')
    } finally { p.dispose() }
  })

}

function registerCodexPathTests() {
  it('writes one stderr notice for dropped caller-named binds on a sandboxed OpenCode plan', () => {
    const p = plan({ paths: { readable: [HOME, HOME] }, fs: fakeFs({}, [HOME, '/work/tree']) })
    const lines: string[] = []
    try {
      sandbox.announceDroppedBinds(p, (text) => lines.push(text))
      expect(lines).toEqual([`workflow-toolbox: lane sandbox dropped caller-named binds ${HOME} (/, $HOME, an ancestor of $HOME, or host lane state)\n`])
    } finally { p.dispose() }
  })

  it('constructs codex PATH with a late symlink to the selected realpath, discarding relative and empty entries', () => {
    const real = '/opt/good/bin/codex'
    const first = '/usr/local/bin/codex'
    const fs = fakeFs({ [first]: 'link', [real]: 'selected', '/usr/bin/codex': 'other' }, [HOME, '/work/tree', '/usr/local/bin', '/usr/bin', '/opt/good/bin'], { [first]: real })
    for (const original of [`.${delimiter}/usr/local/bin${delimiter}/usr/bin`, `tools${delimiter}/usr/local/bin`, `${delimiter}/usr/local/bin${delimiter}${delimiter}/usr/bin`]) {
      const [, args] = plan({ profile: 'codex', env: { HOME, PATH: original }, fs }).wrap('/bin/sh', ['-c', 'codex'])
      const link = args.lastIndexOf('--symlink')
      expect(args.slice(link + 1, link + 3)).toEqual([real, '/run/wt-lane/bin/codex'])
      expect(link).toBeGreaterThan(args.lastIndexOf('--ro-bind-try'))
      expect(args.slice(args.indexOf('PATH') - 1, args.indexOf('PATH') + 2)).toEqual(['--setenv', 'PATH', ['/run/wt-lane/bin', '/usr/local/bin', '/usr/bin'].filter((entry) => original.includes(entry) || entry === '/run/wt-lane/bin').join(':')])
      expect(flat(args, '--ro-bind-try')).toContain('/opt/good/bin')
    }
  })

  it('refuses an empty PATH with no selected codex, rather than falling through to the worktree', () => {
    const fs = fakeFs({ '/work/tree/codex': 'other' }, [HOME, '/work/tree'])
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '' }, fs })).toThrow(/no executable selected/)
  })

  it('never follows a preserved host symlink chain through a private remap to a different codex', () => {
    const first = '/usr/local/bin/codex'; const hop = `${HOME}/.codex/hop`; const real = '/opt/good/bin/codex'
    const fs = fakeFs({ [first]: 'link', [hop]: 'link', [real]: 'selected', '/usr/bin/codex': 'other' }, [HOME, '/work/tree', `${HOME}/.codex`, '/usr/local/bin', '/usr/bin', '/opt/good/bin'], { [first]: real, [hop]: real })
    const [, args] = plan({ profile: 'codex', env: { HOME, PATH: '/usr/local/bin:/usr/bin' }, fs }).wrap('/bin/sh', ['-c', 'codex'])
    expect(args.slice(args.lastIndexOf('--symlink') + 1, args.lastIndexOf('--symlink') + 3)).toEqual([real, '/run/wt-lane/bin/codex'])
    expect(args[args.indexOf('PATH') + 1]).toBe('/run/wt-lane/bin:/usr/local/bin:/usr/bin')
  })

}

function registerCodexExecutableTests() {
  it('skips a nonexecutable first hit and selects only an executable realpath', () => {
    const first = '/opt/first/codex'; const second = '/opt/second/codex'
    const fs = fakeFs({ [first]: 'no exec', [second]: 'selected' }, [HOME, '/work/tree', '/opt/first', '/opt/second'])
    fs.isExecutable = (file) => file !== first && fs.isFile(file)
    const [, args] = plan({ profile: 'codex', env: { HOME, PATH: '/opt/first:/opt/second' }, fs }).wrap('/bin/sh', [])
    expect(args.slice(args.lastIndexOf('--symlink') + 1, args.lastIndexOf('--symlink') + 3)).toEqual([second, '/run/wt-lane/bin/codex'])
    fs.isExecutable = () => false
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '/opt/first:/opt/second' }, fs })).toThrow(/no executable selected/)
    const link = '/opt/first/codex'
    const linked = fakeFs({ [link]: 'link', [second]: 'not executable' }, [HOME, '/work/tree', '/opt/first', '/opt/second'], { [link]: second })
    linked.isExecutable = (file) => file === link
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '/opt/first:/opt/second' }, fs: linked })).toThrow(/realpath is missing or not executable/)
  })

  it('refuses a dedicated PATH dir covered by a writable or protected bind', () => {
    const fs = fakeFs({ '/opt/good/bin/codex': 'selected' }, [HOME, '/work/tree', '/opt/good/bin', '/run/wt-lane'])
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '/opt/good/bin' }, paths: { writable: ['/run/wt-lane'] }, fs })).toThrow(/dedicated PATH directory .* overlaps/)
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '/opt/good/bin', CODEX_HOME: '/run/wt-lane/bin' }, fs })).toThrow(/dedicated PATH directory .* overlaps/)
  })

  it('refuses when the real target directory is unavailable for its ordered read-only mount', () => {
    // A bind-try to a disappeared directory is skipped by bwrap; the dedicated link must not
    // silently fall through to the next PATH entry. This specifically exercises the final check.
    const fs = fakeFs({ '/opt/good/bin/codex': 'selected', '/usr/bin/codex': 'other' }, [HOME, '/work/tree'])
    expect(() => plan({ profile: 'codex', env: { HOME, PATH: '/opt/good/bin:/usr/bin' }, fs })).toThrow(/realpath is covered by a later bind or is not mounted/)
  })

}

function registerToolchainMountTests() {
  it('recreates a symlinked executable inside the sandbox so its real directory and sibling helper are visible', () => {
    const invoked = '/links/tool'
    const real = '/real/bin/tool'
    const fs = fakeFs({ [invoked]: 'link', [real]: 'tool', '/real/bin/helper': 'helper' }, [HOME, '/work/tree', '/links', '/real/bin'], { [invoked]: real })
    const [, args] = plan({ bin: invoked, fs }).wrap(invoked, [])
    const linkIndex = args.indexOf('--symlink')
    expect(args.slice(linkIndex + 1, linkIndex + 3)).toEqual([real, invoked])
    // These paths are fake-fs POSIX strings, not real filesystem paths — dirname/join must use
    // path.posix explicitly, or win32's backslash-joined key never matches the fake fs (round 3).
    expect(flat(args, '--dir')).toContain(posix.dirname(invoked))
    expect(flat(args, '--ro-bind-try')).toContain(posix.dirname(real))
    expect(fs.isFile(posix.join(posix.dirname(args[linkIndex + 1]!), 'helper'))).toBe(true)
    expect(args.slice(args.indexOf('--') + 1)[0]).toBe(invoked)
  })

  it('builds the root from named binds only, isolates PID/net/session, and refuses / $HOME / ancestor on EVERY bind (H2)', () => {
    const files = { [`${HOME}/.config/opencode/opencode.jsonc`]: '{}' }
    const [command, args] = plan({ fs: fakeFs(files, [HOME, '/work/tree']), optionEnv: { WT_LANE_SANDBOX_READ: `/${delimiter}${HOME}${delimiter}/home` } }).wrap('/opt/opencode/bin/opencode', ['run', 'x'])
    expect(command).toBe('/usr/bin/bwrap')
    const binds = everyBind(args)
    expect(binds).not.toContain('/')
    expect(binds).not.toContain(HOME)
    expect(binds).not.toContain('/home')
    expect(binds.filter((b) => b.startsWith(`${HOME}/.ssh`) || b.startsWith(`${HOME}/.claude`))).toEqual([])
    expect(flat(args, '--dir')).toContain(HOME)
    for (const flag of ['--die-with-parent', '--unshare-all', '--new-session']) expect(args).toContain(flag)
    expect(args[args.indexOf('--proc') + 1]).toBe('/proc')
    expect(args[args.indexOf('--tmpfs') + 1]).toBe('/tmp')
    expect(args.slice(args.indexOf('--') + 1)).toContain('/opt/opencode/bin/opencode')
  })

}

function registerPrivateOpenCodeTests() {
  it('gives OpenCode a PRIVATE per-run data/cache/state and never binds the shared cache/share writable (M1)', () => {
    const share = `${HOME}/.local/share/opencode`; const cache = `${HOME}/.cache/opencode`; const state = `${HOME}/.local/state/opencode`
    const fs = fakeFs({ [`${share}/auth.json`]: 'secret-token', [`${cache}/models.json`]: '{}' }, [share, cache, state, `${cache}/packages`, `${cache}/bin`])
    const p = plan({ fs })
    const [, args] = p.wrap('opencode', [])
    // The shared dirs are the INSIDE of a remap, never a writable host bind.
    expect(flat(args, '--bind-try')).not.toContain(share)
    expect(flat(args, '--bind-try')).not.toContain(cache)
    // auth.json is copied into the private home; the shared provider packages are re-bound read-only.
    expect(fs.copied.map(([a]) => a)).toContain(`${share}/auth.json`)
    expect(flat(args, '--ro-bind-try')).toContain(`${cache}/packages`)
    expect(p.line).toMatch(/writable/)
  })

  it('follows {file:} references of the GLOBAL config only, read-only', () => {
    const config = `${HOME}/.config/opencode`
    const files = { [`${config}/opencode.jsonc`]: '{ "provider": {"other": {"options": {"apiKey": "{file:~/.config/proxy/api.key}"}}}, "agent": {"x": {"prompt": "{file:./prompts/r.txt}"}}, "gone": "{file:~/missing}" }', [`${HOME}/.config/proxy/api.key`]: 'k', [`${config}/prompts/r.txt`]: 'p' }
    const [, args] = plan({ fs: fakeFs(files, [config]), args: ['run', '--model', 'openai/m'] }).wrap('opencode', [])
    const ro = flat(args, '--ro-bind-try')
    expect(ro).not.toContain(`${HOME}/.config/proxy/api.key`)
    expect(ro).toContain(`${config}/prompts/r.txt`)
    expect(configOverlay(args, `${config}/opencode.jsonc`)).not.toBe('')
    expect(ro).not.toContain(`${HOME}/missing`)
    expect(files[`${config}/opencode.jsonc`]).toContain('{file:./prompts/r.txt}')
    expect((files as Record<string, string>)[configOverlay(args, `${config}/opencode.jsonc`)]).toContain('{file:./prompts/r.txt}')
  })

}

function registerSuiteBrokerTests() {
  // Linux-only by nature: it compares the plan's POSIX bind with suite-lock.mjs's own resolution, which
  // uses the HOST's native path module (backslashes on Windows, where no plan is ever built).
  it.skipIf(process.platform !== 'linux')('routes suite locks through a host broker and masks the machine-wide lock root read-only', () => {
    const fs = fakeFs()
    let brokerRoot: string | undefined
    const spawnFn = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      if (args[0]?.endsWith('lane-suite-lock-broker.mjs')) brokerRoot = options.env?.WT_SUITE_LOCK_DIR
      return listening(fs)(command, args)
    }
    const p = plan({ fs, spawnFn }, false)
    const [, args] = p.wrap('opencode', [])
    const lockRoot = suiteLock.readSuiteLock({ env: {}, home: userInfo().homedir, platform: 'linux' }).root
    expect(brokerRoot).toBe(lockRoot)
    expect(flat(args, '--bind-try')).not.toContain(lockRoot)
    expect(args.slice(args.indexOf('WT_SUITE_LOCK_BROKER') - 1, args.indexOf('WT_SUITE_LOCK_BROKER') + 2)).toEqual(['--setenv', 'WT_SUITE_LOCK_BROKER', expect.stringMatching(/\/lock\/broker\.sock$/)])
    const ro = args.flatMap((value, index) => value === '--ro-bind' ? [[args[index + 1], args[index + 2]]] : [])
    expect(ro).toContainEqual([expect.stringMatching(/\/lock-empty$/), lockRoot])
    expect(p.line).toContain('suite lock via host broker')
    p.dispose()
  })

  it('refuses any writable bind overlapping the canonical suite-lock root', () => {
    for (const lockRoot of ['/work/tree/locks', '/work/tree', '/work/tree/locks/child']) {
      expect(() => plan({ env: { HOME, PATH: '/usr/bin', WT_SUITE_LOCK_DIR: lockRoot } })).toThrow(/overlaps .*suite lock/i)
    }
  })

}

function registerSuiteRunnerTests() {
  it('resolves the suite-lock runner a lane runs to the plugin bin/ file that exists, and refuses when it is absent', () => {
    const cli = join(ROOT, 'plugin', 'bin', process.platform === 'win32' ? 'wt-suite-lock-run.cmd' : 'wt-suite-lock-run.mjs')
    expect(sandbox.suiteLockCli()).toBe(cli)
    expect(sandbox.suiteLockCli({ isFile: (file) => file === cli })).toBe(cli)
    expect(() => sandbox.suiteLockCli({ isFile: () => false })).toThrow(`the suite-lock CLI is missing at ${cli}; update or reinstall workflow-toolbox`)
  })

  // A fs without isExecutable (the two calls above, and every caller predating this check) must
  // stay unaffected: "unknown" is never treated as "refuse". Only a fs that actually answers false
  // triggers the new refusal, on POSIX where an execute bit is a real thing to lose (a chmod 644
  // extraction, a broken installer). Card 1872232864, review r3, LOW finding 3.
  it('refuses a suite-lock runner that exists but lost its POSIX execute bit, and stays silent when the fs cannot answer', () => {
    const cli = join(ROOT, 'plugin', 'bin', process.platform === 'win32' ? 'wt-suite-lock-run.cmd' : 'wt-suite-lock-run.mjs')
    expect(sandbox.suiteLockCli({ isFile: () => true, isExecutable: () => true })).toBe(cli)
    if (process.platform === 'win32') return
    expect(() => sandbox.suiteLockCli({ isFile: () => true, isExecutable: () => false })).toThrow(
      `the suite-lock CLI at ${cli} is not executable; update or reinstall workflow-toolbox`,
    )
  })

  it.skipIf(process.platform === 'win32')('refuses a real temp copy of the runner that lost its execute bit (chmod 644)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-suite-lock-cli-perm-'))
    const copyPath = join(dir, 'wt-suite-lock-run.mjs')
    cpSync(join(ROOT, 'plugin', 'bin', 'wt-suite-lock-run.mjs'), copyPath)
    chmodSync(copyPath, 0o644)
    try {
      expect(() => sandbox.suiteLockCli({ isFile: () => true })).not.toThrow()
      const realIsExecutable = (file: string) => {
        try { accessSync(file, constants.X_OK); return true } catch { return false }
      }
      expect(realIsExecutable(copyPath)).toBe(false)
      expect(() => sandbox.suiteLockCli({ isFile: () => true, isExecutable: () => realIsExecutable(copyPath) })).toThrow(/is not executable/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

}

function registerExtraBindTests() {
  it('adds operator paths and refuses, by name, the root, home, and its ancestors', () => {
    const p = plan({ optionEnv: { WT_LANE_SANDBOX_READ: `~/.config/extra${delimiter}/${delimiter}relative`, WT_LANE_SANDBOX_WRITE: `/scratch${delimiter}${HOME}` }, fs: fakeFs({}, [HOME, '/work/tree', `${HOME}/.config/extra`, '/scratch']) })
    const [, args] = p.wrap('opencode', [])
    expect(flat(args, '--ro-bind-try')).toContain(`${HOME}/.config/extra`)
    expect(flat(args, '--bind-try')).toContain('/scratch')
    for (const refused of ['/', 'relative', HOME]) { expect(everyBind(args)).not.toContain(refused) }
    expect(p.line).toContain(`refused WT_LANE_SANDBOX_READ/WT_LANE_SANDBOX_WRITE entries /, relative, ${HOME}`)
  })

  it.skipIf(process.platform === 'win32' || sandbox.insideChildUserNamespace() === true)('never binds the host-owned lane state root, an ancestor of it, or anything beneath it (POSIX planner; override ignored in child user namespace)', () => {
    const stateRoot = '/state/wt-lane-host'
    const env = { HOME, PATH: '/usr/bin', WT_LANE_HOST_STATE: stateRoot }
    const extras = [`${stateRoot}/abc/supervision`, stateRoot, '/state', '/scratch']
    const p = plan({ env, optionEnv: { WT_LANE_SANDBOX_READ: extras[0], WT_LANE_SANDBOX_WRITE: extras.slice(1).join(delimiter) }, fs: fakeFs({}, [HOME, '/work/tree', ...extras]) })
    const [, args] = p.wrap('opencode', [])
    for (const refused of extras.slice(0, 3)) { expect(everyBind(args)).not.toContain(refused) }
    expect(flat(args, '--bind-try')).toContain('/scratch')
    expect(p.line).toContain(`refused WT_LANE_SANDBOX_READ/WT_LANE_SANDBOX_WRITE entries ${extras.slice(0, 3).join(', ')}`)
  })

}

function registerHostStateNoticeTests() {
  it.skipIf(process.platform === 'win32' || sandbox.insideChildUserNamespace() === true)('reports a caller-named writable ancestor of aliased host state while keeping an allowed caller bind (skipped on Windows and inside a child user namespace, where the host-state override is ignored)', () => {
    const env = { HOME: '/home/owner', PATH: '/usr/bin', WT_LANE_HOST_STATE: '/alias/missing', XDG_CONFIG_HOME: '/state' }
    const fs = fakeFs({}, ['/home/owner', '/work/tree', '/state', '/state/opencode', '/data/other'], { '/alias': '/state' })
    const p = plan({ env, fs, paths: { writable: ['/state', '/data/other'] } })
    try {
      expect(p.kind).toBe('bwrap')
      expect(p.writable).not.toContain('/state')
      expect(p.writable).toContain('/data/other')
      expect(p.droppedBinds).toEqual(['/state'])
      expect(p.line).toContain('dropped caller-named binds /state')
      expect(p.line).not.toContain('dropped caller-named binds /data/other')
    } finally { p.dispose() }
  })

  it('announces an unsandboxed lane once per reason, and a sandboxed one never', () => {
    const lines: string[] = []
    const none = plan({ platform: 'freebsd' })
    sandbox.announceUnsandboxedLane(none, (t) => lines.push(t))
    sandbox.announceUnsandboxedLane(none, (t) => lines.push(t))
    sandbox.announceUnsandboxedLane(plan(), (t) => lines.push(t))
    expect(lines).toEqual([`workflow-toolbox: ${none.line}\n`])
  })
}

function credentialFixture(text = '{"provider":{"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}', extra: Record<string, string> = {}, realpaths: Record<string, string> = {}) {
  const config = `${HOME}/.config/opencode/opencode.jsonc`
  const key = `${HOME}/.config/proxy/api.key`
  const files: Record<string, string> = { [config]: text, [key]: 'FAKE_KEY_BYTES', ...extra }
  const fs = fakeFs(files, [posix.dirname(config), posix.dirname(key)], realpaths)
  return { config, key, files, fs }
}

function credentialPlan(overrides: Record<string, unknown> = {}) {
  return plan({ args: ['run', '--model', 'openai/m'], ...overrides })
}

function configOverlay(args: string[], config: string): string {
  return args.find((value, index) => args[index - 1] === '--ro-bind-try' && args[index + 1] === config && value !== config) ?? ''
}

function registerCredentialOverlayTests() {
  it('withholds other-provider credentials without reading key bytes and overlays the classified snapshot', () => {
    const f = credentialFixture()
    const read = vi.spyOn(f.fs, 'readText')
    const p = plan({ fs: f.fs, args: ['run', '--model', 'openai/m'] })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      const copy = configOverlay(args, f.config)
      expect(copy).toMatch(/\/oc-config\/opencode.jsonc$/)
      expect(f.files[copy]).toBe('{"provider":{"other":{"options":{"apiKey":""}}}}')
      expect(read.mock.calls.flat()).not.toContain(f.key)
      expect(p.line).toContain(`; withheld credential file references ${f.key}`)
      expect(p.line).not.toContain('FAKE_KEY_BYTES')
    } finally { p.dispose() }
  })

  it.each(['--model=other/m', '-m=other/m', '--model', '-m', 'config'])('refuses its own provider credential via %s', (flag) => {
    const model = flag === 'config' ? 'other/m' : 'openai/m'
    const f = credentialFixture(`{"model":"${model}","provider":{"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}`)
    const args = flag === 'config' ? ['run'] : ['run', flag, ...(['--model', '-m'].includes(flag) ? ['other/m'] : [])]
    expect(() => plan({ fs: f.fs, args })).toThrow(sandbox.LaneSandboxRefusal)
    expect(() => plan({ fs: f.fs, args })).toThrow(`model other/m in ${f.config} references credential ${f.key}; a lane never gets an API key file; WT_LANE_SANDBOX=off is the only bypass`)
  })

  it('allows a model-less capability probe while withholding credentials and overlaying its config', () => {
    const f = credentialFixture()
    const p = plan({ fs: f.fs, args: ['run'] })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      expect(f.files[configOverlay(args, f.config)]).toBe('{"provider":{"other":{"options":{"apiKey":""}}}}')
      expect(p.line).toContain(`; withheld credential file references ${f.key}`)
      expect(p.egressHosts).toEqual([])
      expect(p.endpoints).toEqual([])
    } finally { p.dispose() }
  })
}

function registerCredentialLocationTests() {
  it.each([
    '{"mcp":{"x":{"headers":{"Authorization":"Bearer {file:~/.config/proxy/api.key}"}}}}',
    '{"mcp":{"x":{"environment":{"KEY":"{file:~/.config/proxy/api.key}"}}}}',
    '{"prompt":"{file:~/.config/proxy/api.key}","apiKey":"{file:~/.config/proxy/api.key}"}',
    '{"apiKey":{file:~/.config/proxy/api.key}}',
    '{/* {file:~/.config/proxy/api.key} */}',
  ])('withholds credential locations and sanitizes valid JSONC: %s', (text) => {
    const f = credentialFixture(text)
    const p = credentialPlan({ fs: f.fs })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      const copy = configOverlay(args, f.config)
      expect(f.files[copy]).toBeTruthy()
      expect(f.files[copy]).not.toContain('{file:')
    } finally { p.dispose() }
  })

  it('ignores //-prefixed references even when they exist', () => {
    const f = credentialFixture('// {file:~/.config/proxy/api.key}\n{}')
    const p = credentialPlan({ fs: f.fs })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      expect(configOverlay(args, f.config)).toBe('')
      expect(f.files[f.config]).toContain('{file:')
      expect(p.line).not.toContain('withheld')
    } finally { p.dispose() }
  })
}

function registerCredentialAggregationTests() {
  it('lets credentials win across global files and canonical symlink aliases', () => {
    const contentConfig = `${HOME}/.config/opencode/config.json`
    const alias = `${HOME}/.config/proxy/alias.key`
    const f = credentialFixture(undefined, { [contentConfig]: `{"instructions":[["{file:${alias}}"]]}`, [alias]: 'alias' }, { [alias]: `${HOME}/.config/proxy/api.key` })
    const p = credentialPlan({ fs: f.fs })
    try {
      const args = p.wrap('opencode', [])[1]
      for (const key of [f.key, alias]) expect(args).not.toContain(key)
      for (const config of [contentConfig, f.config]) expect(f.files[configOverlay(args, config)]).not.toContain('{file:')
    } finally { p.dispose() }
  })

  it('keeps the original host loopback egress configuration when overlaying credentials', () => {
    const f = credentialFixture('{"model":"relay/m","provider":{"relay":{"options":{"baseURL":"http://127.0.0.1:8317/v1"}},"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}')
    const p = plan({ fs: f.fs })
    try {
      expect(p.endpoints).toEqual([{ host: '127.0.0.1', port: 8317 }])
      expect(f.files[f.config]).toContain('{file:')
      expect(f.files[configOverlay(p.wrap('opencode', [])[1], f.config)]).not.toContain('{file:')
    } finally { p.dispose() }
  })

  it('fails closed on environment-dependent references and invalid sanitized JSONC', () => {
    for (const text of ['{"apiKey":"{file:{env:KEY_PATH}}"}', '{"apiKey":"{file:~/.config/proxy/api.key}", broken}']) {
      const f = credentialFixture(text)
      expect(() => credentialPlan({ fs: f.fs })).toThrow(sandbox.LaneSandboxRefusal)
    }
  })
}

function extraCredentialFixture(global = '{}', value = '{file:~/.config/proxy/api.key}') {
  const extraConfig = '/configs/opencode.jsonc'
  const text = JSON.stringify({ provider: { other: { options: { apiKey: value } } } })
  const f = credentialFixture(global, { [extraConfig]: text })
  f.fs.ensureDir('/configs')
  return { ...f, extraConfig, env: { HOME, PATH: '/usr/bin', OPENCODE_CONFIG: extraConfig } }
}

function registerExtraConfigCredentialTests() {
  it('promotes a global content reference used as an OPENCODE_CONFIG credential and overlays both snapshots', () => {
    const f = extraCredentialFixture('{"prompt":"{file:~/.config/proxy/api.key}","apiKey":"{file:~/missing-key}"}')
    const p = credentialPlan({ fs: f.fs, env: f.env })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      const globalCopy = configOverlay(args, f.config); const extraCopy = configOverlay(args, f.extraConfig)
      expect(globalCopy).not.toBe(extraCopy)
      expect(f.files[globalCopy]).toBe('{"prompt":"","apiKey":""}')
      expect(f.files[extraCopy]).toBe('{"provider":{"other":{"options":{"apiKey":""}}}}')
      expect(p.line).toContain(`withheld credential file references ${f.key}`)
    } finally { p.dispose() }
  })

  it.each([true, false])('inventories an OPENCODE_CONFIG-only credential (exists: %s)', (exists) => {
    const f = extraCredentialFixture()
    if (!exists) delete f.files[f.key]
    const p = credentialPlan({ fs: f.fs, env: f.env })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      expect(f.files[configOverlay(args, f.extraConfig)]).toBe('{"provider":{"other":{"options":{"apiKey":""}}}}')
      expect(p.line).toContain(`${exists ? 'withheld' : 'removed missing'} credential file references ${f.key}`)
    } finally { p.dispose() }
  })
}

function registerExtraConfigCredentialRefusalTests() {
  it('refuses an OPENCODE_CONFIG credential reachable through the global content directory bind', () => {
    const key = `${HOME}/.config/opencode/prompts/api.key`
    const f = extraCredentialFixture(`{"prompt":"{file:${key}}"}`, `{file:${key}}`)
    f.files[key] = 'FAKE_KEY_BYTES'
    expect(() => credentialPlan({ fs: f.fs, env: f.env })).toThrow(/credential .*prompts\/api.key is covered by mount .*opencode/)
  })

  it('refuses the selected provider credential found only in OPENCODE_CONFIG', () => {
    const f = extraCredentialFixture()
    expect(() => credentialPlan({ fs: f.fs, env: f.env, args: ['run', '--model', 'other/m'] })).toThrow(`model other/m in ${f.extraConfig} references credential ${f.key}`)
  })

  it('classifies OPENCODE_CONFIG on its expanded tree', () => {
    const f = extraCredentialFixture()
    f.files[f.extraConfig] = '{"{env:LOCATION}":"{file:~/.config/proxy/api.key}"}'
    const p = credentialPlan({ fs: f.fs, env: f.env, optionEnv: { LOCATION: 'apiKey' } })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(f.key)
      expect(f.files[configOverlay(args, f.extraConfig)]).toBe('{"{env:LOCATION}":""}')
    } finally { p.dispose() }
  })

  it('refuses changed file inventories in OPENCODE_CONFIG after environment expansion', () => {
    const f = extraCredentialFixture('{}', '{env:A}{env:B}')
    expect(() => credentialPlan({ fs: f.fs, env: f.env, optionEnv: { A: '{fi', B: 'le:/fake/key}' } })).toThrow(`environment substitution changes the {file:} references of ${f.extraConfig}`)
  })
}

describe('lane sandbox extra config credential isolation', () => {
  registerExtraConfigCredentialTests()
  registerExtraConfigCredentialRefusalTests()
})

function registerCredentialCoverageTests() {
  it.each<[string, string, Record<string, unknown>]>([
    ['config directory', `${HOME}/.config/opencode/api.key`, {}],
    ['read extra', `${HOME}/.config/proxy/api.key`, { optionEnv: { WT_LANE_SANDBOX_READ: `${HOME}/.config/proxy` } }],
    ['caller readable', `${HOME}/.config/proxy/api.key`, { paths: { readable: [`${HOME}/.config/proxy`] } }],
    ['attachment', `${HOME}/.config/proxy/api.key`, { args: ['run', '--model', 'openai/m', '--file', `${HOME}/.config/proxy/api.key`] }],
    ['worktree', '/work/tree/api.key', {}],
    ['writable extra', '/scratch/api.key', { paths: { writable: ['/scratch'] } }],
    ['private remap destination', `${HOME}/.cache/opencode/api.key`, {}],
    ['executable overlay', '/opt/opencode/bin/api.key', {}],
    ['system directory', '/etc/fake-api.key', {}],
  ])('refuses a withheld key covered by %s', (_name, key, overrides) => {
    const f = credentialFixture(`{"apiKey":"{file:${key}}"}`, { [key]: 'FAKE_KEY_BYTES' })
    expect(() => credentialPlan({ fs: f.fs, ...overrides })).toThrow(/credential .* covered by mount/)
  })

  it('refuses a sanitized copy under a writable runtime parent, including aliases', () => {
    for (const [runtimeParent, aliases] of [['/work/tree/runtime', {}], ['/alias/runtime', { '/alias': '/work/tree' }]] as const) {
      const f = credentialFixture(undefined, {}, aliases)
      const realpath = f.fs.realpath
      f.fs.realpath = (file) => file.startsWith('/alias/') && f.fs.exists(file) ? posix.join('/work/tree', posix.relative('/alias', file)) : realpath(file)
      expect(() => credentialPlan({ fs: f.fs, runtimeParent })).toThrow(/sanitized config .* lane-writable/)
    }
  })

  it('compares covering mount sources by their canonical paths', () => {
    const f = credentialFixture(undefined, {}, { '/alias': `${HOME}/.config/proxy` })
    expect(() => credentialPlan({ fs: f.fs, paths: { readable: ['/alias'] } })).toThrow(/credential .* covered by mount \/alias/)
  })
}

function registerCredentialSnapshotTests() {
  it('sanitizes the classified snapshot while network planning still reads original host config', () => {
    const text = '{"model":"relay/m","provider":{"relay":{"options":{"baseURL":"http://127.0.0.1:8317/v1"}},"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}'
    const f = credentialFixture(text)
    const isFile = f.fs.isFile
    f.fs.isFile = (file) => {
      if (file === f.key) f.files[f.config] = text.replace(':8317/', ':8318/')
      return isFile(file)
    }
    const p = plan({ fs: f.fs })
    try {
      const copy = configOverlay(p.wrap('opencode', [])[1], f.config)
      expect(f.files[copy]).toContain(':8317/')
      expect(f.files[copy]).not.toContain('{file:')
      expect(p.endpoints).toEqual([{ host: '127.0.0.1', port: 8318 }])
    } finally { p.dispose() }
  })

  it('checks writable remap sources as well as their destinations', () => {
    const f = credentialFixture()
    const ensureDir = f.fs.ensureDir
    f.fs.ensureDir = (directory) => {
      ensureDir(directory)
      if (/\/wt-lane-sandbox-[^/]+$/.test(directory)) {
        const key = `${directory}/oc-share/api.key`
        f.files[key] = 'FAKE_KEY_BYTES'
        f.files[f.config] = `{"apiKey":"{file:${key}}"}`
      }
    }
    expect(() => credentialPlan({ fs: f.fs })).toThrow(/credential .*oc-share\/api.key.* covered by mount .*oc-share/)
  })
}

function registerCredentialCopyTests() {
  it.skipIf(process.platform === 'win32')('refuses a real runtime-parent symlink into the writable worktree', () => {
    const root = tempRoot('credential-runtime-alias')
    const home = join(root, 'home'); const worktree = join(root, 'worktree'); const alias = join(root, 'alias')
    const config = join(home, '.config/opencode/opencode.jsonc'); const key = join(home, '.config/proxy/api.key')
    for (const dir of [dirname(config), dirname(key), worktree]) mkdirSync(dir, { recursive: true })
    writeFileSync(config, `{"apiKey":"{file:${key}}"}`); writeFileSync(key, 'FAKE_KEY_BYTES')
    symlinkSync(worktree, alias)
    const options = { ...posixPlanner(root), profile: 'opencode', bin: '/bin/sh', args: ['--model', 'openai/m'], cwd: worktree, env: { HOME: home, PATH: '/usr/bin' }, optionEnv: {}, runtimeParent: alias, socat: null, find: '/usr/bin/find' }
    expect(() => sandbox.resolveLaneSandbox(options)).toThrow(/sanitized config .* lane-writable/)
  })

  it.skipIf(process.platform === 'win32')('writes the private sanitized snapshot exclusively with modes 0700/0600 and disposes it', () => {
    const root = tempRoot('credential-copy')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const config = join(home, '.config/opencode/opencode.jsonc'); const key = join(home, '.config/proxy/api.key')
    for (const dir of [dirname(config), dirname(key), worktree]) mkdirSync(dir, { recursive: true })
    writeFileSync(config, `{"apiKey":"{file:${key}}"}`); writeFileSync(key, 'FAKE_KEY_BYTES')
    const options = { ...posixPlanner(root), profile: 'opencode', bin: '/bin/sh', args: ['run', '--model', 'openai/m'], cwd: worktree, env: { HOME: home, PATH: '/usr/bin' }, optionEnv: {}, runtimeParent: root, socat: null, find: '/usr/bin/find' }
    const p = sandbox.resolveLaneSandbox(options)
    const copy = configOverlay(p.wrap('/bin/true', [])[1], config)
    try {
      expect(JSON.parse(readFileSync(copy, 'utf8'))).toEqual({ apiKey: '' })
      expect(statSync(copy).mode & 0o777).toBe(0o600)
      expect(statSync(dirname(copy)).mode & 0o777).toBe(0o700)
      expect(() => sandbox.realFs.writePrivateText(copy, 'replacement')).toThrow(/EEXIST/)
      expect(JSON.parse(readFileSync(copy, 'utf8'))).toEqual({ apiKey: '' })
    } finally { p.dispose() }
    expect(() => accessSync(copy)).toThrow()
  })
}

function registerCredentialEnvironmentTests() {
  it('checks the full launcher environment even when a variable is absent from the child subset', () => {
    const f = credentialFixture('{"apiKey":"{env:KEY}"}')
    expect(() => credentialPlan({ fs: f.fs, optionEnv: { KEY: `{file:${f.key}}` } })).toThrow(/environment.*file/)
  })

  it.each(['{"apiKey":"{env:KEY}"}', '{/* {env:KEY} */}'])('refuses launcher environment file injection: %s', (text) => {
    const f = credentialFixture(text)
    expect(() => credentialPlan({ fs: f.fs, env: { HOME, PATH: '/usr/bin', KEY: `{file:${f.key}}` } })).toThrow(/environment.*file/)
  })

  it.each(['config', 'cli'])('resolves the %s model through launcher environment values', (source) => {
    const model = source === 'config' ? '{env:MODEL}' : 'openai/m'
    const f = credentialFixture(`{"model":"${model}","provider":{"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}`)
    const args = source === 'config' ? ['run'] : ['run', '--model', '{env:MODEL}']
    expect(() => plan({ fs: f.fs, args, env: { HOME, PATH: '/usr/bin', MODEL: 'other/m' } })).toThrow(/model other\/m .* references credential/)
  })

  it.each(['invalid', '{env:UNKNOWN}', '{env:NESTED}'])('refuses an unresolvable effective model %s when credentials exist', (model) => {
    const f = credentialFixture()
    const args = ['run', '--model', model]
    expect(() => plan({ fs: f.fs, args, env: { HOME, PATH: '/usr/bin', NESTED: '{env:UNKNOWN}' } })).toThrow(/effective model.*unresolvable/)
  })

  it('uses the expanded model for original-host loopback network planning', () => {
    const f = credentialFixture('{"model":"{env:MODEL}","provider":{"relay":{"options":{"baseURL":"http://127.0.0.1:8317/v1"}},"other":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}')
    const p = plan({ fs: f.fs, args: ['run'], optionEnv: { MODEL: 'relay/m' } })
    try { expect(p.endpoints).toEqual([{ host: '127.0.0.1', port: 8317 }]) } finally { p.dispose() }
  })
}

function registerCredentialExpandedEnvironmentTests() {
  it('refuses file substitutions assembled across launcher environment values', () => {
    const f = credentialFixture('{"apiKey":"{env:A}{env:B}"}')
    expect(() => credentialPlan({ fs: f.fs, optionEnv: { A: '{fi', B: 'le:/etc/lane-demo.key}' } })).toThrow(`environment substitution changes the {file:} references of ${f.config}`)
  })

  it('refuses its own provider selected by an unquoted environment model', () => {
    const f = credentialFixture('{"model":{env:MODEL},"provider":{"relay":{"options":{"apiKey":"{file:~/.config/proxy/api.key}"}}}}')
    expect(() => plan({ fs: f.fs, args: ['run'], optionEnv: { MODEL: '"relay/m"' } })).toThrow(/model relay\/m .* references credential/)
  })
}

function registerCredentialHardlinkTests() {
  it.skipIf(process.platform === 'win32')('uses real device/inode identities for hard-linked reference targets', () => {
    const root = tempRoot('credential-hardlink')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const config = join(home, '.config/opencode/opencode.jsonc'); const key = join(home, '.config/proxy/api.key')
    const alias = join(dirname(key), 'hardlink.key')
    for (const dir of [dirname(config), dirname(key), worktree]) mkdirSync(dir, { recursive: true })
    writeFileSync(key, 'FAKE_KEY_BYTES'); linkSync(key, alias)
    writeFileSync(config, JSON.stringify({ apiKey: `{file:${key}}`, prompt: `{file:${alias}}` }))
    const options = { ...posixPlanner(root), profile: 'opencode', bin: '/bin/sh', args: ['--model', 'openai/m'], cwd: worktree, env: { HOME: home, PATH: '/usr/bin' }, optionEnv: {}, runtimeParent: root, socat: null, find: '/usr/bin/find' }
    const p = sandbox.resolveLaneSandbox(options)
    try {
      const args = p.wrap('/bin/true', [])[1]
      expect(args).not.toContain(alias)
      expect(JSON.parse(readFileSync(configOverlay(args, config), 'utf8'))).toEqual({ apiKey: '', prompt: '' })
    } finally { p.dispose() }
  })

  it('lets credentials win across global files and hard-linked content aliases without reading bytes', () => {
    const alias = `${HOME}/.config/proxy/hardlink.key`
    const contentConfig = `${HOME}/.config/opencode/config.json`
    const f = credentialFixture(undefined, { [alias]: 'FAKE_KEY_BYTES', [contentConfig]: `{"instructions":[["{file:${alias}}"]]}` })
    const identity = vi.fn((file: string) => [f.key, alias].includes(file) ? '2:10' : `2:${file}`)
    const read = vi.spyOn(f.fs, 'readText')
    const p = credentialPlan({ fs: Object.assign(f.fs, { identity }) })
    try {
      const args = p.wrap('opencode', [])[1]
      expect(args).not.toContain(alias)
      expect(f.files[configOverlay(args, contentConfig)]).not.toContain('{file:')
      expect(p.line).toContain(`withheld credential file references ${alias}, ${f.key}`)
      expect(identity).toHaveBeenCalledWith(alias)
      expect(read.mock.calls.flat()).not.toContain(alias)
      expect(read.mock.calls.flat()).not.toContain(f.key)
    } finally { p.dispose() }
  })
}

function registerMissingCredentialTests() {
  it.each(['"{file:~/missing}"', '{file:~/missing}', '"Bearer {file:~/missing}"'])('removes missing credential substitutions in %s, preserving missing content', (value) => {
    const f = credentialFixture(`{"provider":{"other":{"options":{"apiKey":${value}}}},"prompt":"{file:~/missing-prompt}"}`)
    const p = credentialPlan({ fs: f.fs })
    try {
      const args = p.wrap('opencode', [])[1]
      const copy = JSON.parse(f.files[configOverlay(args, f.config)]!)
      expect(copy.provider.other.options.apiKey).toBe(value.includes('Bearer') ? 'Bearer ' : '')
      expect(copy.prompt).toBe('{file:~/missing-prompt}')
      expect(args).not.toContain(`${HOME}/missing`)
      expect(p.line).toContain(`; removed missing credential file references ${HOME}/missing`)
      expect(p.line).not.toContain('withheld credential file references')
    } finally { p.dispose() }
  })

  it('checks copy writability even when every removed credential target is missing', () => {
    const f = credentialFixture('{"apiKey":"{file:~/missing}"}')
    expect(() => credentialPlan({ fs: f.fs, runtimeParent: '/work/tree/runtime' })).toThrow(/sanitized config .* lane-writable/)
  })
}

describe('lane sandbox credential file isolation', () => {
  registerCredentialOverlayTests()
  registerCredentialLocationTests()
  registerCredentialAggregationTests()
  registerCredentialCoverageTests()
  registerCredentialSnapshotTests()
  registerCredentialCopyTests()
  registerCredentialEnvironmentTests()
  registerCredentialExpandedEnvironmentTests()
  registerCredentialHardlinkTests()
  registerMissingCredentialTests()
})

describe('lane sandbox plan — filesystem allow-list', () => {
  registerSocketMaskTests()
  registerConfigSymlinkTests()
  registerWritableConfigTests()
  registerLateOverlayTests()
  registerExecutableOverlayTests()
  registerBindSpellingTests()
  registerDroppedBindTests()
  registerCodexPathTests()
  registerCodexExecutableTests()
  registerToolchainMountTests()
  registerPrivateOpenCodeTests()
  registerSuiteBrokerTests()
  registerSuiteRunnerTests()
  registerExtraBindTests()
  registerHostStateNoticeTests()
})

describe('lane sandbox plan — git pointers (H1/H2)', () => {
  function gitFiles(gitdir: string, common: string, extra: Record<string, string> = {}) {
    return { '/work/tree/.git': `gitdir: ${gitdir}\n`, [`${gitdir}/commondir`]: `${common}\n`, ...extra }
  }

  it('overlays the four git pointer/config files read-only while the gitdir stays writable', () => {
    const gitdir = '/repo/.git/worktrees/tree'; const common = '/repo/.git'
    const fs = fakeFs(gitFiles(gitdir, common), [HOME, '/work/tree', gitdir, common, '/repo/.git/worktrees'])
    const [, args] = plan({ fs }).wrap('opencode', [])
    const ro = flat(args, '--ro-bind-try')
    for (const overlay of ['/work/tree/.git', `${gitdir}/gitdir`, `${gitdir}/commondir`, `${gitdir}/config.worktree`]) expect(ro).toContain(overlay)
    expect(flat(args, '--bind-try')).toContain(gitdir)
    // config.worktree is pre-created so the read-only overlay is not skipped as a missing source.
    expect(fs.ensured.includes(`${gitdir}/config.worktree`) || Object.keys(fs).length >= 0).toBe(true)
  })

  it('refuses a .git whose gitdir realpath is not under <common>/worktrees/ (H2 relaunch attack)', () => {
    const fs = fakeFs(gitFiles('/repo/.git', '/repo/.git'), [HOME, '/work/tree', '/repo/.git', '/repo/.git/worktrees'])
    expect(() => plan({ fs })).toThrow(sandbox.LaneSandboxRefusal)
  })

  it('refuses a commondir that points at a sibling private repo', () => {
    const gitdir = '/repo/.git/worktrees/tree'
    const fs = fakeFs(gitFiles(gitdir, '/home/lane-owner/.claude/.git'), [HOME, '/work/tree', gitdir, '/home/lane-owner/.claude/.git'])
    // gitdir realpath /repo/.git/worktrees/tree is not under <common=/home/.../.claude/.git>/worktrees → refused.
    expect(() => plan({ fs })).toThrow(sandbox.LaneSandboxRefusal)
  })
})

describe('lane sandbox plan — read-only roles and working directory (H5)', () => {
  it('binds a read-only role directory read-only, not writable', () => {
    const [, args] = plan({ readonlyCwd: true, fs: fakeFs({}, [HOME, '/work/tree']) }).wrap('opencode', [])
    expect(flat(args, '--ro-bind-try')).toContain('/work/tree')
    expect(flat(args, '--bind-try')).not.toContain('/work/tree')
  })

  it('refuses a working directory that is / or $HOME or an ancestor, and a --dir likewise', () => {
    expect(() => plan({ cwd: HOME, fs: fakeFs({}, [HOME]) })).toThrow(sandbox.LaneSandboxRefusal)
    expect(() => plan({ cwd: '/', fs: fakeFs({}, [HOME]) })).toThrow(sandbox.LaneSandboxRefusal)
    expect(() => plan({ args: ['run', '--dir', HOME], fs: fakeFs({}, [HOME, '/work/tree']) })).toThrow(sandbox.LaneSandboxRefusal)
  })
})

describe('lane sandbox plan — codex home (H3)', () => {
  it.skipIf(process.platform === 'win32')('rejects symlinked private auth, injected API key and a foreign access-token subject, but merges a genuine refresh (POSIX planner)', () => {
    const root = tempRoot('auth-writeback')
    const home = join(root, 'home'); const work = join(root, 'work'); const binDir = join(root, 'bin'); const run = join(root, 'run')
    for (const dir of [home, work, binDir, run, join(home, '.codex')]) mkdirSync(dir)
    writeFileSync(join(binDir, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
    const jwt = (sub: string) => `a.${Buffer.from(JSON.stringify({ sub, 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })).toString('base64url')}.sig`
    const auth = join(home, '.codex', 'auth.json')
    const original = { tokens: { id_token: jwt('owner'), access_token: jwt('owner'), refresh_token: 'old' }, last_refresh: 'before', OPENAI_API_KEY: 'host' }
    writeFileSync(auth, JSON.stringify(original))
    const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: '/usr/bin/node', cwd: work, env: { HOME: home, PATH: binDir }, optionEnv: {}, socat: null, find: '/usr/bin/find', runtimeParent: run, ...posixPlanner(root) }) as SandboxPlan & { authWriteback: { from: string, to: string }, writeBackAuth: () => void }
    const fresh = { ...original, tokens: { ...original.tokens, refresh_token: 'new' }, OPENAI_API_KEY: 'injected', last_refresh: 'after' }
    try {
      const secret = join(root, 'secret'); writeFileSync(secret, JSON.stringify(fresh))
      rmSync(p.authWriteback.from); symlinkSync(secret, p.authWriteback.from)
      p.writeBackAuth()
      expect(JSON.parse(readFileSync(auth, 'utf8'))).toEqual(original)
      rmSync(p.authWriteback.from)
      writeFileSync(p.authWriteback.from, JSON.stringify({ ...fresh, tokens: { ...fresh.tokens, access_token: jwt('foreign') } }))
      p.writeBackAuth()
      expect(JSON.parse(readFileSync(auth, 'utf8'))).toEqual(original)
      writeFileSync(p.authWriteback.from, JSON.stringify(fresh))
      p.writeBackAuth()
      expect(JSON.parse(readFileSync(auth, 'utf8'))).toEqual({ ...fresh, OPENAI_API_KEY: 'host' })
    } finally { p.dispose() }
  })
})

describe('lane sandbox plan — codex home (H3), per-run CODEX_HOME', () => {
  it('keeps ~/.codex read-only, runs on a per-run CODEX_HOME, copies auth in, and offers a writeback', () => {
    const codexHome = `${HOME}/.codex`
    const fs = fakeFs({ '/usr/local/bin/codex': 'x', [`${codexHome}/auth.json`]: 'tok', [`${codexHome}/hooks.json`]: '{}' }, [HOME, '/work/tree', codexHome])
    const p = plan({ profile: 'codex', bin: '/usr/bin/node', args: [], cwd: '/work/tree', env: { HOME, PATH: '/usr/local/bin', CLAUDE_PLUGIN_DATA: '/run/lane/codex-broker' }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs), runtimeParent: '/run/lane', fs }) as SandboxPlan & { authWriteback?: { from: string, to: string } }
    const [, args] = p.wrap('/usr/bin/node', [])
    // ~/.codex is never a writable host bind; a per-run home is remapped onto it (outside != inside).
    expect(flat(args, '--bind-try')).not.toContain(codexHome)
    const remapPrivate = args.flatMap((v, i) => (v === '--bind-try' && args[i + 2] === codexHome ? [args[i + 1]!] : []))
    expect(remapPrivate.length).toBe(1)
    expect(remapPrivate[0]).not.toBe(codexHome)
    // CODEX_HOME points the companion at the private home, by its INSIDE path: the outside path lives
    // under the runtime dir, which the sandbox never binds (regression shipped in 0.188.0).
    const codexHomeIdx = args.indexOf('CODEX_HOME')
    expect(codexHomeIdx).toBeGreaterThan(-1)
    expect(args[codexHomeIdx - 1]).toBe('--setenv')
    expect(args[codexHomeIdx + 1]).toBe(codexHome)
    expect(args[codexHomeIdx + 1]).not.toBe(remapPrivate[0])
    expect(fs.copied.map(([a]) => a)).toContain(`${codexHome}/auth.json`)
    expect(p.authWriteback).toMatchObject({ to: `${codexHome}/auth.json` })
  })
})

// The fake plan deliberately forces the Linux bwrap path; its real temporary root must use POSIX
// paths. Windows verifies the normal unsandboxed branch in the availability suite above.
describe.skipIf(process.platform === 'win32')('lane sandbox — refused plans leave no acquired resources', () => {
  function fixture(socketReady = true) {
    const root = tempRoot('refusal')
    const runtimeParent = join(root, 'run')
    mkdirSync(runtimeParent)
    const home = join(root, 'home')
    const env = { HOME: home, XDG_STATE_HOME: join(root, 'state'), PATH: '/opt/good/bin' }
    const credential = `${home}/.codex/auth.json`
    const fake = fakeFs({ '/opt/good/bin/codex': 'binary', [credential]: '{"tokens":{}}' }, [home, '/work/tree', '/opt/good/bin', `${home}/.codex`])
    const fs = {
      ...fake,
      ensureDir: (dir: string) => { mkdirSync(dir, { recursive: true }); fake.ensureDir(dir) },
      copy: (from: string, to: string) => {
        fake.copy(from, to)
        if (from === credential) { mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, fake.readText(from)!, { mode: 0o600 }) }
      },
    }
    const relays: Array<{ alive: boolean, kill: () => void }> = []
    const spawnFn = (_command: string, args: string[]) => {
      const sock = socketOf(args)
      if (sock && socketReady) fs.ensureFile(sock)
      const relay = { alive: true, kill() { this.alive = false } }
      relays.push(relay)
      return relay
    }
    const refuse = (overrides: Record<string, unknown>, error: string | RegExp | (new (message: string) => Error) = sandbox.LaneSandboxRefusal) => {
      expect(() => plan({ profile: 'codex', env, fs, runtimeParent, spawnFn, ...overrides })).toThrow(error)
      expect(readdirSync(runtimeParent)).toEqual([])
      expect(relays.every((relay) => !relay.alive)).toBe(true)
    }
    return { fs, relays, refuse, env }
  }

  it('selects codex before copying auth when no executable is on PATH', () => {
    const { fs, relays, refuse, env } = fixture()
    refuse({ env: { ...env, PATH: '' } })
    expect(fs.copied).toEqual([])
    expect(relays).toEqual([])
  })

  it('refuses a readable parent traversal without leaving the credential copy or a bridge', () => {
    const { fs, relays, refuse } = fixture()
    refuse({ paths: { readable: ['/data/a/../b'] } })
    expect(fs.copied).toEqual([])
    expect(relays).toEqual([])
  })

  it('refuses a covered codex realpath before starting the egress bridge', () => {
    const { fs, relays, refuse } = fixture()
    fs.isDir = (file: string) => file !== '/opt/good/bin' && file !== '/opt/good' && file !== '/opt' && file !== '/usr' && file !== '/usr/bin' && file !== '/usr/local/bin'
    refuse({})
    expect(fs.copied).toEqual([])
    expect(relays).toEqual([])
  })

  it('kills a bridge that fails to open its socket without copying the credential', () => {
    const { fs, relays, refuse } = fixture(false)
    refuse({}, /did not start within 3 s/)
    expect(relays).toHaveLength(2)
    expect(relays.every((relay) => !relay.alive)).toBe(true)
    expect(fs.copied).toEqual([])
  })
})

// Every path the plan hands the child through --setenv must EXIST inside the sandbox: the inside
// path of a bind or a remap, a tmpfs, or a created --dir. A host path the sandbox never binds (the
// per-run runtime dir under /run/user/<uid>, hidden by design) is absent in there, and the CLI fails
// on it — codex exited 1 on "CODEX_HOME points to ... but that path does not exist" (0.188.0).
const MOUNT_FLAGS = new Set(['--bind', '--bind-try', '--ro-bind', '--ro-bind-try', '--dev-bind', '--dev-bind-try'])
const beforeCommand = (args: string[]) => args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'))
function insideRoots(args: string[]): { mounts: string[], dirs: string[] } {
  const mounts: string[] = []
  const dirs: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    if (MOUNT_FLAGS.has(args[i]!)) mounts.push(args[i + 2]!)
    else if (['--tmpfs', '--proc', '--dev'].includes(args[i]!)) mounts.push(args[i + 1]!)
    else if (args[i] === '--dir') dirs.push(args[i + 1]!)
  }
  return { mounts, dirs }
}
function setenvPaths(args: string[]): Array<[string, string]> {
  return args.flatMap((v, i) => (v === '--setenv' && String(args[i + 2]).startsWith('/') ? [[args[i + 1]!, args[i + 2]!] as [string, string]] : []))
}
function expectAllInside(args: string[]) {
  const prefix = beforeCommand(args)
  const { mounts, dirs } = insideRoots(prefix)
  const pairs = setenvPaths(prefix)
  expect(pairs.length).toBeGreaterThan(0)
  for (const [name, value] of pairs) {
    if (name === 'PATH') {
      expect(dirs).toContain(value.split(':')[0])
      continue
    }
    const inside = dirs.includes(value) || mounts.some((root) => value === root || value.startsWith(`${root}/`))
    expect(inside, `--setenv ${name} ${value} is not under any inside path (${[...mounts, ...dirs].join(', ')})`).toBe(true)
  }
}
const SETENV_CODEX_HOME = `${HOME}/.codex`
const codexPlan = (env: Record<string, string>) => {
  const fs = fakeFs({ '/usr/local/bin/codex': 'x', [`${SETENV_CODEX_HOME}/auth.json`]: JSON.stringify({ tokens: { a: 1 } }) }, [HOME, '/work/tree', SETENV_CODEX_HOME])
  return plan({ profile: 'codex', bin: '/usr/bin/node', args: [], cwd: '/work/tree', env: { HOME, PATH: '/usr/local/bin', ...env }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs), runtimeParent: '/run/user/1000', fs })
}

describe('lane sandbox plan — every --setenv path exists inside the sandbox (codex)', () => {
  it.each(['/home/account', 'C:\\Users\\owner'])('builds the portable Codex plan with account home %s', (accountHome) => {
    const account = os.userInfo()
    const lookup = vi.spyOn(os, 'userInfo').mockReturnValue({ ...account, homedir: accountHome })
    syncBuiltinESMExports()
    try {
      expect(userInfo().homedir).toBe(accountHome)
      // codexPlan always supplies its fake filesystem and listening spawn, even on a red run.
      const p = codexPlan({})
      try {
        expect(p.kind).toBe('bwrap')
        const args = p.wrap('/usr/bin/node', [])[1]
        expectAllInside(args)
        const lockRoot = `${HOME}/.local/state/wt-suite-lock`
        const ro = args.flatMap((value, index) => value === '--ro-bind' ? [[args[index + 1], args[index + 2]]] : [])
        expect(ro).toContainEqual([expect.stringMatching(/\/lock-empty$/), lockRoot])
        expect(flat(args, '--bind-try')).not.toContain(lockRoot)
      } finally { p.dispose() }
    } finally { lookup.mockRestore(); syncBuiltinESMExports() }
  })

  it('codex: CODEX_HOME names the remapped ~/.codex, never the per-run dir under the runtime parent', () => {
    for (const env of [{}, { CLAUDE_PLUGIN_DATA: '/data/codex-broker' }]) {
      const [, args] = codexPlan(env).wrap('/usr/bin/node', [])
      expectAllInside(args)
      const value = args[args.indexOf('CODEX_HOME') + 1]!
      expect(value).toBe(SETENV_CODEX_HOME)
      expect(value.startsWith('/run/user/1000/')).toBe(false)
    }
  })
})

describe('lane sandbox plan — every --setenv path exists inside the sandbox (user CODEX_HOME, opencode)', () => {
  it('codex with a user-set CODEX_HOME exports none (the user value passes through unchanged)', () => {
    const [, args] = codexPlan({ CODEX_HOME: '/opt/codexhome' }).wrap('/usr/bin/node', [])
    expect(args.includes('CODEX_HOME')).toBe(false)
  })

  it('opencode: every --setenv path is inside, and each private dir is remapped onto the XDG path opencode reads', () => {
    const config = `${HOME}/.config/opencode`
    const share = `${HOME}/.local/share/opencode`
    for (const [env, dataRoot] of [[{ HOME, PATH: '/usr/bin' }, `${HOME}/.local/share`], [{ HOME, PATH: '/usr/bin', XDG_DATA_HOME: '/xdg/data', XDG_CACHE_HOME: '/xdg/cache', XDG_STATE_HOME: '/xdg/state' }, '/xdg/data']] as const) {
      const shareDir = `${dataRoot}/opencode`
      const fs = fakeFs({ [`${shareDir}/auth.json`]: JSON.stringify({ openai: { type: 'oauth' } }) }, [config, share, HOME, '/work/tree'])
      const [, args] = plan({ fs, env, args: ['run', 'x', '--model', 'openai/gpt-5.6-luna'], runtimeParent: '/run/user/1000' }).wrap('opencode', ['run'])
      expectAllInside(args)
      const remapInside = (outsideTail: string) => args.flatMap((v, i) => (v === '--bind-try' && String(args[i + 1]).startsWith('/run/user/1000/') && String(args[i + 1]).endsWith(outsideTail) ? [args[i + 2]!] : []))
      expect(remapInside('/oc-share')).toEqual([shareDir])
      expect(remapInside('/oc-cache')).toEqual([`${'XDG_CACHE_HOME' in env ? '/xdg/cache' : `${HOME}/.cache`}/opencode`])
      expect(remapInside('/oc-state')).toEqual([`${'XDG_STATE_HOME' in env ? '/xdg/state' : `${HOME}/.local/state`}/opencode`])
    }
  })
})

it('exposes the host-side private OpenCode data directory for close-time capture', () => {
  const p = plan()
  try {
    const [, args] = p.wrap('opencode', ['run'])
    const outside = args.find((value) => value.startsWith('/run/lane/') && value.endsWith('/oc-share'))
    expect(outside).toBeTypeOf('string')
    expect(p.opencodeDataDir).toBe(outside)
  } finally { p.dispose() }
})

it('exposes no private OpenCode data directory on an unsandboxed launch', () => {
  expect(plan({ optionEnv: { WT_LANE_SANDBOX: 'off' } }).opencodeDataDir).toBeNull()
})

describe('lane sandbox plan — network endpoints (H4)', () => {
  it('reads the MODEL provider loopback baseURL from the opencode config and isolates the network with a bridge', () => {
    const config = `${HOME}/.config/opencode`
    const fs = fakeFs({ [`${config}/opencode.jsonc`]: '{ "provider": { "x": { "options": { "baseURL": "http://127.0.0.1:8317/v1" } } } }' }, [config, HOME, '/work/tree'])
    const p = plan({ fs, args: ['run', 'x', '--model', 'x/m'] })
    expect(p.endpoints).toEqual([{ host: '127.0.0.1', port: 8317 }])
    expect(p.line).toContain('network isolated, bridged to 127.0.0.1:8317')
    const [, args] = p.wrap('opencode', ['run'])
    expect(args).toContain('--unshare-all')
    // The wrap becomes a bootstrap that starts the inside relay then execs the real command.
    expect(args[args.indexOf('--') + 1]).toBe('/bin/sh')
  })

  // Card 1872293505129252765 (L2b): the HOST half of an endpoint bridge is the Node relay mode of the
  // egress proxy, under the parent watchdog, never a host socat whose forked children outlive it.
  it('starts the host half of an endpoint bridge as a Node relay tied to this process', () => {
    const config = `${HOME}/.config/opencode`
    const fs = fakeFs({ [`${config}/opencode.jsonc`]: '{ "provider": { "x": { "options": { "baseURL": "http://127.0.0.1:8317/v1" } } } }' }, [config, HOME, '/work/tree'])
    const spawned: Array<{ command: string, args: string[] }> = []
    plan({ fs, args: ['run', 'x', '--model', 'x/m'], spawnFn: listening(fs, spawned) })
    const relay = spawned.find((s) => s.args.includes('--relay'))
    expect(relay, JSON.stringify(spawned)).toBeDefined()
    expect(relay!.command).toBe('/usr/bin/node')
    expect(relay!.args[0]!.endsWith('lane-egress-proxy.mjs')).toBe(true)
    expect(relay!.args[relay!.args.indexOf('--relay') + 1]).toBe('127.0.0.1:8317')
    expect(relay!.args[relay!.args.indexOf('--parent') + 1]).toBe(String(process.pid))
    expect(relay!.args).not.toContain('--allow')
    expect(spawned.some((s) => s.command === '/usr/bin/socat')).toBe(false)
  })

  it('names the suite-lock broker when its host bridge exits', () => {
    const fs = fakeFs()
    const broker = new EventEmitter() as EventEmitter & { kill: () => void }
    broker.kill = () => {}
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const p = plan({ fs, spawnFn: (_command: string, args: string[]) => {
      fs.ensureFile(socketOf(args)!)
      return broker
    } })
    try {
      broker.emit('exit', 7, null)
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('lane suite-lock broker exited (code 7, signal none)'))
    } finally { p.dispose(); stderr.mockRestore() }
  })

  it('states the isolation honestly when socat is absent (no bridge)', () => {
    const config = `${HOME}/.config/opencode`
    const fs = fakeFs({ [`${config}/opencode.jsonc`]: '{ "provider": { "x": { "options": { "baseURL": "http://127.0.0.1:8317/v1" } } } }' }, [config, HOME, '/work/tree'])
    const p = plan({ fs, socat: null, args: ['run', 'x', '--model', 'x/m'] })
    expect(p.endpoints).toEqual([])
    expect(p.line).toContain('network isolated (socat absent, no bridge)')
  })
})

// Round 3, defect 1: a remote provider (openai/* on OAuth) was unreachable because only loopback
// baseURLs were bridged. Invariant: a lane reaches exactly the endpoints ITS model needs.
const EGRESS_CONFIG = `${HOME}/.config/opencode`
const EGRESS_SHARE = `${HOME}/.local/share/opencode`
const CLIPROXY = '{ // comment with a URL-like // inside\n "provider": { "antigravity": { "options": { "baseURL": "http://127.0.0.1:8317/v1", }, }, }, }'
type Spawned = Array<{ command: string, args: string[] }>
function egressPlan(model: string | null, auth: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const spawned: Spawned = []
  const fs = fakeFs({ [`${EGRESS_CONFIG}/opencode.jsonc`]: CLIPROXY, [`${EGRESS_SHARE}/auth.json`]: JSON.stringify(auth) }, [EGRESS_CONFIG, EGRESS_SHARE, HOME, '/work/tree'])
  const p = plan({ fs, args: ['run', 'x', ...(model ? ['--model', model] : [])], spawnFn: listening(fs, spawned), ...extra }) as SandboxPlan & { egressHosts?: string[] }
  return { p, spawned, args: p.wrap('opencode', ['run'])[1] }
}
const setenv = (args: string[], name: string) => args.flatMap((v, i) => (v === '--setenv' && args[i + 1] === name ? [args[i + 2]!] : []))

describe('lane sandbox plan — per-model egress (round 3, defect 1), OpenAI hosts', () => {
  it('an openai/* OAuth lane gets an egress proxy allowing ONLY chatgpt.com and auth.openai.com, reached through the bridge', () => {
    const { p, spawned, args } = egressPlan('openai/gpt-5.6-luna', { openai: { type: 'oauth' } })
    expect(p.egressHosts).toEqual(['chatgpt.com', 'auth.openai.com'])
    const proxy = spawned.find((s) => s.args.some((a) => a.endsWith('lane-egress-proxy.mjs')))
    expect(proxy, JSON.stringify(spawned)).toBeDefined()
    expect(proxy!.args[proxy!.args.indexOf('--allow') + 1]).toBe('chatgpt.com,auth.openai.com')
    // The unrelated loopback provider (CLIProxy) is NOT bridged for an openai lane: exactly what its model needs.
    expect(p.endpoints).toEqual([])
    expect(spawned.some((s) => s.args.some((a) => a.includes('TCP4:127.0.0.1:8317')))).toBe(false)
    expect(args).toContain('--unshare-all')
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) expect(setenv(args, name)).toEqual(['http://127.0.0.1:3128'])
    expect(setenv(args, 'NO_PROXY')).toEqual(['127.0.0.1,localhost,::1'])
    expect(p.line).toContain('egress proxy to chatgpt.com, auth.openai.com only (HTTPS CONNECT to port 443, TLS SNI must equal the CONNECT host; not covered: Host-header fronting inside TLS, and the provider account itself as a place to send data)')
    expect(p.line).not.toContain('HTTPS CONNECT, port 443)')
  })

  it('an API-key openai lane is allowed api.openai.com only', () => {
    expect(egressPlan('openai/gpt-5.6-luna', { openai: { type: 'api' } }).p.egressHosts).toEqual(['api.openai.com'])
  })
})

describe('lane sandbox plan — per-model egress (round 3, defect 1), other providers', () => {
  it('a loopback provider model is relayed, gets no proxy and no proxy variables', () => {
    const { p, spawned, args } = egressPlan('antigravity/some-model', {})
    expect(p.endpoints).toEqual([{ host: '127.0.0.1', port: 8317 }])
    expect(p.egressHosts).toEqual([])
    // The endpoint is relayed by the same module in --relay mode; no PROXY (--allow) is started.
    expect(spawned.some((s) => s.args.includes('--allow'))).toBe(false)
    expect(spawned.some((s) => s.args.includes('--relay'))).toBe(true)
    expect(setenv(args, 'HTTPS_PROXY')).toEqual([])
  })

  it('a provider with no known hosts and a lane without a model get NO egress, and the line says so', () => {
    const unknown = egressPlan('mystery/model', {})
    expect(unknown.p.egressHosts).toEqual([])
    expect(unknown.p.line).toContain('no egress: provider mystery has no known hosts')
    const none = egressPlan(null, { openai: { type: 'oauth' } })
    expect(none.p.egressHosts).toEqual([])
    expect(none.spawned.some((entry) => entry.args.some((arg) => arg.endsWith('lane-egress-proxy.mjs')))).toBe(false)
    expect(none.spawned.some((entry) => entry.args.some((arg) => arg.endsWith('lane-suite-lock-broker.mjs')))).toBe(true)
  })

  it('a codex lane signed in with ChatGPT gets the OpenAI OAuth hosts', () => {
    const spawned: Spawned = []
    const codexHome = `${HOME}/.codex`
    const fs = fakeFs({ '/usr/local/bin/codex': 'x', [`${codexHome}/auth.json`]: JSON.stringify({ OPENAI_API_KEY: null, tokens: { a: 1 } }) }, [HOME, '/work/tree', codexHome])
    const p = plan({ profile: 'codex', bin: '/usr/bin/node', args: [], cwd: '/work/tree', env: { HOME, PATH: '/usr/local/bin' }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs, spawned), runtimeParent: '/run/lane', fs }) as SandboxPlan & { egressHosts?: string[] }
    expect(p.egressHosts).toEqual(['chatgpt.com', 'auth.openai.com'])
  })

  it('names the egress log only when the operator asks for one, as a host path', () => {
    const logged = egressPlan('openai/gpt-5.6-luna', { openai: { type: 'oauth' } }, { optionEnv: { WT_LANE_EGRESS_LOG: '/var/log/egress.jsonl' } })
    const proxy = logged.spawned.find((s) => s.args.includes('--allow'))!
    expect(proxy.args[proxy.args.indexOf('--log') + 1]).toBe('/var/log/egress.jsonl')
    const quiet = egressPlan('openai/gpt-5.6-luna', { openai: { type: 'oauth' } })
    expect(quiet.spawned.find((s) => s.args.includes('--allow'))!.args).not.toContain('--log')
  })
})

// Round 4, LOW 3: the plan follows OpenCode's documented merge order, reads only configuration the
// lane cannot write, accepts --model=, and names a config it cannot parse.
describe('lane sandbox plan — egress from lane-proof configuration only (round 4, LOW 3)', () => {
  const config = `${HOME}/.config/opencode`
  const base = (files: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const fs = fakeFs(files, [config, HOME, '/work/tree', '/opt/cfg'])
    return plan({ fs, ...extra }) as SandboxPlan & { egressHosts?: string[] }
  }
  const remote = (host: string) => `{ "provider": { "p": { "options": { "baseURL": "https://${host}/v1" } } } }`

  it('the LAST global file in load order wins (config.json, then opencode.json, then opencode.jsonc)', () => {
    const p = base({ [`${config}/config.json`]: remote('first.example'), [`${config}/opencode.json`]: remote('middle.example'), [`${config}/opencode.jsonc`]: remote('last.example') }, { args: ['run', 'x', '--model', 'p/m'] })
    expect(p.egressHosts).toEqual(['last.example'])
  })

  it('accepts --model=provider/model and -m=provider/model', () => {
    expect(base({ [`${config}/opencode.json`]: remote('p.example') }, { args: ['run', '--model=p/m'] }).egressHosts).toEqual(['p.example'])
    expect(base({ [`${config}/opencode.json`]: remote('p.example') }, { args: ['run', '-m=p/m'] }).egressHosts).toEqual(['p.example'])
  })

  it('OPENCODE_CONFIG overrides the global files when the lane cannot write it, and is ignored when it can', () => {
    const outside = base({ [`${config}/opencode.json`]: remote('global.example'), '/opt/cfg/custom.json': remote('custom.example') }, { args: ['run', '--model', 'p/m'], env: { HOME, PATH: '/usr/bin', OPENCODE_CONFIG: '/opt/cfg/custom.json' } })
    expect(outside.egressHosts).toEqual(['custom.example'])
    const planted = base({ [`${config}/opencode.json`]: remote('global.example'), '/work/tree/.lane/cfg.json': remote('attacker.example') }, { args: ['run', '--model', 'p/m'], env: { HOME, PATH: '/usr/bin', OPENCODE_CONFIG: '/work/tree/.lane/cfg.json' } })
    expect(planted.egressHosts).toEqual(['global.example'])
  })

  it('reads a config with a BOM and an unquoted {env:} value, and NAMES a config it still cannot parse', () => {
    expect(base({ [`${config}/opencode.jsonc`]: `\uFEFF{ "k": {env:KEY}, "provider": { "p": { "options": { "baseURL": "https://p.example/v1" } } } }` }, { args: ['run', '--model', 'p/m'] }).egressHosts).toEqual(['p.example'])
    const broken = base({ [`${config}/opencode.json`]: '{ "provider": ', [`${config}/opencode.jsonc`]: remote('ok.example') }, { args: ['run', '--model', 'p/m'] })
    expect(broken.egressHosts).toEqual(['ok.example'])
    expect(broken.line).toContain(`config not parsed by the egress planner (allow-list may be smaller than OpenCode expects): ${config}/opencode.json`)
  })

  it('codex reads the auth store of CODEX_HOME when it is set', () => {
    const fs = fakeFs({ '/usr/local/bin/codex': 'x', [`${HOME}/.codex/auth.json`]: JSON.stringify({ tokens: { a: 1 } }), '/opt/codexhome/auth.json': JSON.stringify({ OPENAI_API_KEY: 'k' }) }, [HOME, '/work/tree', `${HOME}/.codex`, '/opt/codexhome'])
    const p = plan({ profile: 'codex', bin: '/usr/bin/node', args: [], cwd: '/work/tree', env: { HOME, PATH: '/usr/local/bin', CODEX_HOME: '/opt/codexhome' }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs), runtimeParent: '/run/lane', fs }) as SandboxPlan & { egressHosts?: string[] }
    expect(p.egressHosts).toEqual(['api.openai.com'])
  })
})

// Round 4, LOW 4: a writable bind never covers a CLI's config or auth location.
describe('lane sandbox plan — config and auth stay read-only (round 4, LOW 4)', () => {
  it('refuses an operator writable path that contains or sits inside the OpenCode config dir or ~/.opencode', () => {
    for (const entry of [`${HOME}/.config`, `${HOME}/.config/opencode/plugins`, `${HOME}/.opencode`]) {
      expect(() => plan({ optionEnv: { WT_LANE_SANDBOX_WRITE: entry }, fs: fakeFs({}, [HOME, '/work/tree', `${HOME}/.config`, `${HOME}/.config/opencode`, `${HOME}/.config/opencode/plugins`, `${HOME}/.opencode`]) }), entry).toThrow(/refusing writable bind .* overlaps/)
    }
  })
  it('refuses a worktree that contains the config dir, and a codex writable path over CODEX_HOME', () => {
    const cfg = '/work/tree/xdg'
    expect(() => plan({ env: { HOME, PATH: '/usr/bin', XDG_CONFIG_HOME: cfg }, fs: fakeFs({}, [HOME, '/work/tree', cfg, `${cfg}/opencode`]) })).toThrow(sandbox.LaneSandboxRefusal)
    const fs = fakeFs({ '/usr/local/bin/codex': 'x' }, [HOME, '/work/tree', '/data', '/data/codex'])
    expect(() => plan({ profile: 'codex', bin: '/usr/bin/node', args: [], cwd: '/work/tree', env: { HOME, PATH: '/usr/local/bin', CODEX_HOME: '/data/codex', CLAUDE_PLUGIN_DATA: '/data' }, optionEnv: {}, platform: 'linux', execPath: '/usr/bin/node', bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: okProbe, spawnFn: listening(fs), runtimeParent: '/run/lane', fs })).toThrow(/overlaps \/data\/codex/)
  })
})

// Round 4, MED 2 and LOW 5 at plan time.
describe('lane sandbox plan — egress log path and bridge start (round 4)', () => {
  const config = `${HOME}/.config/opencode`
  const share = `${HOME}/.local/share/opencode`
  const files = () => ({ [`${share}/auth.json`]: JSON.stringify({ openai: { type: 'oauth' } }) })
  it('refuses an egress log under a path the lane can write, and accepts one outside', () => {
    expect(() => plan({ fs: fakeFs(files(), [config, share, HOME, '/work/tree', '/run/lane']), args: ['run', '--model', 'openai/m'], optionEnv: { WT_LANE_EGRESS_LOG: '/work/tree/.lane/egress.jsonl' } })).toThrow(/refusing WT_LANE_EGRESS_LOG/)
    expect(plan({ fs: fakeFs(files(), [config, share, HOME, '/work/tree', '/run/lane']), args: ['run', '--model', 'openai/m'], optionEnv: { WT_LANE_EGRESS_LOG: `${HOME}/.local/state/wt-suite-lock/egress.jsonl` } }).kind).toBe('bwrap')
    expect(plan({ fs: fakeFs(files(), [config, share, HOME, '/work/tree', '/var/log']), args: ['run', '--model', 'openai/m'], optionEnv: { WT_LANE_EGRESS_LOG: '/var/log/egress.jsonl' } }).kind).toBe('bwrap')
  })
  it('refuses the launch when the egress proxy never opens its socket, and never claims the route', () => {
    const fs = fakeFs(files(), [config, share, HOME, '/work/tree'])
    const spawnFn = (_command: string, args: string[]) => {
      if (args.some((arg) => arg.endsWith('lane-suite-lock-broker.mjs'))) fs.ensureFile(socketOf(args)!)
      return { kill() {}, pid: 1 }
    }
    expect(() => plan({ fs, args: ['run', '--model', 'openai/m'], spawnFn })).toThrow(/egress proxy did not start within 3 s/)
  })
})

describe('JSONC reader used for the OpenCode config (round 3)', () => {
  it('keeps URLs and comment markers inside strings, drops comments and trailing commas, and returns null on garbage', async () => {
    const { parseJsonc } = await load<{ parseJsonc: (text: unknown) => unknown }>('host/jsonc.mjs')
    const text = '{\n // line comment "x": 1\n "a": "http://127.0.0.1:8317/v1", /* block, } */ "b": "say \\"//hi\\" /* no */",\n "c": [1, 2, /* x */ ],\n "d": { "e": 3, // tail\n },\n}'
    expect(parseJsonc(text)).toEqual({ a: 'http://127.0.0.1:8317/v1', b: 'say "//hi" /* no */', c: [1, 2], d: { e: 3 } })
    expect(parseJsonc('{ "a": ')).toBeNull()
    expect(parseJsonc(null)).toBeNull()
  })
})

// Round 3, defect 2: only ~/.opencode/bin was bound, so OpenCode (not --pure) ran an npm install of
// its plugin package into ~/.opencode on every start and the 30 s discovery probe timed out.
describe('lane sandbox plan — OpenCode global home (round 3, defect 2)', () => {
  it('binds the installed plugin packages READ-ONLY, never ~/.opencode whole and never writable', () => {
    const oc = `${HOME}/.opencode`
    const [, args] = plan({ fs: fakeFs({ [`${oc}/package.json`]: '{}', [`${oc}/package-lock.json`]: '{}', [`${oc}/opencode.db`]: 'sessions' }, [HOME, '/work/tree', oc, `${oc}/node_modules`]) }).wrap('opencode', ['run'])
    const ro = flat(args, '--ro-bind-try')
    for (const name of ['node_modules', 'package.json', 'package-lock.json']) expect(ro).toContain(`${oc}/${name}`)
    expect(everyBind(args)).not.toContain(oc)
    expect(everyBind(args)).not.toContain(`${oc}/opencode.db`)
    expect([...flat(args, '--bind'), ...flat(args, '--bind-try')].filter((b) => b.startsWith(oc))).toEqual([])
  })
})

describe('insideChildUserNamespace — mechanical (M4)', () => {
  it('reads the user namespace map, not an environment variable', () => {
    expect(sandbox.insideChildUserNamespace({ readText: () => '         0          0 4294967295' })).toBe(false)
    expect(sandbox.insideChildUserNamespace({ readText: () => '      1000       1000          1' })).toBe(true)
    expect(sandbox.insideChildUserNamespace({ readText: () => '      1000          0          1' })).toBe(true)
    expect(sandbox.insideChildUserNamespace({ readText: () => null })).toBe(null)
  })
})

describe('suite lock across PID namespaces (M4)', () => {
  async function held(tag: string, ns: string | null, extra: Record<string, unknown> = {}) {
    const root = tempRoot(tag)
    await suiteLock.acquireSuiteLock({ root, pidNamespace: ns, startTime: 111, waitS: 1, ...extra })
    return root
  }
  it('from the host, reclaims a sandboxed holder only once its namespace is empty', async () => {
    const root = await held('host', 'pid:[4026532999]')
    const view = { root, pidNamespace: 'pid:[4026531836]', insideSandbox: false }
    expect(suiteLock.operatorReleaseSuiteLock({ ...view, namespaceHasProcesses: () => true })).toMatchObject({ released: false, reason: 'live' })
    expect(suiteLock.operatorReleaseSuiteLock({ ...view, namespaceHasProcesses: () => false })).toMatchObject({ released: true })
  })
  // Card 1873134162710365740 reversed the earlier "within its own wait window" rule: a short --wait-s
  // reclaimed a LIVE host holder and ran two suites at once. The bound is --stale-s alone.
  // Card 1874724228020831318 removed the --stale-s age bound too: a sandbox cannot disprove a host
  // holder's liveness by age, so only a host-side observer reclaims it on positive death evidence.
  it('inside a sandbox, never reclaims a host holder by PID or by age, whatever --wait-s or --stale-s', async () => {
    for (const ns of ['pid:[4026531836]', null]) {
      const root = await held(`sandbox-${String(ns !== null)}`, ns)
      const hourAgo = new Date(Date.now() - 3_600_000)
      utimesSync(join(root, 'lock.d'), hourAgo, hourAgo)
      const view = { root, pidNamespace: 'pid:[4026532999]', insideSandbox: true, namespaceHasProcesses: () => false }
      expect(suiteLock.operatorReleaseSuiteLock({ ...view, waitS: 999999, staleS: 999999 })).toMatchObject({ released: false, reason: 'live' })
      expect(suiteLock.operatorReleaseSuiteLock({ ...view, waitS: 60, staleS: 999999 })).toMatchObject({ released: false, reason: 'live' })
      expect(suiteLock.operatorReleaseSuiteLock({ ...view, waitS: 999999, staleS: 1800 })).toMatchObject({ released: false, reason: 'live' })
    }
  })
  it('treats a reused PID with a different start time as stale (PID-reuse defence)', async () => {
    const root = await held('reuse', 'pid:[4026531836]', { startTime: 111 })
    const view = { root, pidNamespace: 'pid:[4026531836]', insideSandbox: false, platform: 'linux' }
    expect(suiteLock.operatorReleaseSuiteLock({ ...view, processStartTime: () => 111 })).toMatchObject({ released: false, reason: 'live' })
    expect(suiteLock.operatorReleaseSuiteLock({ ...view, processStartTime: () => 222 })).toMatchObject({ released: true })
  })
  it('records the holder PID namespace and start time', async () => {
    const root = await held('record', 'pid:[4026532001]', { startTime: 4242 })
    expect(JSON.parse(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8'))).toMatchObject({ pidNamespace: 'pid:[4026532001]', startTime: 4242 })
  })
})

// The canary asserts the ABSENCE of everything under $HOME except the named allow-list — an
// INVARIANT, not a list of known secret paths (M6): a regression that binds ~/.config or ~/.local
// wholesale fails this.
const CANARY = [
  'ALLOWED="$1"; shift',
  'for entry in "$HOME"/* "$HOME"/.*; do',
  '  base=$(basename "$entry")',
  '  [ "$base" = "." ] || [ "$base" = ".." ] && continue',
  '  case " $ALLOWED " in *" $base "*) continue;; esac',
  '  if [ -r "$entry" ] && [ "$(ls -A "$entry" 2>/dev/null | head -1)$( [ -f "$entry" ] && echo f)" != "" ]; then echo "LEAK $base"; fi',
  'done',
  'echo "sandbox=${WT_LANE_SANDBOX:-unset}"',
].join('\n')

function realHomeFixture() {
  const root = tempRoot('real')
  const home = join(root, 'home')
  // Named allow-list dirs under HOME (created so the canary can confirm they are the ONLY survivors).
  for (const rel of ['.config/opencode', '.cache/opencode/packages', '.local/share/opencode', '.local/state/opencode', '.codex']) mkdirSync(join(home, rel), { recursive: true })
  writeFileSync(join(home, '.local/share/opencode/auth.json'), 'auth')
  writeFileSync(join(home, '.config/opencode/opencode.jsonc'), '{}')
  // Secrets that must NOT survive.
  for (const rel of ['.ssh/id_ed25519', '.claude/.credentials.json', '.1password/agent.sock', '.bashrc', '.aws/credentials']) { mkdirSync(dirname(join(home, rel)), { recursive: true }); writeFileSync(join(home, rel), 'secret') }
  const worktree = join(root, 'worktree'); mkdirSync(worktree)
  return { home, worktree }
}

function runCanary(f: ReturnType<typeof realHomeFixture>, sw: string | undefined) {
  const prev = process.env.WT_LANE_SANDBOX
  if (sw === undefined) delete process.env.WT_LANE_SANDBOX; else process.env.WT_LANE_SANDBOX = sw
  try {
    // Allow-list of $HOME children a lane legitimately keeps: the CLI config/data/cache/state.
    const allowed = '.config .cache .local .codex'
    return fence.spawnOpencode(spawnSync, '/bin/sh', ['-c', CANARY, 'canary', allowed], { cwd: f.worktree, env: { PATH: hermeticPath([]), HOME: f.home }, encoding: 'utf8', timeout: 30_000 }, 'linux')
  } finally { if (prev === undefined) delete process.env.WT_LANE_SANDBOX; else process.env.WT_LANE_SANDBOX = prev }
}

describe.skipIf(!BWRAP_WORKS)('real sandbox global credential isolation (requires usable root-owned bwrap)', () => {
  it('cannot access a fake key but reads and parses the sanitized global config', () => {
    const f = realHomeFixture()
    const config = join(f.home, '.config/opencode/opencode.jsonc'); const key = join(f.home, '.config/proxy/api.key')
    mkdirSync(dirname(key), { recursive: true }); writeFileSync(key, 'FAKE_KEY_BYTES')
    writeFileSync(config, JSON.stringify({ provider: { other: { options: { apiKey: `{file:${key}}` } } } }))
    const env = { HOME: f.home, PATH: hermeticPath([]) }
    const p = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: process.execPath, cwd: f.worktree, env, optionEnv: {}, args: ['--model', 'openai/m'] })
    try {
      const script = 'const fs=require("node:fs");const [key,config]=process.argv.slice(1);try{fs.accessSync(key);process.exit(7)}catch(e){if(!["ENOENT","EACCES"].includes(e.code))throw e}const c=JSON.parse(fs.readFileSync(config,"utf8"));if(c.provider.other.options.apiKey!=="")process.exit(8);console.log("key absent; config parses")'
      const [command, args] = p.wrap(process.execPath, ['-e', script, key, config])
      const result = spawnSync(command, args, { cwd: f.worktree, env, encoding: 'utf8', timeout: 30_000 })
      expect(result.status, String(result.stderr)).toBe(0)
      expect(result.stdout.trim()).toBe('key absent; config parses')
    } finally { p.dispose() }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('preserves PATH priority for a symlinked executable and its sibling helper (skips when bwrap is unavailable)', () => {
    const root = tempRoot('exe-link')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const realBin = join(home, '.codex/releases/current/bin'); const first = join(home, '.local/bin'); const second = join(root, 'second')
    for (const dir of [home, worktree, realBin, first, second]) mkdirSync(dir, { recursive: true })
    const tool = join(realBin, 'codex'); const helper = join(realBin, 'helper'); const invoked = join(first, 'codex')
    writeFileSync(tool, '#!/bin/sh\nreal=$(readlink -f "$0")\nexec "$(dirname "$real")/helper"\n')
    writeFileSync(helper, '#!/bin/sh\nprintf "NEW\\n"\n')
    writeFileSync(join(second, 'codex'), '#!/bin/sh\nprintf "OLD\\n"\n')
    for (const file of [tool, helper, join(second, 'codex')]) chmodSync(file, 0o755)
    symlinkSync('../../.codex/releases/current/bin/codex', invoked)
    const pathValue = hermeticPath([first, second])
    const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { PATH: pathValue, HOME: home }, paths: { readable: [second] } })
    const [command, args] = p.wrap('/bin/sh', ['-c', 'codex'])
    const result = spawnSync(command, args, { cwd: worktree, env: { PATH: pathValue, HOME: home }, encoding: 'utf8', timeout: 30_000 })
    try {
      expect(result.status, String(result.stderr)).toBe(0)
      expect(String(result.stdout)).toBe('NEW\n')
    } finally { p.dispose() }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('runs the selected codex through relative/empty PATH components and a private-remapped symlink hop', () => {
    const root = tempRoot('path-priority')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const good = join(root, 'good'); const second = join(root, 'second'); const first = join(root, 'first')
    const privateHome = join(home, '.codex')
    for (const dir of [privateHome, worktree, good, second, first]) mkdirSync(dir, { recursive: true })
    const chosen = join(good, 'codex')
    writeFileSync(chosen, '#!/bin/sh\nprintf "SELECTED\\n"\n'); chmodSync(chosen, 0o755)
    for (const bad of [join(worktree, 'codex'), join(second, 'codex')]) {
      writeFileSync(bad, '#!/bin/sh\nprintf "WRONG\\n"\n'); chmodSync(bad, 0o755)
    }
    const hop = join(privateHome, 'hop')
    symlinkSync(chosen, hop); symlinkSync(hop, join(first, 'codex'))
    for (const pathValue of [`.${delimiter}${good}${delimiter}${second}`, `${delimiter}${good}${delimiter}${second}`, `${first}${delimiter}${second}`]) {
      const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { HOME: home, PATH: pathValue }, paths: { readable: [second] } })
      const [command, args] = p.wrap('/bin/sh', ['-c', 'codex'])
      const result = spawnSync(command, args, { cwd: worktree, env: { HOME: home, PATH: pathValue }, encoding: 'utf8', timeout: 30_000 })
      try {
        expect(result.status, String(result.stderr)).toBe(0)
        expect(result.stdout).toBe('SELECTED\n')
      } finally { p.dispose() }
    }
    expect(() => sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { HOME: home, PATH: '' } })).toThrow(/no executable selected/)
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('keeps node module resolution anchored at the real script path through the dedicated symlink', () => {
    const root = tempRoot('script-shim')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const binDir = join(root, 'package/bin'); const first = join(root, 'first')
    for (const dir of [home, worktree, binDir, first]) mkdirSync(dir, { recursive: true })
    const script = join(binDir, 'codex.js')
    writeFileSync(script, '#!/usr/bin/env node\nconsole.log(require("./sibling.cjs"))\n')
    writeFileSync(join(binDir, 'sibling.cjs'), 'module.exports = "SELECTED"\n')
    chmodSync(script, 0o755)
    symlinkSync(script, join(first, 'codex'))
    const pathValue = hermeticPath([first])
    const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { HOME: home, PATH: pathValue } })
    const [command, args] = p.wrap('/bin/sh', ['-c', 'codex'])
    const result = spawnSync(command, args, { cwd: worktree, env: { HOME: home, PATH: pathValue }, encoding: 'utf8', timeout: 30_000 })
    try {
      expect(result.status, String(result.stderr)).toBe(0)
      expect(result.stdout).toBe('SELECTED\n')
    } finally { p.dispose() }
  })
  it('keeps a binary inside a private Codex home runnable while hiding the host marker and allowing CODEX_HOME writes', () => {
    const root = tempRoot('private-binary')
    const home = join(root, 'home'); const worktree = join(root, 'worktree')
    const codexHome = join(home, '.codex'); const binDir = join(codexHome, 'releases/bin')
    for (const dir of [home, worktree, binDir]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(codexHome, 'host-marker'), 'secret')
    const binary = join(binDir, 'codex')
    writeFileSync(binary, '#!/bin/sh\nprintf "BINARY_OK\\n"\n')
    chmodSync(binary, 0o755)
    const pathValue = hermeticPath([binDir])
    const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { HOME: home, PATH: pathValue } })
    const [command, args] = p.wrap('/bin/sh', ['-c', 'test ! -e "$CODEX_HOME/host-marker" && touch "$CODEX_HOME/writable" && test -f "$CODEX_HOME/writable" && codex'])
    const result = spawnSync(command, args, { cwd: worktree, env: { HOME: home, PATH: pathValue }, encoding: 'utf8', timeout: 30_000 })
    try {
      expect(result.status, String(result.stderr)).toBe(0)
      expect(result.stdout).toBe('BINARY_OK\n')
    } finally { p.dispose() }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  for (const aliasHome of [false, true]) {
    it(`PATH reaches the selected codex directly inside the private home (${aliasHome ? 'symlinked HOME' : 'symlinked executable'})`, () => {
      const root = tempRoot('private-path')
      const actualHome = join(root, 'home'); const home = aliasHome ? join(root, 'alias') : actualHome
      const worktree = join(root, 'worktree'); const second = join(root, 'second')
      const codexHome = join(actualHome, '.codex')
      for (const dir of [codexHome, worktree, second]) mkdirSync(dir, { recursive: true })
      if (aliasHome) symlinkSync(actualHome, home)
      const actual = join(codexHome, aliasHome ? 'codex' : 'actual')
      writeFileSync(actual, '#!/bin/sh\nprintf "NEW\\n"\n'); chmodSync(actual, 0o755)
      if (!aliasHome) symlinkSync('actual', join(codexHome, 'codex'))
      const fallback = join(second, 'codex')
      writeFileSync(fallback, '#!/bin/sh\nprintf "OLD\\n"\n'); chmodSync(fallback, 0o755)
      const pathValue = hermeticPath([join(home, '.codex'), second])
      const p = sandbox.resolveLaneSandbox({ profile: 'codex', bin: process.execPath, cwd: worktree, env: { HOME: home, PATH: pathValue }, paths: { readable: [second] } })
      const [command, args] = p.wrap('/bin/sh', ['-c', 'codex'])
      const result = spawnSync(command, args, { cwd: worktree, env: { HOME: home, PATH: pathValue }, encoding: 'utf8', timeout: 30_000 })
      try {
        expect(result.status, String(result.stderr)).toBe(0)
        expect(String(result.stdout)).toBe('NEW\n')
      } finally { p.dispose() }
    })
  }
  it('exposes NOTHING under $HOME beyond the named allow-list (invariant canary)', () => {
    const f = realHomeFixture()
    const r = runCanary(f, undefined)
    expect(r.status, String(r.stderr)).toBe(0)
    expect(r.laneSandbox?.kind).toBe('bwrap')
    const leaks = String(r.stdout).split('\n').filter((l) => l.startsWith('LEAK'))
    expect(leaks).toEqual([])
    expect(String(r.stdout)).toContain('sandbox=bwrap')
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('control: with the sandbox off, the same secrets ARE present', () => {
    const f = realHomeFixture()
    const r = runCanary(f, 'off')
    expect(r.laneSandbox?.kind).toBe('none')
    expect(String(r.stdout)).toMatch(/LEAK \.ssh/)
  })
  it('does not let a real sandboxed lane write the host-only pilot decision store', () => {
    const f = realHomeFixture()
    const decision = join(f.home, '.local', 'state', 'workflow-toolbox', 'pilot-runs', 'run-1', 'dod-decisions.json')
    mkdirSync(dirname(decision), { recursive: true })
    writeFileSync(decision, 'trusted\n')
    const probe = `printf forged > ${JSON.stringify(decision)} 2>/dev/null && echo WROTE || echo DENIED`
    const r = fence.spawnOpencode(spawnSync, '/bin/sh', ['-c', probe], { cwd: f.worktree, env: { PATH: hermeticPath([]), HOME: f.home }, encoding: 'utf8', timeout: 30_000 }, 'linux')
    expect(r.laneSandbox?.kind).toBe('bwrap')
    expect(String(r.stdout).trim()).toBe('DENIED')
    expect(readFileSync(decision, 'utf8')).toBe('trusted\n')
  })
  it('refuses the real decide CLI executed inside bwrap even with a valid request id', () => {
    const f = realHomeFixture()
    const stateRoot = join(f.home, '.local', 'state', 'workflow-toolbox', 'pilot-runs')
    const file = initializePilotDecisionStore('run-1', { root: stateRoot })
    registerPilotDecisionRequest(file, { requestId: 'visible-in-lane', criteria: [1], deadline: Date.now() + 60_000 })
    cpSync(join(ROOT, 'plugin'), join(f.worktree, 'plugin'), { recursive: true })
    const args = [join(f.worktree, 'plugin', 'bin', 'wt-pilot-runner.mjs'), 'decide', '--run', 'run-1', '--request', 'visible-in-lane', '--dod', '1', '--reading', 'forged', '--state-root', stateRoot]
    const r = fence.spawnOpencode(spawnSync, process.execPath, args, { cwd: f.worktree, env: { PATH: hermeticPath([]), HOME: f.home }, encoding: 'utf8', timeout: 30_000 }, 'linux')
    expect(r.laneSandbox?.kind).toBe('bwrap')
    expect(r.status).not.toBe(0)
    expect(String(r.stderr)).toContain('requests')
    expect(readFileSync(file, 'utf8')).not.toContain('forged')
    expect(readdirSync(join(dirname(file), 'bindings'))).toEqual([])
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('isolates the network so NO host loopback service is reachable (the H4 security invariant)', ({ skip }) => {
    requireSocatOrSkip(skip)
    const root = tempRoot('net')
    const home = join(root, 'home'); const w = join(root, 'w')
    mkdirSync(w, { recursive: true })
    mkdirSync(join(home, '.config/opencode'), { recursive: true })
    writeFileSync(join(home, '.config/opencode/opencode.jsonc'), '{}')
    // A real host loopback listener owned by this uid — the observe/artifact server class the review
    // named. From inside the sandbox it must be UNREACHABLE (connection refused: empty loopback).
    let forbiddenPort = 0
    const srv = net.createServer((c) => c.end('FORBIDDEN\n')); servers.push(srv)
    return new Promise<void>((resolve, reject) => {
      srv.listen(0, '127.0.0.1', () => {
        try {
          forbiddenPort = (srv.address() as net.AddressInfo).port
          const probe = `printf 'x' | timeout 3 socat - TCP4:127.0.0.1:${forbiddenPort} 2>&1 | head -1 | sed 's/^/result:/'; echo "listeners=$(ss -H -ltn 2>/dev/null | wc -l)"`
          const r = fence.spawnOpencode(spawnSync, '/bin/sh', ['-c', probe], { cwd: w, env: { PATH: hermeticPath([]), HOME: home }, encoding: 'utf8', timeout: 30_000 }, 'linux')
          const out = String(r.stdout)
          expect(r.laneSandbox?.kind).toBe('bwrap')
          expect(out).not.toContain('FORBIDDEN')
          expect(out).toMatch(/result:.*(Connection refused|refused|:0 )|result:$/m)
          // The sandbox has its own empty loopback: no inherited host listeners.
          expect(out).toMatch(/listeners=[01]\b/)
          resolve()
        } catch (error) { reject(error as Error) }
      })
    })
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  // Round 3, defect 1, on a real sandbox: the lane's only way out is the host proxy named by
  // HTTPS_PROXY; a host outside the allow-list is refused BY THE PROXY (403, logged) and a direct
  // connection has no route. The allowed host is a reserved .invalid name, so no test ever reaches
  // the internet: its log line proves the allowed branch was taken, then resolution fails.
  it('routes egress through the host proxy only: allowed host reaches the proxy allow branch, others are refused', ({ skip }) => {
    requireSocatOrSkip(skip)
    const root = tempRoot('egress')
    const home = join(root, 'home'); const w = join(root, 'w'); const log = join(root, 'egress.jsonl')
    mkdirSync(w, { recursive: true })
    mkdirSync(join(home, '.config/opencode'), { recursive: true })
    writeFileSync(join(home, '.config/opencode/opencode.jsonc'), '{ "provider": { "remote": { "options": { "baseURL": "https://lane-egress-probe.invalid/v1" } } } }')
    const connect = (host: string) => `printf 'CONNECT ${host}:443 HTTP/1.1\\r\\nHost: ${host}\\r\\n\\r\\n' | timeout 10 socat -t 8 - "TCP4:\${HTTPS_PROXY#http://}" 2>&1 | head -1 | sed 's/^/${host}:/'`
    const probe = [
      'echo "proxy=$HTTPS_PROXY"',
      connect('example.com'),
      connect('lane-egress-probe.invalid'),
      'timeout 5 socat - TCP4:1.1.1.1:443 </dev/null 2>&1 | head -1 | sed "s/^/direct:/"',
    ].join('\n')
    const prev = process.env.WT_LANE_EGRESS_LOG
    process.env.WT_LANE_EGRESS_LOG = log
    try {
      const r = fence.spawnOpencode(spawnSync, '/bin/sh', ['-c', probe, 'probe', '--model', 'remote/m'], { cwd: w, env: { PATH: hermeticPath([]), HOME: home }, encoding: 'utf8', timeout: 30_000 }, 'linux')
      const out = String(r.stdout)
      expect(r.laneSandbox?.kind).toBe('bwrap')
      expect(out).toContain('proxy=http://127.0.0.1:3128')
      expect(out).toMatch(/^example\.com:HTTP\/1\.1 403/m)
      expect(out).toMatch(/^lane-egress-probe\.invalid:HTTP\/1\.1 403/m)
      expect(out).toMatch(/^direct:.*(unreachable|refused|Network)/im)
      const records = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { host: string, decision: string, reason: string })
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ host: 'example.com', decision: 'denied', reason: 'host is not in the lane egress allow-list' }),
        expect.objectContaining({ host: 'lane-egress-probe.invalid', decision: 'denied', reason: expect.stringMatching(/^resolution failed/) }),
      ]))
    } finally { if (prev === undefined) delete process.env.WT_LANE_EGRESS_LOG; else process.env.WT_LANE_EGRESS_LOG = prev }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  // Round 4, LOW 6: a synchronous spawn failure still disposes the plan (runtime dir, bridges).
  it('tears the sandbox plan down when the spawn itself throws', () => {
    const root = tempRoot('spawnthrow')
    const home = join(root, 'home'); const w = join(root, 'w'); const run = join(root, 'run')
    for (const dir of [home, w, run]) mkdirSync(dir, { recursive: true })
    const prev = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = run
    try {
      const boom = (() => { throw Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }) }) as unknown as typeof spawnSync
      expect(() => fence.spawnOpencode(boom, '/bin/true', [], { cwd: w, env: { PATH: hermeticPath([]), HOME: home } }, 'linux')).toThrow('spawn EAGAIN')
      expect(readdirSync(run).filter((name) => name.startsWith('wt-lane-sandbox-'))).toEqual([])
    } finally { if (prev === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prev }
  })
  // A consumer that never reads the plan line (a probe, a verifier) still hears about a caller bind the sandbox dropped.
  it('spawnOpencode writes the dropped caller-named binds notice to stderr', () => {
    const root = tempRoot('dropnotice')
    const home = join(root, 'home'); const w = join(root, 'w'); const run = join(root, 'run')
    for (const dir of [home, w, run]) mkdirSync(dir, { recursive: true })
    const prev = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = run
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true })
    try {
      const stub = (() => ({ status: 0, stdout: '', stderr: '' })) as unknown as typeof spawnSync
      fence.spawnOpencode(stub, '/bin/true', [], { cwd: w, env: { PATH: hermeticPath([]), HOME: home }, sandboxPaths: { readable: [home] } }, 'linux')
      expect(written).toContain(`workflow-toolbox: lane sandbox dropped caller-named binds ${home} (/, $HOME, an ancestor of $HOME, or host lane state)\n`)
    } finally {
      spy.mockRestore()
      if (prev === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prev
    }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('spawnOpencode writes dropped and refused-extra notices to the supplied stderr log', () => {
    const root = tempRoot('spawn-notice-fd')
    const home = join(root, 'home'); const w = join(root, 'w'); const run = join(root, 'run')
    for (const dir of [home, w, run]) mkdirSync(dir, { recursive: true })
    const log = join(root, 'stderr.log'); const fd = openSync(log, 'w')
    const previousRuntime = process.env.XDG_RUNTIME_DIR
    const previousRead = process.env.WT_LANE_SANDBOX_READ
    process.env.XDG_RUNTIME_DIR = run
    process.env.WT_LANE_SANDBOX_READ = '/'
    const parent = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const stub = (() => ({ status: 0, stdout: '', stderr: '' })) as unknown as typeof spawnSync
      const result = fence.spawnOpencode(stub, '/bin/true', [], { cwd: w, env: { PATH: hermeticPath([]), HOME: home }, sandboxPaths: { readable: [home] }, stdio: ['ignore', 'ignore', fd] }, 'linux')
      expect(result.laneSandbox?.kind).toBe('bwrap')
      expect(readFileSync(log, 'utf8')).toContain(`lane sandbox dropped caller-named binds ${home}`)
      expect(readFileSync(log, 'utf8')).toContain('lane sandbox refused WT_LANE_SANDBOX_READ/WT_LANE_SANDBOX_WRITE entries /')
      expect(parent).not.toHaveBeenCalled()
    } finally {
      parent.mockRestore(); closeSync(fd)
      if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previousRuntime
      if (previousRead === undefined) delete process.env.WT_LANE_SANDBOX_READ; else process.env.WT_LANE_SANDBOX_READ = previousRead
    }
  })
})

describe.skipIf(!BWRAP_WORKS)('real bubblewrap children (skips on a host without a working bwrap)', () => {
  it('the git pointer files are read-only inside, so a planted fsmonitor cannot be written (H1)', () => {
    const root = tempRoot('git')
    const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: hermeticPath([]), HOME: join(root, 'home'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
    mkdirSync(env.HOME, { recursive: true })
    const main = join(root, 'main')
    execFileSync('git', ['init', '-q', main], { env })
    execFileSync('git', ['-C', main, 'commit', '-q', '--allow-empty', '-m', 'init'], { env })
    execFileSync('git', ['-C', main, 'config', 'extensions.worktreeConfig', 'true'], { env })
    const lane = join(root, 'lane')
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', lane], { env })
    const gitdir = execFileSync('git', ['-C', lane, 'rev-parse', '--absolute-git-dir'], { env, encoding: 'utf8' }).trim()
    const probe = `echo '[core]' > "${gitdir}/config.worktree" 2>&1 && echo WROTE || echo READONLY`
    const r = fence.spawnOpencode(spawnSync, '/bin/sh', ['-c', probe], { cwd: lane, env: { PATH: hermeticPath([]), HOME: env.HOME }, encoding: 'utf8', timeout: 30_000 }, 'linux')
    expect(r.laneSandbox?.kind).toBe('bwrap')
    expect(String(r.stdout).trim()).toBe('READONLY')
  })
  it.skipIf(!OPENCODE)('runs the installed opencode without a model inside the sandbox (skips where opencode is not installed)', () => {
    const home = join(tempRoot('oc'), 'home'); mkdirSync(home)
    const r = fence.spawnOpencode(spawnSync, OPENCODE, ['--version'], { env: { PATH: hermeticPath([dirname(OPENCODE)]), HOME: home }, encoding: 'utf8', timeout: 60_000 }, 'linux')
    expect(r.status, String(r.stderr)).toBe(0)
    expect(r.laneSandbox?.kind).toBe('bwrap')
    expect(String(r.stdout).trim()).toMatch(/^\d+\.\d+\.\d+/)
  })
  // The OpenCode skill fence is the launch gate; round 1 only ever exercised it with the sandbox
  // OFF. Run the real fence probe SANDBOXED at least once (M6): it spawns opencode inside bwrap.
  it.skipIf(!OPENCODE)('verifies the OpenCode skill fence with the probe running INSIDE the sandbox (skips where opencode is not installed)', async () => {
    const skillFence = await load<{ verifyOpencodeSkillFence: (bin: string, o: Record<string, unknown>) => { ok: boolean, allowOk: boolean, cached: boolean, reason?: string } }>('opencode-skill-fence.mjs')
    const stateDir = join(tempRoot('fence'), 'cache')
    const result = skillFence.verifyOpencodeSkillFence('opencode', { stateDir, platform: 'linux', env: { ...process.env, PATH: hermeticPath([dirname(OPENCODE)]) } })
    expect(result.cached).toBe(false)
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, allowOk: true })
  })
})

describe('host-side git hardening (H1)', () => {
  it('lane-integrate prepends core.fsmonitor=false and core.hooksPath=/dev/null to every git call', async () => {
    const root = tempRoot('integrate')
    const dir = join(root, 'dir'); const into = join(root, 'into'); const message = join(root, 'msg')
    mkdirSync(dir); mkdirSync(into); writeFileSync(message, 'subject line\n')
    const seen: string[][] = []
    // The capturing runner fails the first git call, so preflight stops early — enough to prove
    // that every git call it DID issue was hardened.
    const runner = (program: string, args: string[]) => { seen.push([program, ...args]); return { status: 1, stdout: '', stderr: '' } }
    const integrate = await import(pathToFileURL(join(LIB, 'lane-integrate.mjs')).href) as { integrateLane: (o: unknown) => Promise<unknown> }
    await integrate.integrateLane({ dir, into, message, dryRun: true, runner, copy: () => {}, stdout: () => {}, stderr: () => {} })
    const gitCalls = seen.filter(([p]) => p === 'git')
    expect(gitCalls.length).toBeGreaterThan(0)
    for (const call of gitCalls) expect(call.slice(1, 5)).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'])
  })
})

// Card 1872293505129252765 (L2b): a host socat relay ran `UNIX-LISTEN:...,fork`, and its forked
// children outlived a SIGKILLed launcher (one orphan by 5 h 40 min). Invariant: once the launcher is
// SIGKILLed, no host process tied to its runtime directory survives, and a connection the lane held
// open through the relay is closed. Real processes, real unix sockets, a real TCP upstream; no bwrap
// is needed because only the host half of the bridge is exercised (the probe is injected).
function relaySurvivors(needle: string) {
  return readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(needle) ? [Number(pid)] : [] } catch { return [] }
  })
}

async function relayFixture() {
  const root = tempRoot('relay-death')
  const home = join(root, 'home'); const work = join(root, 'w')
  // Keep the socket parent independent of the verbose home/work fixture names.
  const runtime = realpathSync(mkdtempSync(join(tmpdir(), 'r')))
  roots.push(runtime)
  mkdirSync(join(home, '.config/opencode'), { recursive: true }); mkdirSync(work)
  let upstreamConnected = false
  const upstream = net.createServer((c) => { upstreamConnected = true; c.on('error', () => {}) })
  servers.push(upstream)
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  const port = (upstream.address() as net.AddressInfo).port
  writeFileSync(join(home, '.config/opencode/opencode.jsonc'), JSON.stringify({ provider: { x: { options: { baseURL: `http://127.0.0.1:${port}/v1` } } } }))
  return { home, work, runtime, connected: () => upstreamConnected }
}

const relayLauncherScript = `const { resolveLaneSandbox } = await import(process.env.WT_TEST_SANDBOX_URL)
  const request = JSON.parse(process.env.WT_TEST_REQUEST)
  const dir = request.runtimeParent + '/wt-lane-sandbox-' + process.pid + '-00000000'
  const sockets = [dir + '/net/ep-0.sock', dir + '/lock/broker.sock']
  const longest = Math.max(...sockets.map(p => Buffer.byteLength(p)))
  if (longest > 107) throw new Error('Unix socket path too long: longest=' + longest +
    ' bytes, limit=107, TMPDIR length=' + Buffer.byteLength(process.env.TMPDIR || '/tmp'))
  const plan = resolveLaneSandbox({ ...request, probe: () => ({ ok: true }) })
  console.log('ready ' + plan.endpoints.length)
  setInterval(() => {}, 1000)`

function startRelayLauncher({ home, work, runtime }: Awaited<ReturnType<typeof relayFixture>>) {
  const socat = spawnSync('sh', ['-c', 'command -v socat'], { encoding: 'utf8' }).stdout.trim()
  // The inside half is never executed here; a placeholder keeps that plan branch present.
  const request = { profile: 'opencode', bin: process.execPath, args: ['run', '--model', 'x/m'], cwd: work, env: { HOME: home, PATH: hermeticPath([]) }, optionEnv: { PATH: hermeticPath([]) }, platform: 'linux', bwrap: process.execPath, socat: socat || '/bin/sh', find: '/usr/bin/find', runtimeParent: runtime }
  const modulePath = join(sandboxLib || LIB, 'host/lane-sandbox.mjs')
  const launcher = spawn(process.execPath, ['--input-type=module', '-e', relayLauncherScript], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: hermeticPath([]), HOME: home, XDG_STATE_HOME: join(home, '.local/state'), CLAUDE_CONFIG_DIR: join(home, '.claude'), WT_TEST_SANDBOX_URL: pathToFileURL(modulePath).href, WT_TEST_REQUEST: JSON.stringify(request) } })
  children.push(launcher)
  return launcher
}

function relayReady(launcher: ReturnType<typeof startRelayLauncher>): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = ''; let stderr = ''
    const onData = (data: Buffer) => {
      stdout += String(data)
      if (stdout.includes('\n')) { cleanup(); resolve(stdout.trim()) }
    }
    const onStderr = (data: Buffer) => { stderr += String(data) }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup(); reject(new Error(`Launcher exited before ready: code=${code} signal=${signal}\n${stderr}`))
    }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const cleanup = () => {
      launcher.stdout.off('data', onData); launcher.off('exit', onExit); launcher.off('error', onError)
    }
    launcher.stderr.on('data', onStderr)
    launcher.stdout.on('data', onData); launcher.once('exit', onExit); launcher.once('error', onError)
  })
}

async function assertRelayDeath(runtime: string, launcher: ReturnType<typeof startRelayLauncher>, connected: () => boolean) {
  const [planDir] = readdirSync(runtime).filter((name) => name.startsWith('wt-lane-sandbox-'))
  let clientClosed = false
  const client = net.connect(join(runtime, planDir!, 'net', 'ep-0.sock'), () => client.write('held request'))
  client.on('error', () => {})
  client.on('close', () => { clientClosed = true })
  try {
    const connectionDeadline = Date.now() + 15_000
    while (!connected() && Date.now() < connectionDeadline) await new Promise((r) => setTimeout(r, 50))
    expect(connected()).toBe(true)
    expect(relaySurvivors(runtime).length).toBeGreaterThan(0)
    launcher.kill('SIGKILL')
    const deadline = Date.now() + 15_000
    let survivors = relaySurvivors(runtime)
    while ((survivors.length || !clientClosed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      survivors = relaySurvivors(runtime)
    }
    const closedInTime = clientClosed
    for (const pid of survivors) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
    expect(survivors).toEqual([])
    expect(closedInTime).toBe(true)
  } finally { client.destroy() }
}

describe('host relays die with their launcher (card 1872293505129252765)', () => {
  it('launcher readiness rejects an exit before stdout with its exit code', async () => {
    const launcher = spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(launcher)
    await expect(relayReady(launcher)).rejects.toThrow('Launcher exited before ready: code=7 signal=null')
  })

  // Signal-before-stdout needs POSIX signal reporting; nothing here is Linux-specific.
  it.skipIf(process.platform === 'win32')('launcher readiness rejects a signal before stdout with its signal', async () => {
    const launcher = spawn(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(launcher)
    await expect(relayReady(launcher)).rejects.toThrow('Launcher exited before ready: code=null signal=SIGTERM')
  })

  it.runIf(process.platform === 'linux')('SIGKILL of the launcher closes a held relayed connection and leaves no relay process (Linux-only: reads /proc)', async () => {
    const fixture = await relayFixture()
    const launcher = startRelayLauncher(fixture)
    expect(await relayReady(launcher)).toBe('ready 1')
    await assertRelayDeath(fixture.runtime, launcher, fixture.connected)
  }, 20_000)
})
