import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { checkSpawningTestFiles, scanNativeHookTestImports, scanSpawningTestFiles, spawningTestFiles } from '../spawning-test-files.mjs'
import { laneSandboxContext, noteInsideLaneSandbox } from '../../test-support/lane-sandbox-context.js'
import { scanAmbientState } from '../ambient-state-census.mjs'
import { scanFixedWaits } from '../fixed-wait-census.mjs'

const root = resolve(import.meta.dirname, '../..')
function omittedExportEntries(stale: string[], testName: string): string[] {
  const context = laneSandboxContext()
  if (!context.inside) return []
  const committed = spawnSync('git', ['show', 'HEAD:toolkit/scripts/spawning-test-files.mjs'], { cwd: resolve(root, '..'), encoding: 'utf8' })
  if (committed.status !== 0) return []
  return stale.filter((file) => {
    if (!committed.stdout.includes(`'${file}'`)) return false
    if (existsSync(resolve(root, file))) return false
    // Include HEAD as well as the index: deleting a tracked file must still fail this lock.
    const tracked = spawnSync('git', ['ls-files', '--with-tree=HEAD', '--error-unmatch', '--', `toolkit/${file}`], { cwd: resolve(root, '..'), encoding: 'utf8' })
    if (tracked.status !== 1) return false
    noteInsideLaneSandbox(`spawning-test-files.test.ts > ${testName}`, `configured entry present in the committed scheduling list but absent on disk and from git ls-files at HEAD: ${file}`, context)
    return true
  })
}

// A synchronous scan of every test file in the repository: seconds when idle, far longer beside a full
// suite. The default 20 s cap timed out once under that load (certification c4, 2026-09-18).
const WHOLE_TREE_SCAN_TIMEOUT_MS = 120_000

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
    expect(spawning).toContain('packages/build/test/launcher-routing.test.ts')
    const wrapper = readFileSync(resolve(root, 'packages/build/test/launcher-routing.test.ts'), 'utf8')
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
