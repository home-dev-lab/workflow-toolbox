// guard-journal-global-setup.test.ts — locks the attribution contract of the
// mechanical journal-pollution backstop in test-support/guard-journal-isolation.global-setup.ts
// must throw on run-attributable or unattributable changes in CI or with the opt-in
// WT_GUARD_JOURNAL_ISOLATION_STRICT, and must warn-without-failing otherwise — because
// the watched directory (~/.local/state/wt-guard-journal by default) is MACHINE-GLOBAL, not
// per-run, and a `pnpm test` exit code must not depend on what another session on the same
// machine writes there while this run is in flight.
//
// This test never touches the real machine-global journals: every case points WT_GUARD_JOURNAL_DIR,
// CLAUDE_CONFIG_DIR and the injected home list at fresh temp directories, so the watched set
// (watchedJournalDirs) holds only directories the case owns.
//
// Every case exercises the SAME exported setupBackstop()/teardown() pair the real vitest globalSetup
// delegates to, with owned homes and run roots injected through a module sandbox, so a future
// edit that reintroduces "throw unconditionally" or "never throw" breaks one of these
// deterministically instead of only showing up as a machine-dependent flake in someone's local run.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { moduleSandbox } from './helpers/module-sandbox.js'
import type * as Backstop from '../../../test-support/guard-journal-isolation.global-setup'

vi.mock('node:fs', async () => {
  const native = await vi.importActual<typeof import('node:fs')>('node:fs')
  const { lotFilesystem } = await import('./helpers/lot-filesystem.js')
  return lotFilesystem(native)
})
vi.mock('node:os', async () => {
  const { hostDirectory } = await import('../../../test-support/host-volume.mjs')
  const tmpdir = () => hostDirectory('/fixture/tmp')
  return { default: { tmpdir }, tmpdir }
})

const environment: NodeJS.ProcessEnv = {}
// The sandboxed module sees no real working directory either: defaultRunRoots() reads the process working
// directory, so the sandbox owns it as it owns the home directory; the public default() wrapper stays inside it.
const process = { env: environment, cwd: () => isolatedHome }
const runtime = moduleSandbox({ 'node:fs': fs, 'node:os': { ...os, homedir: () => isolatedHome,
  userInfo: () => ({ homedir: isolatedHome }) } }, { process, console })
const { setupBackstop, watchedJournalDirs } = runtime.load(new URL('../../../test-support/guard-journal-isolation.global-setup.ts', import.meta.url)) as typeof Backstop
const { resolvePluginDataDir } = runtime.load(new URL('../../../../plugin/bin/lib/plugin-data-dir.mjs', import.meta.url)) as {
  resolvePluginDataDir: (options: Record<string, unknown>) => { dir: string }
}

const attributionCases = [
  { name: 'foreign appended line under strict', strict: true, kind: 'foreign', existing: true, throws: false, counts: 'run=0 foreign=1 unattributable=0' },
  { name: 'run cwd under strict', strict: true, kind: 'run', existing: true, throws: true, counts: 'run=1 foreign=0 unattributable=0' },
  { name: 'unparsable line under strict', strict: true, kind: 'invalid', existing: true, throws: true, counts: 'run=0 foreign=0 unattributable=1' },
  { name: 'foreign line without strict', strict: false, kind: 'foreign', existing: true, throws: false, counts: 'run=0 foreign=1 unattributable=0' },
  { name: 'new foreign file under strict', strict: true, kind: 'foreign', existing: false, throws: false, counts: 'run=0 foreign=1 unattributable=0' },
  { name: 'shrunk file', strict: true, kind: 'shrink', existing: true, throws: true, counts: 'shrunk' },
  { name: 'replaced file', strict: true, kind: 'replace', existing: true, throws: true, counts: 'replaced' },
  { name: 'missing identity under strict', strict: true, kind: 'missing', existing: true, throws: true, counts: 'unattributable=1' },
  { name: 'test origin marker under strict', strict: true, kind: 'marker', existing: true, throws: true, counts: 'run=1' },
  { name: 'suite session under strict', strict: true, kind: 'session', existing: true, throws: true, counts: 'run=1' },
  { name: 'temp root under strict', strict: true, kind: 'temp', existing: true, throws: true, counts: 'run=1' },
  { name: 'run line without strict', strict: false, kind: 'run', existing: true, throws: false, counts: 'run=1' },
] as const

function appendAttributionFixture(file: string, kind: string, root: string): void {
  if (kind === 'shrink') { writeFileSync(file, ''); return }
  if (kind === 'replace') { renameSync(file, `${file}.old`); writeFileSync(file, '{}\n'); return }
  if (kind === 'invalid') { appendFileSync(file, 'not-json\n'); return }
  const records: Record<string, object> = {
    foreign: { session: 'foreign-session', cwd: `${root}-sibling` },
    run: { session: 'run-session', cwd: join(root, 'child') },
    missing: { guard: 'fixture', origin: 'unknown' },
    marker: { origin: 'test', session: 'marked-session' },
    session: { session: 'suite-session' },
    temp: { cwd: join(root, 'temp', 'worker') },
  }
  appendFileSync(file, `${JSON.stringify(records[kind])}\n`)
}

describe('guard journal appended-record attribution', () => {
  it.each(attributionCases)('$name', ({ strict, kind, existing, throws, counts }) => {
    delete process.env.CI
    process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT = strict ? '1' : '0'
    const dir = freshJournalDir()
    const root = join(dir, 'run')
    const file = join(dir, 'fixture.ndjson')
    if (existing) writeFileSync(file, 'old malformed content must not be read\n')
    const teardown = setupBackstop({ dirs: [dir], runRoots: [root, join(root, 'temp')], sessions: ['suite-session'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    appendAttributionFixture(file, kind, root)
    if (throws) expect(teardown).toThrow(counts)
    else {
      expect(teardown).not.toThrow()
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(counts))
      if (kind === 'foreign') expect(warn.mock.calls[0]?.[0]).toContain('foreign-session')
    }
  })
})

const OWN_PLUGIN_VERSION: string = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'plugin', '.claude-plugin', 'plugin.json'), 'utf8')).version

const ENV_KEYS = ['CI', 'WT_GUARD_JOURNAL_DIR', 'WT_GUARD_JOURNAL_ISOLATION_STRICT', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_DATA'] as const

let savedEnv: Record<string, string | undefined>
let tempDirs: string[]

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  tempDirs = []
})

afterEach(() => {
  // Restore exactly what was there before — leaking CI or the strict var into a sibling test
  // would make other files' results depend on execution order, the same class of bug this file
  // exists to lock shut for the journal directory itself.
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function freshJournalDir(): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'wt-guard-journal-global-setup-test-'))
  tempDirs.push(dir)
  process.env.WT_GUARD_JOURNAL_DIR = dir
  // The watch also covers the writer's fallback dirs; point them at an empty throw-away home and config so no case
  // ever watches the real machine's journals, which other sessions grow at any moment.
  const home = mkdtempSync(join(os.tmpdir(), 'wt-guard-journal-global-setup-emptyhome-'))
  tempDirs.push(home)
  isolatedHome = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  delete process.env.CLAUDE_PLUGIN_DATA
  return dir
}

let isolatedHome = ''
/** The backstop as vitest runs it, with the home list injected so only throw-away directories are watched. */
function setup(): () => void {
  return setupBackstop({ dirs: watchedJournalDirs({ homes: [isolatedHome] }), runRoots: [isolatedHome] })
}

function simulateGrowth(dir: string): void {
  writeFileSync(join(dir, 'leak.ndjson'), '{"guard":"fake","origin":"test"}\n')
}

function foreignRecords(root: string): object[] {
  return [
    { ts: '2026-01-01T00:00:00.000Z', guard: 'fixture-pre-commit', decision: 'silent', mode: 'enforce', class: 'clean', evidence: { fromHook: '1' } },
    { guard: 'fixture-live-hook', decision: 'silent', mode: 'enforce', origin: 'real', cwd: `${root}-live`, session: 'live-session', pid: 123, ppid: 122 },
    { guard: 'fixture-older-hook', decision: 'silent', mode: 'enforce', session: 'older-session' },
    { guard: 'fixture-other-worktree', decision: 'warned', mode: 'enforce', class: 'inconclusive', reason: 'fixture', cwd: `${root}-other` },
  ]
}

const liveWriterCases = [
  { name: 'four foreign writer shapes appended', existing: true, kind: 'foreign', counts: 'run=0 foreign=4 unattributable=0' },
  { name: 'new week file containing only foreign writers', existing: false, kind: 'foreign', counts: 'run=0 foreign=4 unattributable=0' },
  { name: 'foreign writers followed by an in-flight partial line', existing: true, kind: 'partial', counts: 'run=0 foreign=4 unattributable=0' },
  { name: 'real origin with run cwd', existing: true, kind: 'real', counts: 'run=1 foreign=0 unattributable=0' },
  { name: 'no origin with run cwd takes precedence over foreign rule', existing: true, kind: 'no-origin', counts: 'run=1 foreign=0 unattributable=0' },
  { name: 'foreign writers followed by a run record name that run record', existing: true, kind: 'mixed', counts: 'run=1 foreign=4 unattributable=0' },
] as const

function checkLiveWriterCase({ existing, kind, counts }: typeof liveWriterCases[number]): void {
  delete process.env.CI
  process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT = '1'
  const dir = freshJournalDir()
  const root = join(dir, 'run')
  const file = join(dir, 'week.ndjson')
  if (existing) writeFileSync(file, 'old content excluded\n')
  const teardown = setupBackstop({ dirs: [dir], runRoots: [root] })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const run = { cwd: join(root, 'child'), session: 'identified-run-session' }
  const throws = ['real', 'no-origin', 'mixed'].includes(kind)
  const records = kind === 'real' ? [{ ...run, origin: 'real' }] : kind === 'no-origin' ? [run] : foreignRecords(root)
  if (kind === 'mixed') records.push({ ...run, origin: 'test' })
  appendFileSync(file, records.map((record) => JSON.stringify(record) + '\n').join(''))
  if (kind === 'partial') appendFileSync(file, '{"origin":"te')
  if (throws) {
    expect(teardown).toThrow('GUARD JOURNAL CHANGED')
    expect(teardown).toThrow(counts)
    expect(teardown).toThrow('identified-run-session')
    expect(warn).not.toHaveBeenCalled()
  } else {
    expect(teardown).not.toThrow()
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(counts))
    if (kind === 'partial') expect(warn.mock.calls[0]?.[0]).toContain('partial=1')
  }
}

describe('guard journal live writers', () => {
  it.each(liveWriterCases)('$name', checkLiveWriterCase)
})

// A writer may be mid-line when the setup snapshot is taken: the record that crosses the snapshot
// boundary must be judged whole, never as the fragment that follows the old size.
const longSession = `long-${'x'.repeat(5000)}`
const crossingLineCases = [
  { name: 'foreign record completed after the snapshot', head: '{"session":"live', tail: (root: string) => `-session","cwd":${JSON.stringify(`${root}-live`)}}\n`, throws: false, counts: 'run=0 foreign=1 unattributable=0 partial=0' },
  { name: 'foreign record whose only missing byte is the newline', head: '{"session":"live-session"}', tail: () => '\n', throws: false, counts: 'run=0 foreign=1 unattributable=0 partial=0' },
  { name: 'test-origin record completed after the snapshot', head: '{"session":"live', tail: () => '-session","origin":"test"}\n', throws: true, counts: 'run=1 foreign=0 unattributable=0 partial=0' },
  { name: 'test-origin record longer than one read window', head: `{"origin":"test","session":"${longSession}`, tail: () => '-end"}\n', throws: true, counts: 'run=1 foreign=0 unattributable=0 partial=0', identity: `session=${longSession.slice(0, 160)}` },
] as const

describe('guard journal record crossing the setup snapshot', () => {
  it.each(crossingLineCases)('$name', (crossing) => {
    const { head, tail, throws, counts } = crossing
    delete process.env.CI
    process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT = '1'
    const dir = freshJournalDir()
    const root = join(dir, 'run')
    const file = join(dir, 'week.ndjson')
    // The historical line is unparsable, so a scan that rewinds past the crossing record counts it.
    writeFileSync(file, `not-json history\n${head}`)
    const teardown = setupBackstop({ dirs: [dir], runRoots: [root] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    appendFileSync(file, tail(root))
    if (throws) {
      let message = ''
      try { teardown() } catch (error) { message = (error as Error).message }
      expect(message).toContain(counts)
      if ('identity' in crossing) expect(message).toContain(crossing.identity)
    } else {
      expect(teardown).not.toThrow()
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(counts))
    }
  })
})

describe('guard-journal-isolation.global-setup: sole-writer-conditional throw', () => {
  it('CI truthy + journal growth: teardown throws', () => {
    delete process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT
    process.env.CI = 'true'
    const dir = freshJournalDir()
    const teardown = setup()
    simulateGrowth(dir)
    expect(() => teardown()).toThrow(/GUARD JOURNAL CHANGED/)
  })

  it('WT_GUARD_JOURNAL_ISOLATION_STRICT truthy + journal growth: teardown throws', () => {
    delete process.env.CI
    process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT = '1'
    const dir = freshJournalDir()
    const teardown = setup()
    simulateGrowth(dir)
    expect(() => teardown()).toThrow(/GUARD JOURNAL CHANGED/)
  })

  it('neither signal set + journal growth: teardown does NOT throw, and warns', () => {
    delete process.env.CI
    delete process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT
    const dir = freshJournalDir()
    const teardown = setup()
    simulateGrowth(dir)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => teardown()).not.toThrow()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toMatch(/GUARD JOURNAL CHANGED/)
  })

  it('no growth at all: teardown neither throws nor warns, in either sole-writer mode', () => {
    // Guards against a mutation that makes the throw/warn unconditional — a check firing on every
    // CLEAN run is exactly as broken as one that never fires on a dirty one, and case-by-case
    // assertions above wouldn't catch it: they only look at what happens WHEN there is growth.
    delete process.env.CI
    delete process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT
    const dirWarnMode = freshJournalDir()
    const teardownWarnMode = setup()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => teardownWarnMode()).not.toThrow()
    expect(warnSpy).not.toHaveBeenCalled()
    void dirWarnMode

    process.env.CI = 'true'
    const dirStrictMode = freshJournalDir()
    const teardownStrictMode = setup()
    expect(() => teardownStrictMode()).not.toThrow()
    void dirStrictMode
  })
})

/** A throw-away home whose installed_plugins.json names the plugin, with both journal dirs created and the env pointing at it. */
function fakeInstalledHome(version = '0.0.1'): { canonical: string; legacy: string; configDir: string } {
  const home = mkdtempSync(join(os.tmpdir(), 'wt-guard-journal-global-setup-home-'))
  tempDirs.push(home)
  const configDir = join(home, '.claude')
  mkdirSync(join(configDir, 'plugins'), { recursive: true })
  writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'workflow-toolbox@fixture-market': [{ scope: 'user', version }] },
  }))
  const canonical = join(configDir, 'plugins', 'data', 'workflow-toolbox-fixture-market', 'wt-guard-journal')
  const legacy = join(home, '.local', 'state', 'wt-guard-journal')
  mkdirSync(canonical, { recursive: true })
  mkdirSync(legacy, { recursive: true })
  isolatedHome = home
  delete process.env.WT_GUARD_JOURNAL_DIR
  delete process.env.CLAUDE_PLUGIN_DATA
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT = '1'
  return { canonical, legacy, configDir }
}

// Card 1878424989787490016: with nothing redirecting it, the plugin writer (plugin/bin/lib/guard-journal.mjs
// baseDir()) journals into the CANONICAL plugin data dir whenever installed_plugins.json names workflow-toolbox, and
// into the legacy ~/.local/state dir otherwise. A backstop watching only the legacy dir never sees a leak on an
// installed machine. These cases build a throw-away home whose installed_plugins.json names the plugin, so the
// canonical dir is the one a leaking test would write.
describe('guard-journal-isolation.global-setup: watches every directory the writer can resolve', () => {
  it('growth in the canonical plugin data dir: teardown throws (strict)', () => {
    const { canonical } = fakeInstalledHome()
    const teardown = setup()
    simulateGrowth(canonical)
    expect(() => teardown()).toThrow(/GUARD JOURNAL CHANGED/)
  })

  it('growth in the legacy dir: teardown still throws (strict)', () => {
    const { legacy } = fakeInstalledHome()
    const teardown = setup()
    simulateGrowth(legacy)
    expect(() => teardown()).toThrow(/GUARD JOURNAL CHANGED/)
  })

  it('no growth in either dir: teardown neither throws nor warns (strict)', () => {
    fakeInstalledHome()
    const teardown = setup()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => teardown()).not.toThrow()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  // The installed version equals this checkout's own, so carry-over is ALLOWED for this home: a resolving call would
  // move the legacy file. The control proves that on the same fixture, so the first half can only pass because the
  // backstop's resolution is the pure one.
  it('resolving the watched dirs never moves a legacy file, on a home where carry-over would move it', () => {
    const { canonical, legacy, configDir } = fakeInstalledHome(OWN_PLUGIN_VERSION)
    writeFileSync(join(legacy, '2026-W41.ndjson'), '{"guard":"private"}\n')
    const teardown = setup()
    expect(() => teardown()).not.toThrow()
    expect(existsSync(join(legacy, '2026-W41.ndjson'))).toBe(true)
    expect(existsSync(join(canonical, '2026-W41.ndjson'))).toBe(false)

    const resolved = resolvePluginDataDir({ env: {}, configDir, fallback: legacy, stderr: { write: () => true } }) as { dir: string }
    expect(resolved.dir).toBe(canonical)
    expect(existsSync(join(canonical, '2026-W41.ndjson'))).toBe(true)
  })
})

describe('guard-journal-isolation.global-setup: watchedJournalDirs is the union of the writer fallbacks', () => {
  it('lists the outer override, the canonical dir under each config dir, the legacy dir per home, and CLAUDE_PLUGIN_DATA', () => {
    const home = mkdtempSync(join(os.tmpdir(), 'wt-guard-journal-global-setup-union-'))
    tempDirs.push(home)
    const defaultConfig = join(home, '.claude')
    const altConfig = join(home, 'alt-config')
    for (const configDir of [defaultConfig, altConfig]) {
      mkdirSync(join(configDir, 'plugins'), { recursive: true })
      writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'workflow-toolbox@m': [{ version: '0.0.1' }] } }))
    }
    const dirs = watchedJournalDirs({
      env: { WT_GUARD_JOURNAL_DIR: join(home, 'override'), CLAUDE_CONFIG_DIR: altConfig, CLAUDE_PLUGIN_DATA: join(home, 'plugin-data') },
      homes: [home],
    })
    expect(dirs).toEqual([
      join(home, 'override'),
      join(altConfig, 'plugins', 'data', 'workflow-toolbox-m', 'wt-guard-journal'),
      join(defaultConfig, 'plugins', 'data', 'workflow-toolbox-m', 'wt-guard-journal'),
      join(home, '.local', 'state', 'wt-guard-journal'),
      join(home, 'plugin-data'),
    ])
  })
})

describe('backstop production defaults on a private host', () => {
  it('runs the public global-setup wrapper with default dirs, homes, and env', () => {
    const dir = freshJournalDir()
    process.env.CI = 'true'
    const entry = runtime.load(new URL('../../../test-support/guard-journal-isolation.global-setup.ts', import.meta.url)) as typeof Backstop
    const teardown = entry.default()
    simulateGrowth(dir)
    expect(() => teardown()).toThrow(/GUARD JOURNAL CHANGED/)
    expect(watchedJournalDirs()).toContain(join(isolatedHome, '.local', 'state', 'wt-guard-journal'))
  })

  it.each([undefined, '', '0', 'false', 'FALSE', '1', 'true'])('classifies the CI signal %j', (value) => {
    const dir = freshJournalDir()
    process.env.CI = value
    delete process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT
    const teardown = setup()
    simulateGrowth(dir)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    if (value === '1' || value === 'true') expect(teardown).toThrow(/GUARD JOURNAL CHANGED/)
    else { expect(teardown).not.toThrow(); expect(warning).toHaveBeenCalledOnce() }
  })
})
