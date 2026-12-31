// Integration: every case runs the real host sandbox machinery (a root-owned bwrap child, real unix sockets and loopback servers, real git, /proc, a spawned relay launcher or deadline worker); the real host is the purpose.
import { execFileSync, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hermeticPath } from './helpers/hermetic-path.js'
import { isolateOpencodeAdmission } from './helpers/sealed-plugin-cli-env.js'
import { sandboxIntegrationCases } from './helpers/sandbox-population.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { initializePilotDecisionStore, registerPilotDecisionRequest } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'
import { writeTo, appendTo } from '../../../test-support/captured-output.mjs'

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
  const root = mkdtempSync(join(realpathSync(tmpdir()), `wt-lane-sandbox-${tag}-`))
  roots.push(root)
  return root
}

const HOME = '/home/lane-owner'
const okProbe = () => ({ ok: true })

describe('Windows drive mountinfo predicate on the real host', () => {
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

})

describe('suite broker launch authority through the real deadline worker', () => {
  it('carries private IPC through downstream attachment into the real deadline worker', () => {
    const script = join(ROOT, 'toolkit/packages/build/test/lane-broker-deadline.selftest.mjs')
    const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=^transport: downstream', script], { encoding: 'utf8', timeout: 15_000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toMatch(/pass 1\b/)
    expect(result.stdout).toMatch(/skipped 0\b/)
  })
})

describe('lane sandbox plan — real request-path probe child', () => {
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
})

describe('lane sandbox plan on the real host bwrap', () => {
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
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(writeTo(written))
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
    // The fence bounds each of its two opencode calls at 30 s: this only guards against a hang.
  }, 75_000)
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
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'r'))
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

describe('lane sandbox socket masks under real bwrap', () => {
  registerSocketMaskTests()
})

// Integration: the host's REAL platform is what selects the branch; the unit file forces `darwin` by override.
// Runs on every non-Linux host (the Windows and macOS CI jobs), no platform override.
it.runIf(process.platform !== 'linux')('on this non-Linux host, a real lane plan is unsandboxed, says why, and passes the command through', () => {
  const lines: string[] = []
  const real = sandbox.resolveLaneSandbox({ profile: 'opencode', bin: 'opencode', args: ['run', 'x', '--model', 'openai/m'], cwd: tmpdir(), env: { HOME: tmpdir() }, optionEnv: {} })
  sandbox.announceUnsandboxedLane(real, appendTo(lines))
  expect(real.kind).toBe('none')
  expect(real.line).toBe(`lane sandbox: none (bubblewrap sandbox is Linux-only; this host is ${process.platform}); running with the environment allow-list only`)
  expect(real.wrap('opencode', ['run', 'x'])).toEqual(['opencode', ['run', 'x']])
  expect(lines).toEqual([`workflow-toolbox: ${real.line}\n`])
})

await sandboxIntegrationCases()
