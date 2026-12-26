import path from 'node:path'
import * as filesystem from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { FixtureMap, fixtureKey, fixturePaths } from '../../../test-support/fixture-paths.mjs'
import { virtualPath } from '../../../test-support/virtual-path.mjs'
import * as synchronousScript from '../../../test-support/synchronous-script.js'
import * as memory from '../../../test-support/memory-files.js'
import { memoryFiles } from './helpers/memory-files.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { isolatedModule } from './helpers/isolated-module.js'

afterEach(() => { vi.doUnmock('node:path'); vi.doUnmock('node:fs'); vi.resetModules() })

it.each([['posix', path.posix, '/checkout/plugin/'], ['win32', path.win32, 'D:\\checkout\\plugin\\']] as const)(
  '%s keeps the exact repository root and metadata parent on the host volume', (_name, paths, root) => {
    const api = virtualPath(() => '/fixture', root, paths)
    const parent = api.dirname(paths.join(root, 'bin', 'lib', 'plugin-data-dir.mjs'))
    const plugin = api.join(parent, '..', '..')
    expect(api.join(plugin, '.claude-plugin', 'plugin.json')).toBe(paths.join(root, '.claude-plugin', 'plugin.json'))
    expect(api.join(`${root.replace(/[\\/]$/, '')}-other`, 'data')).not.toContain('D:')
  })

it.each([['posix', path.posix, '/scratch'], ['win32', path.win32, 'D:\\scratch']] as const)(
  '%s fixture roots and encoded URLs round trip without host cwd', (_name, paths, cwd) => {
    const f = fixturePaths(paths, cwd)
    expect(fileURLToPath(f.url('space #é.mjs'), { windows: paths.sep === '\\' })).toBe(f.file('space #é.mjs'))
    expect(paths.isAbsolute(f.root)).toBe(true)
    expect(fixtureKey(f.file('nested', 'data'))).toBe('/scratch/fixture/nested/data')
  })

it('a Windows checkout gives relative paths that split on the separator the double announces', () => {
  const api = virtualPath(() => '/fixture', 'D:\\checkout\\', path.win32)
  expect(api.relative('D:\\checkout\\plugin', 'D:\\checkout\\plugin\\bin\\hook.mjs').split(api.sep)).toEqual(['bin', 'hook.mjs'])
  expect(api.relative('D:\\checkout\\plugin', 'D:\\checkout\\other\\hook.mjs').split(api.sep)).toEqual(['..', 'other', 'hook.mjs'])
})

it('Windows synchronous CLI output retains the native observer filename', () => {
  const f = fixturePaths(path.win32, 'D:\\scratch', 'pairing')
  const directory = f.file('session', 'subagents')
  memory.mkdirSync(directory, { recursive: true })
  try {
    memory.writeFileSync(path.win32.join(directory, 'agent-observed.meta.json'), '{"observerTaskId":"watcher"}')
    memory.writeFileSync(path.win32.join(directory, 'agent-watcher.meta.json'), '{"isObserver":true}')
    const script = fileURLToPath(new URL('../../../../plugin/bin/wt-check-observer-pairing.mjs', import.meta.url))
    const output = synchronousScript.execFileSync(process.execPath, [script, '--subagents-dir', directory, '--agent-id', 'observed', '--retry-ms', '0'],
      { encoding: 'utf8', paths: path.win32 })
    expect(JSON.parse(output).observerFile).toBe(path.win32.join(directory, 'agent-watcher.meta.json'))
  } finally { memory.rmSync(f.root, { recursive: true, force: true }) }
})

it('Windows missing-parent errors name the native resolved identity', async () => {
  const paths = { ...path.win32, resolve: (...parts: string[]) => path.win32.resolve('D:\\fixture', ...parts) }
  vi.doMock('node:path', () => ({ ...paths, default: paths }))
  const { createWalkMemory } = await import('./helpers/walk-memory.js')
  expect(() => createWalkMemory().fs.writeFileSync('D:\\missing\\file', 'x')).toThrow('missing: D:\\missing')
})

it('Windows quota sleep-log writes remain visible through the fixture lookup', () => {
  const files = new FixtureMap<string, string>()
  files.set(path.win32.resolve('D:\\fixture', '/fixture/sleep.log'), '0\n0\n')
  expect(files.get('/fixture/sleep.log')?.trim().split('\n')).toHaveLength(2)
})

it('Windows maildir fault predicates use the same separators as the virtual runtime', () => {
  const api = virtualPath(() => '/fixture', 'D:\\checkout\\')
  const destination = api.join('/fixture/events', 'done', 'event.json')
  expect(destination.includes(`${api.sep}done${api.sep}`)).toBe(true)
})

it('Windows controller fixture URLs are absolute and its claim has one winner', () => {
  const f = fixturePaths(path.win32, 'D:\\scratch'), { fs } = memoryFiles()
  const directory = fileURLToPath(f.url('control'), { windows: true })
  fs.mkdirSync(directory, { recursive: true })
  const claim = moduleSandbox({ 'node:fs': { mkdirSync: fs.mkdirSync, rmdirSync: fs.rmSync }, 'node:path': path.win32 }, {}).load(
    fileURLToPath(new URL('../../../../plugin/bin/lib/host/artifact-control-claim.mjs', import.meta.url))) as {
    acquireArtifactControlClaim: (directory: string) => (() => void) | null
  }
  const release = claim.acquireArtifactControlClaim(directory)
  expect(release).toBeTypeOf('function')
  expect(claim.acquireArtifactControlClaim(directory)).toBeNull()
  release!()
})

it('deep status wire fixtures publish even when the runtime stringify stack is small', async () => {
  const fs = filesystem
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'deep-ticket-'))
  const { takeTicket } = moduleSandbox({ 'node:fs': fs, 'node:crypto': {
    randomUUID: () => { throw new Error('ticket publication must not request a random identity') },
  }, './suite-lock-saved-identity.mjs': {} }, {}).load(fileURLToPath(new URL('./helpers/deep-status-ticket.ts', import.meta.url))) as {
    takeTicket: (directory: string, record: object) => number
  }
  const nested = '{"nested":'.repeat(2000) + '"leaf"' + '}'.repeat(2000)
  const stringify = JSON.stringify
  const limited = vi.spyOn(JSON, 'stringify').mockImplementation((value) => {
    if (value && typeof value === 'object' && 'metadata' in value) throw new RangeError('synthetic small stringify stack')
    return stringify(value)
  })
  try {
    const number = takeTicket(directory, { pid: 42, metadata: JSON.parse(nested) })
    const raw = fs.readFileSync(path.join(directory, `${String(number).padStart(16, '0')}.json`), 'utf8')
    expect(raw).toContain(nested)
    expect(JSON.parse(raw).pid).toBe(42)
  } finally { limited.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }) }
})

it('Windows gate repository discovery accepts a canonical spelling after init through an alias', async () => {
  const paths = { ...path.win32, resolve: (...parts: string[]) => path.win32.resolve('D:\\fixture', ...parts) }
  vi.doMock('node:path', () => ({ ...paths, default: paths }))
  vi.doMock('node:fs', () => ({ realpathSync: Object.assign(
    (file: string) => file.replace('SHORT~1', 'canonical'), { native: (file: string) => file.replace('SHORT~1', 'canonical') }) }))
  const { fixtureGit } = await import('./helpers/gate-repository-fixture.js')
  fixtureGit('D:\\SHORT~1\\repo', ['init'])
  expect(fixtureGit('D:\\canonical\\repo', ['rev-parse', '--show-toplevel'])).toBe('D:\\SHORT~1\\repo\n')
})

it('the legacy waiter compares its directory against the canonical caller path', async () => {
  const alias = '/fixture/alias', canonical = '/fixture/canonical'
  const fs = { realpathSync: () => canonical }
  const { laneWaitResult } = await isolatedModule(new URL('./helpers/lane-wait-unit.mjs', import.meta.url), {
    'node:assert/strict': await import('node:assert/strict'), 'node:fs': fs, 'node:path': path.posix,
    './in-process-cli.mjs': { inProcessCli: (_url: URL, options: { modules: Record<string, unknown> }) => {
      const core = options.modules['./lib/lane-supervisor-core.mjs'] as { legacySupervision: (directory: string) => unknown }
      expect(core.legacySupervision(canonical)).toEqual([{}])
      return { status: 2 }
    } },
  }, { URL, Date }) as { laneWaitResult: (args: string[], options: object) => unknown }
  expect(laneWaitResult(['--dir', alias], { legacy: true, root: '/fixture/state' })).toEqual({ status: 2 })
})
