import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { memoryFiles } from './helpers/memory-files.js'
import { moduleSandbox } from './helpers/module-sandbox.js'

// @ts-expect-error Runtime modules are JavaScript without declarations.
type Runtime = typeof import('../../../../plugin/bin/lib/suite-lock.mjs')
const root = '/fixture/resources'
const moduleFile = (name: string) => fileURLToPath(new URL(`../../../../plugin/bin/${name}`, import.meta.url))
const unexpected = () => { throw new Error('unexpected external dependency') }
const resources = { peakCores: 0.75, peakMemMiB: 200, wallMs: 2000.125, unknownReasons: [] }

function resourceHost() {
  const memory = memoryFiles()
  const fs = memory.fs
  fs.mkdirSync(root, { recursive: true })
  const stat = fs.statSync
  const adapter = { ...fs, statSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
    if (options?.throwIfNoEntry === false && !fs.existsSync(file)) return undefined
    return stat(file)
  }, writeSync: (fd: number, text: Buffer) => { fs.writeFileSync(fd, text); return text.length },
  rmdirSync: (file: string) => fs.rmSync(file), readlinkSync: unexpected }
  const output: string[] = []
  const process = { pid: 4242, platform: 'linux', argv: ['/node', '/fixture'], execPath: '/node',
    env: { WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK_STATIC_LANE: '0' },
    cwd: () => root, getuid: () => 1000,
    stdout: { write: (text: string) => { output.push(text); return true } },
    stderr: Object.assign(new EventEmitter(), { write: unexpected }), kill: unexpected }
  let operations = 0
  const bounded = Object.fromEntries(Object.entries(adapter).map(([name, value]) => [name, typeof value !== 'function' ? value : (...args: unknown[]) => {
    if (++operations > 2000) throw new Error(`memory fs operation bound: ${name} ${String(args[0])}`)
    return Reflect.apply(value, adapter, args)
  }]))
  const sandbox = moduleSandbox(hostModules(bounded),
    { process, Date, performance, AbortController, setTimeout: unexpected, clearTimeout: unexpected }, importOnlySource)
  return { fs, output, load: (name: string) => sandbox.load(moduleFile(name)) as Runtime }
}

function hostModules(fs: Record<string, unknown>) {
  let serial = 0
  const identity = { currentPidNamespace: () => 'fixture', processStartTime: () => 1, pidNamespaceHasProcesses: () => true }
  const platform = { hostPlatform: 'linux', readHostPlatform: () => 'linux', suiteLockBootClock: () => ({ uptimeMs: 1000, bootId: 'fixture' }) }
  return { 'node:fs': fs, 'node:fs/promises': { readFile: unexpected, readdir: unexpected },
    'node:crypto': { createHash, randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}` },
    'node:child_process': { spawn: unexpected, spawnSync: unexpected, execFile: unexpected, execFileSync: unexpected },
    'node:net': { connect: unexpected }, 'node:os': { homedir: () => '/fixture', tmpdir: () => '/fixture', constants: { signals: {} } },
    './pid-namespace.mjs': identity, './host/pid-namespace.mjs': identity,
    './platform.mjs': platform, './host/platform.mjs': platform,
    './adapter.mjs': { hostAdapter: { readProcessLiveness: () => ({ status: 'alive' }) } },
    './host/adapter.mjs': { hostAdapter: { readProcessLiveness: () => ({ status: 'alive' }) } },
    './lane-sandbox.mjs': { insideChildUserNamespace: () => false },
    './host/suite-lock-client-currency.mjs': { assertCurrentSuiteLockClient: () => {} },
    '../artifact-server.mjs': { pidAlive: () => true }, './artifact-server.mjs': { pidAlive: () => true },
  }
}

function importOnlySource(file: string) {
  return cliEntrySource(file, readFileSync(file, 'utf8'))
}

// The CLI entry guard is false in this host; omit its top-level await so exported calls
// use the caller's microtask queue rather than the sandbox's entry-only VM queue. The file
// comes from fileURLToPath, so its separator is the host's own, a backslash on Windows.
export function cliEntrySource(file: string, source: string) {
  return /[\\/]wt-suite-lock\.mjs$/.test(file)
    ? source.replace('if (isInvokedDirectly(import.meta.url)) process.exitCode = await runSuiteLockCliEntrypoint()', '')
    : source
}

function journalFixture(host: ReturnType<typeof resourceHost>) {
  const events = Array.from({ length: 4 }, (_, i) => ['request', 'grant', 'release'].map(event => ({
    leaseId: `run-${i}`, event, kind: 'exclusive', cmd: 'test', ts: '2026-01-01T00:00:00Z',
    ...(i && event === 'release' ? { resources, futureField: true, exit: 0, cmd: undefined } : {}),
  }))).flat()
  const text = events.map(event => JSON.stringify(event)).join('\n') + '\n'
  host.fs.writeFileSync(`${root}/journal.jsonl`, text)
  return text
}

export function oldRowsAndStatus() {
  const host = resourceHost()
  const before = journalFixture(host)
  const journal = host.load('lib/suite-lock-journal.mjs').readSuiteLockJournal(root)
  expect(journal.invalidLines).toBe(0)
  expect(journal.tickets).toHaveLength(4)
  expect(journal.tickets[0].release.resources).toBeUndefined()
  const status = host.load('lib/suite-lock.mjs').readSuiteLockStatus({ root, env: {} })
  expect(status.resourceClasses.test).toEqual({ class: 'light', cores: 0.75, memMiB: 200, basis: 'measured' })
  const format = host.load('lib/suite-lock-status.mjs')
  expect(format.suiteLockStatusJson(status).resourceClasses).toEqual(status.resourceClasses)
  expect(format.formatSuiteLockStatus(status, '')).not.toMatch(/resources /)
  expect(format.formatSuiteLockStatus(status, '', { resources: true })).toMatch(/resources test: light.*measured/)
  expect(host.fs.readFileSync(`${root}/journal.jsonl`, 'utf8')).toBe(before)
}

export function unreadableJournalStatus() {
  const host = resourceHost()
  host.fs.mkdirSync(`${root}/journal.jsonl`)
  const status = host.load('lib/suite-lock.mjs').readSuiteLockStatus({ root, env: {} })
  expect(status.held, 'advisory history must not prevent status from returning').toBe(false)
  expect(status.resourceClasses).toEqual({})
}

export async function statusResourcesFlag() {
  for (const flags of [[], ['--resources'], ['--json']]) {
    const host = resourceHost()
    host.fs.writeFileSync(`${root}/journal.jsonl`, JSON.stringify({ leaseId: 'flag-fixture', event: 'release',
      cmd: 'test', kind: 'exclusive', ts: '2026-01-01T00:00:00Z' }) + '\n')
    expect(await host.load('wt-suite-lock.mjs').runSuiteLockCli(['status', ...flags])).toBe(0)
    const text = host.output.join('')
    if (flags.includes('--json')) expect(JSON.parse(text).resourceClasses.test).toEqual({ class: 'heavy', cores: 'unknown', memMiB: 'unknown', basis: 'declared' })
    else expect(text).toBe('suite lock free\n' + (flags.length ? 'resources test: heavy, unknown cores, unknown MiB (declared)\n' : ''))
  }
}

function procStat() {
  const fields = Array<string>(22).fill('0')
  fields[0] = 'S'; fields[19] = '1'
  return `1 (fixture) ${fields.join(' ')}`
}

export async function acquisitionDoesNotSpawn() {
  for (const platform of ['linux', 'darwin']) {
    const host = resourceHost()
    const commands: string[] = []
    const run = async (command: string) => { commands.push(command); return platform === 'linux' ? '100\n' : '1 0 1024 00:00.00 Tue Nov 24 10:00:00 2026\n' }
    const readerOptions = { platform, run, list: async () => ['1'],
      read: async (file: string) => file.endsWith('/status') ? 'VmRSS: 1024 kB\n' : procStat() }
    const samplerModule = host.load('lib/host/suite-lock-resources.mjs')
    let tick = async () => { throw new Error('sampler did not schedule') }
    const resourceSampler = () => samplerModule.createSuiteResourceSampler({ pid: 1,
      readTree: samplerModule.createSuiteResourceReader(readerOptions), now: () => performance.now(),
      schedule: (callback: typeof tick) => { tick = callback; return { unref() {} } }, cancel: () => {} })
    const lock = host.load('lib/suite-lock.mjs')
    const lease = await lock.acquireSuiteLock({ root, env: {}, argv: ['pnpm', 'test'], resourceSampler })
    try {
      const events = host.fs.readFileSync(`${root}/journal.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(events.at(-1).event).toBe('grant')
      expect(commands, 'acquisition must spawn zero resource commands before the grant is recorded').toHaveLength(0)
      await tick()
      expect(commands).toHaveLength(1)
      await samplerModule.createSuiteResourceReader(readerOptions)(1)
      expect(commands, 'clock ticks must be cached across readers in one process').toHaveLength(platform === 'linux' ? 1 : 2)
    } finally { lease.resourceSampler.stop() }
  }
}
