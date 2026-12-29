import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, tmpdir, lotFiles } from '../../packages/build/test/helpers/lot11-memory-files.js'
import { moduleSandbox } from '../../packages/build/test/helpers/module-sandbox.js'
import { resolve } from 'node:path'
const scanner = moduleSandbox({ 'node:fs': lotFiles }, { process: { argv: [], env: {}, cwd: () => '/virtual' } })
const { checkSpawningTestFiles, scanNativeHookTestImports, scanSpawningTestFiles, spawningTestFiles } = scanner.load(new URL('../spawning-test-files.mjs', import.meta.url)) as typeof import('../spawning-test-files.mjs')
const { scanAmbientState } = scanner.load(new URL('../ambient-state-census.mjs', import.meta.url)) as typeof import('../ambient-state-census.mjs')
const { scanFixedWaits } = scanner.load(new URL('../fixed-wait-census.mjs', import.meta.url)) as typeof import('../fixed-wait-census.mjs')

const root = resolve(import.meta.dirname, '../..')
function omittedExportEntries(stale: string[], testName: string): string[] {
  // The inventory is derived from the current tree: no committed-list omissions exist.
  void stale; void testName
  return []
}

// A synchronous scan of every test file in the repository: seconds when idle, far longer beside a full
// suite. The default 20 s cap timed out once under that load (certification c4, 2026-09-18).
const WHOLE_TREE_SCAN_TIMEOUT_MS = 120_000

describe('derived process-spawning inventory', () => {
  it('derives the exported sorted inventory from the repository scanner, without committed entries', () => {
    const source = readFileSync(resolve(root, 'scripts/spawning-test-files.mjs'), 'utf8')
    expect(source).toMatch(/export const spawningTestFiles = scanSpawningTestFiles\(\)/)
    expect(spawningTestFiles).toEqual(scanSpawningTestFiles())
    expect(spawningTestFiles).toEqual([...new Set(spawningTestFiles)].sort())
  }, WHOLE_TREE_SCAN_TIMEOUT_MS)

  it('rejects a deliberately stale entry for a file that no longer spawns', () => {
    const fixture = schedulingFixture()
    try {
      writeFileSync(resolve(fixture, 'scripts/test/plain.test.ts'), 'export {}')
      expect(checkSpawningTestFiles(fixture, ['scripts/test/plain.test.ts'])).toEqual({
        found: [], missing: [], stale: ['scripts/test/plain.test.ts'],
      })
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  })

  it('rejects a spawning file missing from a supplied scheduling list', () => {
    const fixture = schedulingFixture()
    try {
      writeFileSync(resolve(fixture, 'scripts/test/child.test.ts'), "import { spawn } from 'node:child_process'; spawn('node')")
      expect(checkSpawningTestFiles(fixture, [])).toEqual({
        found: ['scripts/test/child.test.ts'], missing: ['scripts/test/child.test.ts'], stale: [],
      })
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  })
})

function schedulingFixture(): string {
  const fixture = mkdtempSync(resolve(tmpdir(), 'scheduling-inventory-'))
  for (const dir of ['packages', 'examples/test', 'scripts/test']) mkdirSync(resolve(fixture, dir), { recursive: true })
  return fixture
}

describe('derived scheduling consumers', () => {
  it('keeps the existing project population and ordering from the sorted scanner output', async () => {
    const config = (await import('../../vitest.config.mts')).default
    const projects = config.test?.projects as Array<{ test: { name: string; include: string[]; exclude?: string[] } }>
    const found = scanSpawningTestFiles()
    expect(projects.find(({ test }) => test.name === 'parallel')!.test.exclude).toEqual([...found, 'packages/build/test/what-is-running.test.ts'])
    expect(projects.find(({ test }) => test.name === 'process-spawning')!.test.include).toEqual(
      found.filter(file => !file.endsWith('.mjs') && file !== 'packages/build/test/what-is-running.test.ts'),
    )
  }, WHOLE_TREE_SCAN_TIMEOUT_MS)

  it('includes independent test additions together without editing a scheduling list', () => {
    const fixture = schedulingFixture()
    try {
      const source = "import { spawn } from 'node:child_process'; spawn('node')"
      writeFileSync(resolve(fixture, 'scripts/test/z.test.ts'), source)
      writeFileSync(resolve(fixture, 'scripts/test/a.test.ts'), source)
      expect(scanSpawningTestFiles(fixture)).toEqual(['scripts/test/a.test.ts', 'scripts/test/z.test.ts'])
      const entries = scanSpawningTestFiles(fixture)
      expect(checkSpawningTestFiles(fixture, entries)).toEqual({ found: entries, missing: [], stale: [] })
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  })
})

describe('process-spawning test scheduling', () => {
  it('keeps audited hook and plugin-bin children on bounded imports, including generated fixture source', () => {
    expect(scanNativeHookTestImports()).toEqual([])
  })

  it.each(['spawnSync', 'execFileSync'].flatMap(method => [
    [method, '../../../test-support/bounded-hook-spawn.mjs'],
    [method, '../../test-support/bounded-hook-spawn.mjs'],
  ]))('retains scheduling and audit detection through bounded %s from %s', (method, boundedModule) => {
    const fixture = mkdtempSync(resolve(tmpdir(), 'bounded-spawn-census-'))
    try {
      for (const dir of ['packages/build/test', 'examples/test', 'scripts/test']) mkdirSync(resolve(fixture, dir), { recursive: true })
      const file = resolve(fixture, 'packages/build/test/hook.test.ts')
      const source = (module: string) => `import { ${method} as run } from '${module}'\nrun('node', ['hook.mjs'], { env: { ...process.env }, timeout: 1000 })\n`
      writeFileSync(file, source('node:child_process'))
      const before = [scanSpawningTestFiles(fixture), scanAmbientState(fixture), scanFixedWaits(fixture)]
      expect(before[0]).toEqual(['packages/build/test/hook.test.ts'])
      expect(before[1]).toHaveLength(1)
      expect(before[2]).toHaveLength(1)
      writeFileSync(file, source(boundedModule))
      expect([scanSpawningTestFiles(fixture), scanAmbientState(fixture), scanFixedWaits(fixture)]).toEqual(before)
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  })
})

describe('standalone Node test scheduling', () => {
  it('schedules standalone Node tests through their Vitest wrapper only', async () => {
    const config = (await import('../../vitest.config.mts')).default
    const projects = config.test?.projects as Array<{ test: { name: string; include: string[] } }>
    const spawning = projects.find(({ test }) => test.name === 'process-spawning')!.test.include
    const standalone = spawningTestFiles.filter((file) => file.endsWith('.node.test.mjs'))
    expect(standalone.length).toBeGreaterThan(0)
    expect(spawning.filter((file) => file.endsWith('.node.test.mjs'))).toEqual([])
    expect(spawning).toContain('packages/build/test/launcher-routing.integration.test.ts')
    const wrapper = readFileSync(resolve(root, 'packages/build/test/launcher-routing.integration.test.ts'), 'utf8')
    const names = wrapper.match(/it\.each\(\[([\s\S]*?)\]\)/)?.[1]
    expect(names, 'wrapper must declare its standalone Node test names').toBeDefined()
    const wrapped = [...names!.matchAll(/'([^']+)'/g)]
      .map(([, name]) => `packages/build/test/${name}.node.test.mjs`)
    expect(new Set(wrapped), 'wrapper must run exactly the standalone spawning inventory').toEqual(new Set(standalone))
  })
})

describe('process-spawning scheduling inventory', () => {
  it('does not exempt a nonexistent entry absent from the committed scheduling list', (ctx) => {
    const file = 'packages/build/test/nonexistent-scheduling-entry.test.ts'
    expect(existsSync(resolve(root, file))).toBe(false)
    expect(omittedExportEntries([file], ctx.task.name)).toEqual([])
  })

  it('keeps every mechanically detected test in the scheduling policy', (ctx) => {
    const result = checkSpawningTestFiles()
    expect(result.missing, `Add these files to spawningTestFiles:\n${result.missing.join('\n')}`).toEqual([])
    const omitted = omittedExportEntries(result.stale, ctx.task.name)
    const stale = result.stale.filter((file) => !omitted.includes(file))
    expect(stale, `Remove these stale files from spawningTestFiles:\n${stale.join('\n')}`).toEqual([])
    expect(scanSpawningTestFiles()).toEqual(spawningTestFiles.filter((file) => !omitted.includes(file)))
  }, WHOLE_TREE_SCAN_TIMEOUT_MS)
})

const bindingCensusCases = [
  ['parenthesized namespace receiver', "import * as cp from 'node:child_process'; (cp).spawn('node')", true],
  ['parenthesized default receiver', "import cp from 'node:child_process'; (cp).spawn('node')", true],
  ['parenthesized namespace callee', "import * as cp from 'node:child_process'; (cp.spawn)('node')", true],
  ['parenthesized direct callee', "import { spawn } from 'node:child_process'; (spawn)('node')", true],
  ['bracket namespace call', "import * as cp from 'node:child_process'; cp['spawn']('node')", true],
  ['wrapped bracket default call', "import cp from 'child_process'; ((cp)['execFile'])('node')", true],
  ['dynamic bracket call', "import * as cp from 'node:child_process'; cp[method]('node')", false],
  ['non-process bracket call', "import * as cp from 'node:fs'; cp['spawn']('node')", false],
  ['import-equals call', "import cp = require('node:child_process'); cp.spawn('node')", true],
  ['export import-equals call', "export import cp = require('child_process'); cp.spawnSync('node')", true],
  ['import-equals destructure', "import cp = require('node:child_process'); const { spawn: run } = cp; run('node')", true],
  ['type-only import-equals', "import type cp = require('node:child_process'); cp.spawn('node')", false],
  ['non-process import-equals', "import cp = require('node:fs'); cp.spawn('node')", false],
  ['type-only named import clause', "import type { spawn } from 'node:child_process'; spawn('node')", false],
  ['type-only named import specifier', "import { type spawn as run } from 'node:child_process'; run('node')", false],
  ['mixed named value import', "import { type spawn, execFile as run } from 'node:child_process'; run('node')", true],
  // An unawaited import still counts: a callback can reuse its name for the resolved module.
  ['unawaited dynamic import member counts conservatively', "const cp = import('node:child_process'); cp.spawn('node')", true],
  ['unawaited dynamic import destructure counts conservatively', "const { spawn } = import('node:child_process'); spawn('node')", true],
  ['promise callback reusing the import name', "const cp = import('node:child_process'); await cp.then(cp => cp.spawnSync('node'))", true],
  ['Promise.resolve-wrapped dynamic import destructure', "const { spawnSync } = await Promise.resolve(await import('node:child_process')); spawnSync('node')", true],
  ['Promise.resolve-wrapped import beside a same-name type-only import', "import type { spawnSync } from 'node:child_process'; async function run() { const { spawnSync } = await Promise.resolve(await import('node:child_process')); spawnSync('node') }", true],
  ['namespace sync destructure', "import * as cp from 'node:child_process'; const { spawnSync } = cp; spawnSync('node')", true],
  ['default async destructure', "import cp from 'child_process'; const { spawn } = cp; spawn('node')", true],
  ['default sync member', "import cp from 'node:child_process'; cp.execFileSync('node')", true],
  ['require async destructure', "const cp = require('node:child_process'); const { execFile } = cp; execFile('node')", true],
  ['awaited import sync destructure', "const cp = await import('node:child_process'); const { execSync } = cp; execSync('node')", true],
  ['renamed namespace destructure', "import * as cp from 'node:child_process'; const { spawnSync: run } = cp; run('node')", true],
  ['destructure before namespace declaration', "function run() { const { spawnSync } = cp; spawnSync('node') } const cp = require('node:child_process'); run()", true],
  ['direct require control', "const { spawnSync } = require('node:child_process'); spawnSync('node')", true],
  ['non-process module', "const cp = require('node:fs'); const { spawnSync } = cp; spawnSync('node')", false],
  ['local object', "const cp = { spawn() {} }; const { spawn } = cp; spawn('node')", false],
  ['non-process export', "import * as cp from 'node:child_process'; const { ChildProcess } = cp; ChildProcess()", false],
  ['unused default destructure', "import cp from 'node:child_process'; const { spawnSync } = cp", false],
  ['type-only default import', "import type cp from 'node:child_process'; const { spawnSync } = cp; spawnSync('node')", false],
  ['type-only default member', "import type cp from 'node:child_process'; cp.spawnSync('node')", false],
  ['property access initializer', "import * as cp from 'node:child_process'; const { spawnSync } = cp.promises; spawnSync('node')", false],
  ['quoted namespace key', "import * as cp from 'node:child_process'; const { 'spawn': run } = cp; run('node')", true],
  ['computed require binding key', "const cp = require('node:child_process'); const { ['spawnSync']: run } = cp; run('node')", true],
  ['computed template key', "import cp from 'node:child_process'; const { [`execFile`]: run } = cp; run('node')", true],
  ['quoted direct require key', "const { 'spawn': run } = require('node:child_process'); run('node')", true],
  ['computed direct require key', "const { ['spawnSync']: run } = require('node:child_process'); run('node')", true],
  ['parenthesized binding initializer', "import * as cp from 'node:child_process'; const { spawn } = (cp); spawn('node')", true],
  ['as binding initializer', "import cp from 'node:child_process'; const { spawn } = cp as typeof cp; spawn('node')", true],
  ['non-null binding initializer', "import * as cp from 'node:child_process'; const { spawn } = cp!; spawn('node')", true],
  ['satisfies binding initializer', "import * as cp from 'node:child_process'; const { spawn } = cp satisfies X; spawn('node')", true],
  ['type assertion binding initializer', "import * as cp from 'node:child_process'; const { spawn } = <typeof cp>cp; spawn('node')", true],
  ['wrapped awaited module initializer', "const cp = (await import('node:child_process')); const { spawn } = cp; spawn('node')", true],
  ['wrapped awaited module expression', "export {}; const cp = await (import('node:child_process') as X); const { spawn } = cp; spawn('node')", true],
  ['nested wrappers direct require', "const { spawn } = ((require('node:child_process') as X)! satisfies X); spawn('node')", true],
  ['namespace rest binding', "import * as cp from 'node:child_process'; const { ...spawn } = cp; spawn()", false],
  ['direct require rest binding', "const { ...spawn } = require('node:child_process'); spawn()", false],
  ['type-only namespace import', "import type * as cp from 'node:child_process'; const { spawn } = cp; spawn('node')", false],
  ['type-only namespace member', "import type * as cp from 'node:child_process'; cp.spawn('node')", false],
  ['dynamic computed key', "import * as cp from 'node:child_process'; const { [method]: spawn } = cp; spawn('node')", false],
  ['interpolated computed key', "import * as cp from 'node:child_process'; const { [`spawn${suffix}`]: spawn } = cp; spawn('node')", false],
  ['quoted non-process export', "import * as cp from 'node:child_process'; const { 'ChildProcess': run } = cp; run()", false],
] as const

function scanBindingFixture(source: string): string[] {
  const fixture = mkdtempSync(resolve(tmpdir(), 'binding-spawn-census-'))
  try {
    for (const dir of ['packages', 'examples/test', 'scripts/test']) mkdirSync(resolve(fixture, dir), { recursive: true })
    writeFileSync(resolve(fixture, 'scripts/test/binding.test.ts'), source)
    return scanSpawningTestFiles(fixture)
  } finally { rmSync(fixture, { recursive: true, force: true }) }
}

describe('process functions destructured from module bindings', () => {
  it.each(bindingCensusCases)('%s', (_name, source, found) => {
    expect(scanBindingFixture(source)).toEqual(found ? ['scripts/test/binding.test.ts'] : [])
  })
})

describe('launcher unit and integration scheduling', () => {
  it.each([
    ["import { fixture } from './helpers/launcher-unit-fixtures.mjs'; fixture()", false],
    ["import { test, fresh } from './helpers/launcher-cases.mjs'; fresh()", false],
    ["import { integrationCases } from './helpers/launcher-cases.mjs'; await integrationCases()", true],
    ["import { fixture } from './helpers/launcher-unit-fixtures.mjs'; import { spawn } from 'node:child_process'; spawn('node')", true],
  ])('classifies explicit host entry %s', (source, spawning) => {
    expect(scanBindingFixture(source)).toEqual(spawning ? ['scripts/test/binding.test.ts'] : [])
  })
})

describe('published second-opinion launch scheduling', () => {
  it.each([
    ["import { documentedLaunch } from '../../../scripts/second-opinion-launch-e2e.mjs'; documentedLaunch(f)", true],
    ["import { runShell } from '../../../scripts/second-opinion-launch-lifecycle.mjs'; runShell(f, 'node', [])", true],
    ["import { windowsShortPath } from '../../../scripts/second-opinion-launch-e2e.mjs'; windowsShortPath(dir)", true],
    ["import { lifecycleUnit } from './helpers/second-opinion-lifecycle-unit.js'; lifecycleUnit()", false],
  ])('classifies shared launch helper %s', (source, spawning) => {
    expect(scanBindingFixture(source)).toEqual(spawning ? ['scripts/test/binding.test.ts'] : [])
  })
})
it('schedules real bundler identity and replay checks as process-spawning integration tests', () => {
  for (const file of [
    'packages/build/test/golden.integration.test.ts',
    'packages/build/test/golden-regeneration.integration.test.ts',
    'packages/build/test/replay.integration.test.ts',
    'packages/build/test/pipeline-artifact-identity.integration.test.ts',
    'packages/debugger/test/build-freshness.integration.test.ts',
  ]) expect(spawningTestFiles).toContain(file)
  expect(spawningTestFiles).not.toContain('packages/build/test/replay.test.ts')
})
