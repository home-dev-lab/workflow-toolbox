// Integration: each case runs the lock CLI, the broker entry, release-certify, the Vitest global setup or project discovery as real processes, a real broker socket, or reads the host's real boot identity and uptime; those real processes, socket and host facts are the purpose.
import childProcess, { HOOK_SPAWN_TIMEOUT_MS, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import net from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, watch } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { tmpdir, uptime } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { suiteAdmissionFixture } from './helpers/suite-lock-admission-fixture.js'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { suiteBrokerAddress, suiteBrokerFixture } from './helpers/suite-broker-fixture.js'

// Two broker commands and their publication waits, plus teardown.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 4 + 5000

const plugin = process.env.WT_RANK_TEST_PLUGIN ?? resolve(import.meta.dirname, '../../../../plugin')
const admission = suiteAdmissionFixture(plugin)
const cliPath = join(admission.plugin, 'bin/wt-suite-lock.mjs')
afterAll(() => admission.close())
const load = (name: string) => import(pathToFileURL(join(plugin, 'bin/lib', name + '.mjs')).href)
const order = await load('suite-lock-order')
const lock = await load('suite-lock')
const priority = await load('suite-lock-priority')
const state = await load('host/suite-lock-rank-state').catch(() => ({}))
const pidNamespace = (await load('host/pid-namespace')).currentPidNamespace()
const toolkit = process.env.WT_RANK_TEST_TOOLKIT ?? resolve(import.meta.dirname, '../../..')
const roots: string[] = []
const temp = () => { const root = mkdtempSync(join(tmpdir(), 'suite-rank-')); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const now = Date.parse('2026-01-01T12:00:00Z')
const counter = { generation: 'light', grants: 0 }
const context = (extra = {}) => ({ lightCounter: counter, now, turns: {}, history: {}, precedence: {}, ...extra })
const ticket = (number: number, fields = {}) => ({ number, record: { level: 2, levelOrderVersion: 4,
  project: 'alpha', size: 'L', startedAt: new Date(now).toISOString(), lightGrantsAtQueue: 0,
  lightGrantsGeneration: 'light', ...fields } })
const numbers = (tickets: ReturnType<typeof ticket>[], extra = {}) => order.orderSuiteLockTickets(tickets, counter, now, undefined, context(extra)).tickets.map((t: { number: number }) => t.number)
const envFor = (root: string, extra = {}) => sealedPluginCliEnv(root, { WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK_PROJECT: '', WT_SUITE_LOCK_SIZE: '', ...extra })
const cli = (root: string, args: string[], extra = {}) => spawnSync(process.execPath, [cliPath, ...args], { env: envFor(root, extra), encoding: 'utf8', timeout: 15_000 })
const readState = (root: string, projects = ['alpha', 'beta']) => state.readSuiteLockRankState(root, projects.map((project, i) => ticket(i, { project })))
const statePath = (root: string, kind: string, project: string) => join(root, kind, createHash('sha256').update(project).digest('hex').slice(0, 16) + '.json')
const events = (root: string) => readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))

describe('started work and defensive rank state', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerStartedTurns()
  registerCorruptRankState()
  registerBootElapsed()
})

async function serve(root: string, project: string, options = {}, outcome = {}) {
  const lease = await lock.acquireSuiteLock({ root, env: envFor(root), project, ...options })
  lock.releaseSuiteLock(lease, { served: true, heldMs: 12, ...outcome })
}

function registerStartedTurns() {
  it('executed exit 75 consumes A1 turn so B1 precedes queued A2', async () => {
    const root = temp(); await serve(root, 'alpha'); await serve(root, 'beta')
    expect(cli(root, ['run', '--project', 'alpha', '--priority', 'P2', '--', process.execPath, '-e', 'process.exit(75)']).status).toBe(75)
    const entries = [ticket(2), ticket(3, { project: 'beta' })]
    expect(numbers(entries, readState(root)), 'B1 must follow executed A1 before A2').toEqual([3, 2])
    expect(readState(root).turns).toEqual({ alpha: 3, beta: 2 })
  })
}

function putState(root: string, kind: string, project: string, content: unknown) {
  mkdirSync(join(root, kind), { recursive: true })
  writeFileSync(statePath(root, kind, project), typeof content === 'string' ? content : JSON.stringify(content))
}

function registerCorruptRankState() {
  it('unreadable rank state warns once per process and admission continues', () => {
    const root = temp(); putState(root, 'size-history', 'alpha', '{'); putState(root, 'project-turns', 'alpha', '{')
    const program = `import {readSuiteLockRankState as read} from ${JSON.stringify(pathToFileURL(join(plugin, 'bin/lib/host/suite-lock-rank-state.mjs')).href)};for(let i=0;i<3;i++)read(${JSON.stringify(root)},[{record:{project:'alpha'}}])`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stderr.match(/rank state unavailable/g), 'one diagnostic per process').toHaveLength(1)
    expect(result.stderr).toContain('continuing admission')
  })
}


function registerBootElapsed() {
  it('grant persists boot relative start and boot identity at the host boundary', async () => {
    const root = temp(); const before = uptime() * 1000
    const lease = await lock.acquireSuiteLock({ root, env: envFor(root), project: 'alpha' })
    try {
      const holder = JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8'))
      expect(Number.isFinite(holder.startedUptimeMs)).toBe(true)
      expect(holder.startedUptimeMs).toBeGreaterThanOrEqual(before)
      expect(holder.startedUptimeMs).toBeLessThanOrEqual(uptime() * 1000)
      if (process.platform === 'linux') expect(holder.bootId).toBe(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim())
    } finally { lock.releaseSuiteLock(lease) }
  })
}

describe('round three adversarial regressions', () => {
  registerAbandonedHistory()
  registerRawBroker()
})

function abandonedHolder(root: string, fields = {}) {
  mkdirSync(join(root, 'lock.d'), { recursive: true })
  const holder = { ...ticket(1).record, pid: 2147483647, pidNamespace, leaseId: 'abandoned-instance', startedAt: new Date(Date.now() - 660_000).toISOString(), size: 'S', ...fields }
  writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify(holder))
  return holder
}

function registerAbandonedHistory() {
  it.each(['waiter', 'stale operator', 'force'])('an abandoned S overrun is recorded without a turn by %s reclaim', async (route) => {
    const root = temp(); abandonedHolder(root)
    if (route === 'waiter') {
      const lease = await lock.acquireSuiteLock({ root, env: envFor(root), project: 'beta' })
      lock.releaseSuiteLock(lease)
    } else if (route === 'force') expect(cli(root, ['release', '--force']).status).toBe(0)
    else expect(lock.operatorReleaseSuiteLock({ root }).released).toBe(true)
    expect(readState(root)).toMatchObject({ turns: {}, history: { alpha: { size: 'S', overran: true } } })
    expect(readState(root).history.alpha.heldMs).toBeGreaterThanOrEqual(660_000)
  })
}



async function rawBroker(root: string, message: object, grant?: () => void) {
  const address = suiteBrokerAddress(root); const { createSuiteLockBroker } = await load('host/lane-suite-lock-broker')
  const broker = createSuiteLockBroker({ root, env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'alpha', WT_SUITE_LOCK_SIZE: 'S' }) })
  const fixture = suiteBrokerFixture(broker); await fixture.listen(address)
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(address); let text = ''; let sent = false
      socket.once('connect', () => socket.write(JSON.stringify({ argv: ['node', 'covered-job'], waitS: 1 }) + '\n'))
      socket.on('data', (chunk) => { text += chunk; if (!sent && /(?:^|\n)granted /.test(text)) { sent = true; grant?.(); socket.end(JSON.stringify(message) + '\n') } })
      socket.once('error', reject); socket.once('close', () => sent ? resolve() : reject(new Error(text)))
    })
  } finally { broker.releaseAll(); await fixture.close() }
}

function registerRawBroker() {
  it.each([{ exit: 0 }, { exit: 17 }, { exit: 0, served: false }, { exit: 75 }])('broker terminal outcome defaults to served with explicit opt outs %j', async (message) => {
    const root = temp(); await rawBroker(root, message)
    expect(readState(root).turns).toEqual('served' in message && message.served === false ? {} : { alpha: 1 })
  })
  it('broker ignores forged heldMs in raw terminal JSON after ten host monotonic minutes', async () => {
    const root = temp(); let clock: ReturnType<typeof vi.spyOn> | undefined
    try {
      await rawBroker(root, { exit: 0, served: true, heldMs: 1 }, () => { clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 600_001) })
      expect(readState(root).history.alpha, 'sandbox timing must never clear a real host overrun').toMatchObject({ overran: true })
      expect(readState(root).history.alpha.heldMs).toBeGreaterThanOrEqual(600_001)
    } finally { clock?.mockRestore() }
  })
  it.each([{ WT_SUITE_LOCK_PROJECT: 'bad\nproject' }, { WT_SUITE_LOCK_SIZE: 'invalid' }])('broker refuses invalid host metadata before listening %j', (env) => {
    const root = temp(); const address = suiteBrokerAddress(root)
    const result = spawnSync(process.execPath, [join(plugin, 'bin/lib/host/lane-suite-lock-broker.mjs'), '--socket', address, '--parent', String(process.pid), '--root', root], { env: envFor(root, env), encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(2)
    expect(result.stderr).toContain('refused to start')
    expect(existsSync(address)).toBe(false)
  })
}


describe('round two release and ranking contracts', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerCompletionContracts()
  registerCompletionCallers()
  registerDerivedProjects()
  registerPrecedenceValidation()
  registerBrokerCompletion()
})

function registerCompletionContracts() {
  registerSignalCompletion()
  it.each([0, 17, 75])('CLI park request exit %i stamps neither turn nor short S history', (exit) => {
    const root = temp(); const directory = join(root, 'private')
    mkdirSync(directory, { mode: 0o700 }); writeFileSync(join(directory, 'key'), 'a-private-park-key-with-at-least-thirty-two-bytes', { mode: 0o600 })
    const result = cli(root, ['run', '--size', 'S', '--project', 'alpha', '--park-dir', directory, '--park-s', '60', '--park-owner-pid', String(process.pid), '--', process.execPath, '-e', `require('node:fs').writeFileSync(process.env.WT_SUITE_LOCK_PARK_REQUEST,'busy');process.exit(${exit})`])
    expect(result.status).toBe(exit)
    expect(readState(root)).toEqual({ turns: {}, history: {}, precedence: {} })
    expect(events(root).at(-1)).toMatchObject({ served: false, exit })
  })
  registerCliStarted()
  it('CLI history records command runtime rather than grant-to-release elapsed time', () => {
    const root = temp()
    // Move the elapsed-time clock used by lease accounting, while leaving the
    // watchdog's cross-process wall clock real. A wall jump tests lease loss.
    const script = `import fs from 'node:fs';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';const write=fs.writeSync;const spawn=cp.spawn;let mono=0;let gap=false;Object.defineProperty(performance,'now',{configurable:true,value:()=>mono});fs.writeSync=function(...args){const result=Reflect.apply(write,this,args);if(String(args[1]).includes('"event":"grant"')){mono=3600000;gap=true}return result};cp.spawn=function(...args){const child=Reflect.apply(spawn,this,args);child.prependOnceListener('exit',()=>{mono=3600123});return child};syncBuiltinESMExports();const {runSuiteLockCli}=await import(${JSON.stringify(pathToFileURL(cliPath).href)});process.exitCode=await runSuiteLockCli(['run','--size','S','--project','alpha','--',process.execPath,'-e','']);process.stdout.write('gap='+Number(gap))`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: envFor(root), encoding: 'utf8' })
    expect(result.status).toBe(0); expect(result.stdout).toBe('gap=1')
    const history = readState(root).history.alpha
    expect(history.heldMs, 'command accounting must exclude the pre-command grant gap').toBe(123)
    expect(history.overran).toBe(false)
    expect(readState(root).turns.alpha).toBe(1)
  }, CONTAINMENT_TEST_BUDGET_MS)
}

function registerCliStarted() {
  it('CLI exit 75 after running stamps a project turn and short S history', () => {
    const root = temp(); const result = cli(root, ['run', '--size', 'S', '--project', 'alpha', '--', process.execPath, '-e', 'process.exit(75)'])
    expect(result.status).toBe(75)
    expect(readState(root)).toMatchObject({ turns: { alpha: 1 }, history: { alpha: { overran: false } } })
    expect(events(root).at(-1)).toMatchObject({ served: true, exit: 75 })
  })
  it('CLI spawn failure does not consume a project turn', () => {
    const root = temp(); const result = cli(root, ['run', '--size', 'S', '--project', 'alpha', '--', join(root, 'nonexistent-command')])
    expect(result.status).not.toBe(0)
    expect(readState(root)).toEqual({ turns: {}, history: {}, precedence: {} })
    expect(events(root).at(-1)).toMatchObject({ served: false })
  })
}

function registerSignalCompletion() {
  it('a started command ended by signal consumes its turn and the changelog states it', () => {
    const root = temp(); const result = cli(root, ['run', '--project', 'alpha', '--', process.execPath, '-e', 'process.kill(process.pid,"SIGTERM")'])
    // Windows has no POSIX signals: Node ends the process with TerminateProcess and exit code 1, so the child reports
    // code 1 instead of SIGTERM and the CLI returns 1, not 128 + 15. The turn must be consumed on every platform.
    expect(result.status).toBe(process.platform === 'win32' ? 1 : 143)
    expect(readState(root).turns).toEqual({ alpha: 1 })
    expect(readFileSync(join(plugin, 'CHANGELOG.md'), 'utf8')).toContain('Commands that started and ended, by exit or signal, consume project')
  })
}

function registerCompletionCallers() {
  registerCertificationSpawnFailure()
  it.each([0, 75])('release-certify refusal consumes no turn and executed exit %i does', async (exit) => {
    const root = temp(); const certifyRoot = join(root, 'toolkit'); mkdirSync(certifyRoot)
    const program = `import {certify} from ${JSON.stringify(pathToFileURL(join(toolkit, 'scripts/release-certify.mjs')).href)};process.exitCode=await certify({root:${JSON.stringify(certifyRoot)},lockRoot:${JSON.stringify(root)},gates:['typecheck'],probe:()=>({load:5,capacity:2,source:'fixture'}),override:process.argv[1]==='run',executeGate:async()=>${exit}})`
    const run = (mode: string) => spawnSync(process.execPath, ['--input-type=module', '-e', program, mode], { env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'alpha', WT_SUITE_LOCK_SIZE: 'S' }), encoding: 'utf8' })
    expect(run('refuse').status).toBe(75)
    expect(readState(root)).toEqual({ turns: {}, history: {}, precedence: {} })
    expect(events(root).at(-1)).toMatchObject({ served: false, exit: 75 })
    expect(run('run').status).toBe(exit)
    expect(readState(root).turns).toEqual({ alpha: 1 })
    expect(events(root).at(-1)).toMatchObject({ served: true, exit })
  })
  it.each([0, 75])('vitest global setup marks completed exit %i explicitly served', (exit) => {
    const root = temp()
    const program = `import setup from ${JSON.stringify(pathToFileURL(join(toolkit, 'test-support/suite-lease.global-setup.mjs')).href)};await setup({config:{watch:false}});process.exitCode=${exit}`
    expect(spawnSync(process.execPath, ['--input-type=module', '-e', program], { env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'alpha', WT_SUITE_LOCK_SIZE: 'S' }), encoding: 'utf8' }).status).toBe(exit)
    expect(readState(root).turns).toEqual({ alpha: 1 })
    expect(events(root).at(-1)).toMatchObject({ served: true, exit })
  })
}

function registerCertificationSpawnFailure() {
  it.skipIf(process.platform === 'win32')('certification gate spawn failure consumes no project turn', () => {
    const root = temp(); const certifyRoot = join(root, 'toolkit'); mkdirSync(certifyRoot)
    const program = `import {certify} from ${JSON.stringify(pathToFileURL(join(toolkit, 'scripts/release-certify.mjs')).href)};process.exitCode=await certify({root:${JSON.stringify(certifyRoot)},lockRoot:${JSON.stringify(root)},gates:['typecheck'],probe:()=>({load:null,capacity:2,source:'unavailable'})})`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { env: envFor(root, { PATH: root, WT_SUITE_LOCK_PROJECT: 'alpha', WT_SUITE_LOCK_SIZE: 'S' }), encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('ENOENT')
    expect(readState(root)).toEqual({ turns: {}, history: {}, precedence: {} })
    expect(events(root).at(-1)).toMatchObject({ served: false })
  })
}





function registerDerivedProjects() {
  it('derived project names sanitize controls trim cap and fall back at filesystem root', () => {
    expect(() => priority.suiteLockRankOptions({ cwd: '/', home: temp() }, {})).not.toThrow()
    expect(priority.suiteLockRankOptions({ cwd: '/', home: temp() }, {}).project).toBe('unnamed')
    const original = childProcess.execFileSync
    try {
      for (const [name, expected] of [[' alpha\u200d\u0001 ', 'alpha'], ['x'.repeat(140), 'x'.repeat(120)], ['\u200d', 'unnamed']] as const) {
        const home = temp(); const cwd = temp()
        childProcess.execFileSync = (() => join(cwd, name, '.git')) as unknown as typeof childProcess.execFileSync; syncBuiltinESMExports()
        expect(priority.suiteLockRankOptions({ cwd, home }, {}).project).toBe(expected)
      }
    } finally { childProcess.execFileSync = original; syncBuiltinESMExports() }
  })
  registerInheritedCli()
  it('explicit invalid project fails with exit 64 before creating a queue', () => {
    const root = temp(); const result = cli(root, ['run', '--project', 'bad\nproject', '--', process.execPath, '-e', ''])
    expect(result.status).toBe(64)
    expect(existsSync(join(root, 'queue.d'))).toBe(false)
  })
  it('git project discovery has a two-second timeout and hidden Windows console', async () => {
    const project = await load('host/suite-lock-project'); const cwd = temp(); const original = childProcess.execFileSync
    const calls: unknown[][] = []
    childProcess.execFileSync = ((...args: unknown[]) => { calls.push(args); throw new Error('git timed out') }) as typeof childProcess.execFileSync
    syncBuiltinESMExports()
    try { expect(project.defaultSuiteLockProject(cwd, temp())).toBe(basename(cwd)); expect(calls).toHaveLength(1); expect(calls[0]?.[2]).toMatchObject({ timeout: 2000, windowsHide: true }) }
    finally { childProcess.execFileSync = original; syncBuiltinESMExports() }
  })
}

function registerInheritedCli() {
  it('inherited CLI size declarations do not resolve a default project during flag parsing', () => {
    const root = temp()
    const program = `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {acquireSuiteLock,releaseSuiteLock,suiteLeaseMarker} from ${JSON.stringify(pathToFileURL(join(plugin, 'bin/lib/suite-lock.mjs')).href)};import {runSuiteLockCli} from ${JSON.stringify(pathToFileURL(join(plugin, 'bin/wt-suite-lock.mjs')).href)};const lease=await acquireSuiteLock({project:'alpha',size:'L'});let gitCalls=0;cp.execFileSync=()=>{gitCalls++;throw Error('unexpected project discovery')};syncBuiltinESMExports();process.env.WT_SUITE_LEASE=suiteLeaseMarker(lease);try{const exit=await runSuiteLockCli(['run','--size','S','--',process.execPath,'-e','']);process.stdout.write(JSON.stringify({exit,gitCalls}))}finally{releaseSuiteLock(lease)}`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { cwd: root, env: envFor(root), encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ exit: 0, gitCalls: 0 })
  })
}



function registerPrecedenceValidation() {
  it('precedence requires future timezone-qualified expiry within seven days and trims projects', () => {
    for (const until of [undefined, '2099-01-01T00:00:00Z', '2020-01-01T00:00:00Z', new Date(Date.now() + 60_000).toISOString().replace('Z', '')]) {
      const root = temp(); const args = ['precedence', 'set', '--project', 'alpha', '--source', 'operator']
      if (until) args.push('--until', until)
      expect(cli(root, args).status).not.toBe(0)
      expect(existsSync(join(root, 'precedence'))).toBe(false)
    }
    const root = temp()
    expect(cli(root, ['precedence', 'set', '--project', ' alpha ', '--until', new Date(Date.now() + 60_000).toISOString(), '--source', 'operator']).status).toBe(0)
    expect(JSON.parse(cli(root, ['precedence', 'list']).stdout)[0].project).toBe('alpha')
    state.setSuiteLockPrecedence(root, { project: 'expired', until: new Date(Date.now() - 1).toISOString() })
    expect(JSON.parse(cli(root, ['precedence', 'list']).stdout).map((entry: { project: string }) => entry.project)).toEqual(['alpha'])
  })
  it('precedence validation reports the first invalid argument before any write', () => {
    const root = temp()
    expect(cli(root, ['precedence', 'unknown']).stderr).toContain('use precedence')
    expect(cli(root, ['precedence', 'set', '--until', 'bad', '--project', '', '--source', '']).stderr.split('\n')[0]).toContain('--until')
    expect(cli(root, ['precedence', 'set', '--source', '', '--project', 'alpha', '--until', 'bad']).stderr.split('\n')[0]).toContain('--source')
    expect(existsSync(join(root, 'precedence'))).toBe(false)
  })
}

function holderPublished(root: string) {
  return new Promise<void>((resolve, reject) => {
    const observer = watch(root, { recursive: true }, () => {
      if (!existsSync(join(root, 'lock.d/holder.json'))) return
      clearTimeout(timer); observer.close(); resolve()
    })
    const timer = setTimeout(() => { observer.close(); reject(new Error('broker holder publication never arrived')) }, HOOK_SPAWN_TIMEOUT_MS)
    observer.once('error', (error) => { clearTimeout(timer); observer.close(); reject(error) })
  })
}

async function brokerRun(root: string, command: string[], maxHoldS = HOOK_SPAWN_TIMEOUT_MS / 1000, granted?: () => void) {
  const address = suiteBrokerAddress(root); const { createSuiteLockBroker } = await load('host/lane-suite-lock-broker')
  const broker = createSuiteLockBroker({ root, maxHoldS, env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'alpha', WT_SUITE_LOCK_SIZE: 'S' }) })
  const fixture = suiteBrokerFixture(broker); await fixture.listen(address)
  try {
    // Subscribe before spawning: publication can precede the child's first event.
    const published = granted ? holderPublished(root) : undefined
    const result = new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [join(plugin, 'bin/wt-suite-lock.mjs'), 'run', '--', ...command], { env: envFor(root, { WT_SUITE_LOCK_BROKER: address }), stdio: 'ignore' })
      child.once('error', reject); child.once('close', resolve)
    })
    if (granted) { await published; granted() }
    return await result
  } finally { broker.releaseAll(); await fixture.close() }
}

function brokerMonotonicFixture(root: string) {
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const release = join(root, 'release-command')
  const command = `const f=require('fs');const p=${JSON.stringify(release)};const w=f.watch(${JSON.stringify(root)},()=>{if(f.existsSync(p))w.close()});if(f.existsSync(p))w.close()`
  return { monotonic, release, command }
}

function registerBrokerCompletion() {
  it('sandbox not-started stays unserved at the broker and completed nonzero exit stamps a turn', async () => {
    const root = temp()
    expect(await brokerRun(root, [join(root, 'nonexistent-command')])).not.toBe(0)
    expect(readState(root)).toEqual({ turns: {}, history: {}, precedence: {} })
    expect(events(root).at(-1)).toMatchObject({ served: false })
    expect(await brokerRun(root, [process.execPath, '-e', 'process.exit(17)'])).toBe(17)
    expect(readState(root)).toMatchObject({ turns: { alpha: 1 }, history: { alpha: { overran: false } } })
    const heldMs = events(root).at(-1).heldMs
    expect(Number.isFinite(heldMs)).toBe(true); expect(heldMs).toBeGreaterThanOrEqual(0)
    expect(readState(root).history.alpha).toMatchObject({ project: 'alpha', size: 'S', heldMs, overran: false })
    expect(events(root).at(-1)).toMatchObject({ served: true, exit: 17 })
  }, CONTAINMENT_TEST_BUDGET_MS)
  it('broker measures S duration monotonically on the host despite a wall clock step', async () => {
    const root = temp(); let clock: ReturnType<typeof vi.spyOn> | undefined
    const { monotonic, release, command } = brokerMonotonicFixture(root)
    try {
      const exit = await brokerRun(root, [process.execPath, '-e', command], HOOK_SPAWN_TIMEOUT_MS / 1000, () => {
        clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_000)
        monotonic.mockReturnValue(1123)
        writeFileSync(release, 'release')
      })
      expect(exit).toBe(0)
      expect(readState(root).history.alpha.heldMs, 'broker duration must use the host monotonic clock').toBe(123)
      expect(readState(root)).toMatchObject({ turns: { alpha: 1 }, history: { alpha: { size: 'S', overran: false } } })
    } finally { clock?.mockRestore(); monotonic.mockRestore() }
  }, CONTAINMENT_TEST_BUDGET_MS)
  it('broker hold-limit loss records a long S overrun without serving a turn', async () => {
    const root = temp(); let clock: ReturnType<typeof vi.spyOn> | undefined
    try {
      const exit = await brokerRun(root, [process.execPath, '-e', 'setInterval(()=>{},1000)'], 0.3, () => {
        clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 600_001)
      })
      expect(exit).toBe(75)
      expect(readState(root)).toMatchObject({ turns: {}, history: { alpha: { size: 'S', overran: true } } })
      expect(readState(root).history.alpha.heldMs).toBeGreaterThanOrEqual(600_001)
      expect(events(root).at(-1)).toMatchObject({ served: false, lost: true })
    } finally { clock?.mockRestore() }
  })
}


describe('one queue ranking policy', () => {
  registerRankDiagnostics()
})



function registerRankDiagnostics() {
  it('row 9 accepts size and project options ahead of env and strips nested size', () => {
    const root = temp()
    const result = cli(root, ['run', '--size', 'S', '--project', 'alpha', '--', process.execPath, '-e', 'process.stdout.write(JSON.stringify({size:process.env.WT_SUITE_LOCK_SIZE,project:process.env.WT_SUITE_LOCK_PROJECT}))'], { WT_SUITE_LOCK_SIZE: 'M', WT_SUITE_LOCK_PROJECT: 'beta' })
    expect(result.status, 'size CLI is accepted').toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ project: 'alpha' })
    const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(events[0]).toMatchObject({ project: 'alpha', size: 'S', tier: 2 })
    expect(events.find((event) => event.event === 'grant')).toMatchObject({ project: 'alpha', rankLevel: 0 })
     expect(events.find((event) => event.event === 'release')).toMatchObject({ served: true })
     expect(events.find((event) => event.event === 'release').heldMs).toBeGreaterThan(0)
     expect(readState(root).turns.alpha).toBe(1)
    expect(cli(root, ['run', '--size', 'tiny', '--', process.execPath, '-e', '']).status).toBe(2)
  })
}

describe('rank state and rollover', () => {
  registerPrecedence()
  registerWaitAndBroker()
  registerSandboxCli()
})





function registerPrecedence() {
  it('concurrent precedence sets survive and clear is journaled', async () => {
    const root = temp()
    await Promise.all(['alpha', 'beta'].map((project) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [join(plugin, 'bin/wt-suite-lock.mjs'), 'precedence', 'set', '--project', project, '--until', new Date(Date.now() + 60_000).toISOString(), '--source', 'operator'], { env: envFor(root), stdio: 'ignore' })
      child.once('error', reject); child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`precedence set exit ${code}`)))
    })))
    expect(JSON.parse(cli(root, ['precedence', 'list']).stdout).map((entry: { project: string }) => entry.project)).toEqual(['alpha', 'beta'])
    expect(cli(root, ['precedence', 'clear', '--project', 'alpha']).status).toBe(0)
    expect(readState(root).precedence).not.toHaveProperty('alpha')
    expect(JSON.parse(readFileSync(statePath(root, 'precedence', 'alpha'), 'utf8')).until).toBe(null)
    expect(readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).action).sort()).toEqual(['clear', 'set', 'set'])
    expect(cli(root, ['precedence', 'list'], { WT_SUITE_LOCK_BROKER: 'host' }).status).toBe(2)
  })
}

function registerWaitAndBroker() {
  it('broker uses host metadata and ignores sandbox options and env', async () => {
    const root = temp(); const address = suiteBrokerAddress(root)
    const { createSuiteLockBroker } = await load('host/lane-suite-lock-broker')
    const broker = createSuiteLockBroker({ root, env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'host-project', WT_SUITE_LOCK_SIZE: 'M' }) })
    const fixture = suiteBrokerFixture(broker)
    await fixture.listen(address)
    try {
      const lease = await lock.acquireSuiteLock({ env: { WT_SUITE_LOCK_BROKER: address, WT_SUITE_LOCK_PROJECT: 'forged', WT_SUITE_LOCK_SIZE: 'S' }, project: 'forged', size: 'S', argv: ['node', '-e', ''] })
      expect(lock.readSuiteLock({ root }).holder).toMatchObject({ project: 'host-project', size: 'M' })
      lock.releaseSuiteLock(lease)
    } finally { broker.releaseAll(); await fixture.close() }
  })
}

function registerSandboxCli() {
  it('sandbox CLI ignores --size and --project with one diagnostic', async () => {
    const root = temp(); const address = suiteBrokerAddress(root)
    const { createSuiteLockBroker } = await load('host/lane-suite-lock-broker')
    const broker = createSuiteLockBroker({ root, env: envFor(root, { WT_SUITE_LOCK_PROJECT: 'host-project', WT_SUITE_LOCK_SIZE: 'M' }) })
    const fixture = suiteBrokerFixture(broker)
    await fixture.listen(address)
    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [join(plugin, 'bin/wt-suite-lock.mjs'), 'run', '--size', 'S', '--project', 'forged', '--', process.execPath, '-e', `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(join(root, 'lock.d/holder.json'))}, 'utf8'))`], { env: envFor(root, { WT_SUITE_LOCK_BROKER: address, WT_SUITE_LOCK_SIZE: 'S', WT_SUITE_LOCK_PROJECT: 'forged' }) })
        let stdout = ''; let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += chunk }); child.stderr.on('data', (chunk) => { stderr += chunk })
        child.once('error', reject); child.once('close', (code) => resolve({ code, stdout, stderr }))
      })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ project: 'host-project', size: 'M' })
      expect(result.stderr.match(/sandbox declarations are ignored/g)).toHaveLength(1)
    } finally { broker.releaseAll(); await fixture.close() }
  })
}

