import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import coverageModule, { disableChildProcessCoverage, ranWholeSuite, runIsFiltered } from '../child-process-coverage-provider.mjs'
import { readTreeIdentity, writeCoverageStamp } from '../coverage-stamp.mjs'

const doubles = vi.hoisted(() => ({
  run: vi.fn(),
  enable: vi.fn((root: string) => ({ directory: `${root}/child-coverage` })),
  disable: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawnSync: doubles.run }))
vi.mock('../child-process-coverage-lifecycle.mjs', () => ({
  enableChildProcessCoverage: doubles.enable,
  disableChildProcessCoverage: doubles.disable,
}))

const roots: string[] = []
const commit = 'cccccccccccccccccccccccccccccccccccccccc'
const tree = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

// The provider reads WT_TEST_MODE from the environment when it stamps a run: any mode but `all` marks the run
// partial. A blocking or quarantine suite exports another mode, so every case pins `all`; a case that needs another
// mode passes it explicitly.
beforeEach(() => {
  vi.stubGlobal('process', Object.assign(Object.create(process), { env: { WT_TEST_MODE: 'all' } }))
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'))
  doubles.run.mockReset()
  doubles.enable.mockClear()
  doubles.disable.mockClear()
  doubles.run.mockImplementation((binary: string, args: string[], options: { cwd: string; encoding: string }) => {
    expect(binary).toBe('git')
    expect(options).toEqual({ cwd: expect.any(String), encoding: 'utf8' })
    expect(args[0]).toBe('--no-optional-locks')
    if (args[1] === 'rev-parse') {
      expect(args).toEqual(['--no-optional-locks', 'rev-parse', 'HEAD', 'HEAD^{tree}'])
      return { status: 0, stdout: `${commit}\n${tree}\n` }
    }
    expect(args).toEqual(['--no-optional-locks', 'status', '--porcelain'])
    return { status: 0, stdout: '' }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const readStamp = (directory: string) => JSON.parse(readFileSync(join(directory, 'coverage-stamp.json'), 'utf8'))

it('timestamps each stamp using the current clock value', () => {
  const reports = mkdtempSync(join(tmpdir(), 'wt-coverage-clock-'))
  roots.push(reports)
  const identity = { commit, tree, dirty: false }
  writeCoverageStamp(reports, { start: identity, end: identity, filtered: false })
  expect(readStamp(reports).generatedAt).toBe('2026-01-15T12:00:00.000Z')
  vi.advanceTimersByTime(1250)
  writeCoverageStamp(reports, { start: identity, end: identity, filtered: false })
  expect(readStamp(reports).generatedAt).toBe('2026-01-15T12:00:01.250Z')
})

it.each([undefined, '', 'all', 'quarantine'])('keeps nullish test-mode semantics for %s', mode => {
  expect(runIsFiltered({ filenamePattern: undefined, config: {} }, { WT_TEST_MODE: mode })).toBe(mode === '' || mode === 'quarantine')
})

function repoWithOneCommit() {
  const repo = mkdtempSync(join(tmpdir(), 'wt-coverage-stamp-'))
  roots.push(repo)
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  return repo
}

describe('coverage provenance stamp', () => {
  it('records the commit and tree the coverage measured, and whether the tree was uncommitted', () => {
    const repo = repoWithOneCommit()
    // Reports live outside the fixture; the scripted Git status alone selects dirtiness.
    const reports = mkdtempSync(join(tmpdir(), 'wt-coverage-stamp-reports-'))
    roots.push(reports)

    const clean = readTreeIdentity(repo)
    expect(clean).toEqual({ commit, tree, dirty: false })
    writeCoverageStamp(reports, { start: clean, end: readTreeIdentity(repo), filtered: false })
    expect(readStamp(reports)).toMatchObject({ commit, tree, dirty: false, filtered: false })

    writeFileSync(join(repo, 'a.txt'), 'changed\n')
    doubles.run.mockReturnValueOnce({ status: 0, stdout: `${commit}\n${tree}\n` })
    doubles.run.mockReturnValueOnce({ status: 0, stdout: ' M a.txt\n' })
    writeCoverageStamp(reports, { start: clean, end: readTreeIdentity(repo), filtered: false })
    expect(readStamp(reports)).toMatchObject({ commit, tree, dirty: true })
  })

  it('records no tree when HEAD moved while the suite ran', () => {
    const repo = repoWithOneCommit()
    const start = readTreeIdentity(repo)
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    doubles.run.mockReturnValueOnce({ status: 0, stdout: `${'d'.repeat(40)}\n${'b'.repeat(40)}\n` })
    doubles.run.mockReturnValueOnce({ status: 0, stdout: '' })
    const reports = join(repo, 'reports')
    writeCoverageStamp(reports, { start, end: readTreeIdentity(repo), filtered: false })
    expect(readStamp(reports)).toMatchObject({ commit: null, tree: null })
  })

  it('writes an unreadable tree as null instead of failing the coverage run', () => {
    const outside = mkdtempSync(join(tmpdir(), 'wt-coverage-stamp-norepo-'))
    roots.push(outside)
    doubles.run.mockReturnValue({ status: 128, stdout: '' })
    const identity = readTreeIdentity(outside)
    expect(identity).toEqual({ commit: null, tree: null, dirty: null })
    expect(() => writeCoverageStamp(outside, { start: identity, end: identity, filtered: false })).not.toThrow()
    expect(readStamp(outside).tree).toBeNull()
  })
})

describe('coverage provenance stamp run classification and write failures', () => {
  it('classifies a filtered run from the Vitest context and the test mode', () => {
    const ctx = (over: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({ filenamePattern: undefined, config: { project: [], changed: false, cliExclude: null, ...config }, ...over })
    expect(runIsFiltered(ctx(), {})).toBe(false)
    expect(runIsFiltered(ctx(), { WT_TEST_MODE: 'all' })).toBe(false)
    expect(runIsFiltered(ctx({ filenamePattern: ['quality'] }), {})).toBe(true)
    for (const config of [
      { testNamePattern: /x/ }, { project: ['parallel'] }, { shard: { index: 1, count: 2 } }, { changed: 'HEAD~1' },
      { related: ['a.ts'] }, { cliExclude: ['b.test.ts'] }, { coverage: { changed: 'main' } },
    ]) expect(runIsFiltered(ctx({}, config), {}), JSON.stringify(config)).toBe(true)
    expect(runIsFiltered(ctx(), { WT_TEST_MODE: 'quarantine' })).toBe(true)
    expect(runIsFiltered({ config: { project: [] } }, {})).toBeNull()
  })

  it('removes an older stamp when the new one cannot be written', () => {
    const reports = mkdtempSync(join(tmpdir(), 'wt-coverage-stamp-blocked-'))
    roots.push(reports)
    // A directory where the stamp file belongs makes the write fail.
    mkdirSync(join(reports, 'coverage-stamp.json', 'older'), { recursive: true })
    const identity = { commit: 'c'.repeat(40), tree: 'a'.repeat(40), dirty: false }
    expect(() => writeCoverageStamp(reports, { start: identity, end: identity, filtered: false })).not.toThrow()
    expect(existsSync(join(reports, 'coverage-stamp.json'))).toBe(false)
  })
})

describe('whole-suite check', () => {
  const spec = (project: string, moduleId: string) => ({ project: { name: project }, moduleId })
  const ctxRunning = (ran: Array<[string, string]>, suite: ReturnType<typeof spec>[]) => ({
    state: { getFiles: () => ran.map(([projectName, filepath]) => ({ projectName, filepath })) },
    globTestSpecifications: async () => suite,
  })

  it('is true only when every test file of every project ran', async () => {
    const suite = [spec('unit', '/s/a.test.ts'), spec('unit', '/s/b.test.ts'), spec('spawn', '/s/a.test.ts')]
    expect(await ranWholeSuite(ctxRunning([['unit', '/s/a.test.ts'], ['unit', '/s/b.test.ts'], ['spawn', '/s/a.test.ts']], suite))).toBe(true)
    // A shard, a bail or any selection: one file of one project did not run.
    expect(await ranWholeSuite(ctxRunning([['unit', '/s/a.test.ts'], ['unit', '/s/b.test.ts']], suite))).toBe(false)
    expect(await ranWholeSuite(ctxRunning([], []))).toBe(false)
  })

  it('is unknown when Vitest cannot answer', async () => {
    expect(await ranWholeSuite({})).toBeNull()
    expect(await ranWholeSuite({ state: { getFiles: () => [] }, globTestSpecifications: async () => { throw new Error('no') } })).toBeNull()
  })
})

async function providerIn(root: string) {
  const provider = await coverageModule.getProvider() as unknown as Record<string, unknown>
  // Outside the repository, as `.lane/` is ignored in the real one: the reports must not make the tree dirty.
  const scratch = mkdtempSync(join(tmpdir(), 'wt-coverage-provider-reports-'))
  roots.push(scratch)
  const reports = join(scratch, 'reports')
  const coverageFiles = join(scratch, 'coverage-files')
  mkdirSync(coverageFiles)
  mkdirSync(reports)
  writeFileSync(join(reports, 'coverage-summary.json'), '{}')
  Object.assign(provider, {
    options: { reportsDirectory: reports },
    coverageFilesDirectory: coverageFiles,
    ctx: {
      filenamePattern: undefined,
      config: { root, project: [] },
      state: { getFiles: () => [{ projectName: 'unit', filepath: '/suite/a.test.ts' }] },
      globTestSpecifications: async () => [{ project: { name: 'unit' }, moduleId: '/suite/a.test.ts' }],
    },
    treeAtStart: readTreeIdentity(root),
    generateReports: async () => {},
  })
  return { provider: provider as { reportCoverage: (map: unknown, options: unknown) => Promise<void>, mergeReports: (maps: unknown[]) => Promise<void> }, reports }
}

describe('coverage provider stamping', () => {
  it('stamps the reports of an unfiltered run with the tree it measured', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-coverage-provider-'))
    roots.push(root)
    const { provider, reports } = await providerIn(root)
    await provider.reportCoverage(undefined, { allTestsRun: true })
    const stamp = JSON.parse(readFileSync(join(reports, 'coverage-stamp.json'), 'utf8'))
    expect(stamp.tree).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(stamp).toMatchObject({ dirty: false, filtered: false })
  })

  it('stamps a run that left a test file unrun as partial', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-coverage-provider-partial-'))
    roots.push(root)
    const { provider, reports } = await providerIn(root)
    const ctx = (provider as unknown as { ctx: Record<string, unknown> }).ctx
    ctx.globTestSpecifications = async () => [{ project: { name: 'unit' }, moduleId: '/suite/a.test.ts' }, { project: { name: 'unit' }, moduleId: '/suite/b.test.ts' }]
    await provider.reportCoverage(undefined, { allTestsRun: true })
    expect(JSON.parse(readFileSync(join(reports, 'coverage-stamp.json'), 'utf8')).filtered).toBe(true)
  })
})

describe('coverage provider stamping initialization and merged reports', () => {
  it('removes an older stamp when a coverage run starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-coverage-provider-init-'))
    roots.push(root)
    const reports = join(root, 'reports')
    mkdirSync(reports)
    writeFileSync(join(reports, 'coverage-stamp.json'), '{"tree":"older"}')
    const provider = await coverageModule.getProvider() as unknown as { initialize: (ctx: unknown) => void, childInstrument: unknown }
    const base = Object.getPrototypeOf(Object.getPrototypeOf(provider))
    const spy = vi.spyOn(base, 'initialize').mockImplementation(function (this: { options: unknown }) {
      this.options = { reportsDirectory: reports }
    })
    try {
      provider.initialize({ config: { root } })
      expect(doubles.enable).toHaveBeenCalledWith(root)
      expect(provider.childInstrument).toEqual({ directory: `${root}/child-coverage` })
    } finally {
      spy.mockRestore()
      disableChildProcessCoverage(provider.childInstrument as never)
    }
    expect(existsSync(join(reports, 'coverage-stamp.json'))).toBe(false)
  })

  it('stamps merged reports as unknown, so quality.mjs refuses them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-coverage-provider-merge-'))
    roots.push(root)
    const { provider, reports } = await providerIn(root)
    await provider.mergeReports([])
    expect(JSON.parse(readFileSync(join(reports, 'coverage-stamp.json'), 'utf8')).filtered).toBeNull()
  })
})
