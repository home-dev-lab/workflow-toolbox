import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { describe, expect, it, vi } from 'vitest'
import { inProcessCli } from '../../packages/build/test/helpers/in-process-cli.mjs'
// @ts-expect-error -- shared source loader has no declarations
import { sourceFunctions } from '../../test-support/source-functions.mjs'
import { appendTo } from '../../test-support/captured-output.mjs'

vi.mock('../git-ignored-inputs.mjs', () => ({ eslintGitIgnores: () => ({ ignores: [] }) }))
vi.mock('eslint', async (original) => {
  const real = await original<typeof import('eslint')>()
  return { ...real, ESLint: class extends real.ESLint {
    constructor(options: ESLint.Options) {
      super({ ...options, overrideConfigFile: true, overrideConfig: config.default })
    }
  } }
})
vi.mock('node:child_process', () => ({ spawnSync: vi.fn(() => ({ status: 0,
  stdout: 'toolkit/scripts/lint-scope.mjs\0plugins/wt-deep-search/check.mjs\0plugins/wt-secret-guard/check.js\0probes/host-platform/check.mjs\0plugin/bin/lib/vendor/yaml.mjs\0plugin/bin/git-hooks/pre-push\0',
})) }))

// @ts-expect-error -- plain .mjs script without declarations
import * as scope from '../lint-scope.mjs'
// @ts-expect-error -- plain .mjs gate without declarations
import * as lint from '../lint-gate.mjs'
// @ts-expect-error -- plain .mjs gate without declarations
import * as quality from '../quality-root-gate.mjs'
// @ts-expect-error -- plain .mjs config without declarations
import * as config from '../../eslint.config.mjs'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const require = createRequire(import.meta.url)
// ESLint's own glob implementation, with the same dot-inclusive matching options.
const { minimatch } = createRequire(require.resolve('eslint'))('minimatch') as {
  minimatch: (path: string, glob: string, options: { dot: boolean }) => boolean
}
type Pass = { name: string; gate: string; cwd: string; targets: string[] }
type GateResult = { status: number | null; signal?: string; error?: { message: string } }

function diagnosticRun(result: GateResult, failedAt: number, write: (text: string) => void) {
  let count = 0
  return (command: string, args: string[], options: object) => {
    expect(options).toMatchObject({ stdio: 'inherit' })
    write(`STAGE=${JSON.stringify([command, ...args])}\n`)
    return count++ === failedAt ? result : { status: 0 }
  }
}

async function runDiagnosticGate(script: string, kind: string[], result: GateResult, failedAt = 0, areaErrors = 0) {
  let stdout = '', stderr = ''
  const run = diagnosticRun(result, failedAt, (text) => { stdout += text })
  const target = new URL(`../${script}`, import.meta.url)
  if (script === 'script-gates.mjs') {
    const output = inProcessCli(target, { args: kind, modules: {
      'node:child_process': { spawnSync: run },
      '../../plugin/bin/lib/suite-lock.mjs': { spawnNeedsShell: () => false },
    } })
    return { ...output, stdout }
  }
  const process = { execPath: '/fixture/node', exitCode: 0,
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  class Linter {
    async lintFiles() { return [{ warningCount: 30, errorCount: areaErrors }] }
    async loadFormatter() { return { format: () => '' } }
  }
  const functions = sourceFunctions(target, ['runAreaPass', 'run', 'qualityExitCode', 'main'], {
    process, spawnSync: run, root: ROOT, resolve: join, ESLint: Linter, GATE_PASSES: scope.GATE_PASSES,
  })
  await functions.main(kind[0])
  return { status: process.exitCode, stdout, stderr }
}

const QUALITY_STAGES = ['scripts/skill-size-check.mjs', 'quality:lint', 'quality:changed', 'quality:host', 'quality:dup', 'quality:dead', 'quality:deps']

describe('quality failure diagnostics', () => {
  it.each(QUALITY_STAGES)('names the failing quality stage %s and stops there', async (stage) => {
    const index = QUALITY_STAGES.indexOf(stage)
    const result = await runDiagnosticGate('script-gates.mjs', ['quality'], { status: 7 }, index)
    expect(result.status, result.stderr).toBe(7)
    expect(result.stderr.trim().split('\n').at(-1)).toContain(`${stage} (exit code 7)`)
    expect(result.stdout.trim().split('\n')).toHaveLength(index + 1)
  })

  it.each([
    { result: { status: null, error: { message: 'fixture command unavailable' } }, code: 2, reason: 'spawn error: fixture command unavailable' },
    { result: { status: null, signal: 'SIGTERM' }, code: 1, reason: 'signal SIGTERM' },
    { result: { status: null }, code: 1, reason: 'no exit status' },
  ])('names the stage and reason for abnormal termination: $reason', async ({ result: outcome, code, reason }) => {
    const result = await runDiagnosticGate('script-gates.mjs', ['quality'], outcome, 1)
    expect(result.status, result.stderr).toBe(code)
    expect(result.stderr.trim().split('\n').at(-1)).toContain(`quality:lint (${reason})`)
    expect(result.stdout.trim().split('\n')).toHaveLength(2)
  })

  it('keeps all seven successful stages green without a failure message', async () => {
    const result = await runDiagnosticGate('script-gates.mjs', ['quality'], { status: 0 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toHaveLength(7)
  })
})

describe('lint ratchet failure diagnostics', () => {
  it('summarizes the failed ratchet after printing the warning-only areas', async () => {
    const result = await runDiagnosticGate('quality-root-gate.mjs', ['lint'], { status: 1 })
    expect(result.status, result.stderr).toBe(1)
    expect(result.stdout).toContain('warn-only; a follow-up sets its ratchet')
    expect(result.stderr.trim().split('\n').at(-1)).toBe('quality:lint failed: ratchet (exit code 1; max-warnings 685)')
  })

  it('names correctness errors in every warn-first area', async () => {
    const result = await runDiagnosticGate('quality-root-gate.mjs', ['lint'], { status: 0 }, 0, 1)
    expect(result.status, result.stderr).toBe(1)
    for (const pass of scope.GATE_PASSES.filter((pass: Pass & { warnOnly?: boolean }) => pass.warnOnly)) {
      expect(result.stderr).toContain(`${pass.name} (1 errors)`)
    }
  })

  it('keeps area warnings advisory when the ratchet passes', async () => {
    const result = await runDiagnosticGate('quality-root-gate.mjs', ['lint'], { status: 0 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('30 warnings, 0 errors')
    expect(result.stderr).toBe('')
  })

  it('keeps run-ID validation within the warning ratchet', async () => {
    const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: join(ROOT, 'toolkit/eslint.config.mjs') })
    const results = await eslint.lintFiles(['plugin/bin/lib/crossos-dispatch.mjs'])
    const warnings = results.flatMap((result) => result.messages).filter((message) => message.ruleId === 'sonarjs/concise-regex')
    expect(warnings, 'run-ID digit class must not consume a ratcheted warning').toEqual([])
  })
})

describe('review locks for effective gate scope', () => {
  it('refuses an escaped tracked source using the default inventory runner', async () => {
    const run = vi.fn((command: string, args: string[], options: object) => {
      expect(command).toBe('git')
      expect(args).toEqual(['ls-files', '-z'])
      expect(options).toEqual({ cwd: '/fixture', encoding: 'utf8', maxBuffer: 16777216 })
      return { status: 0, stdout: 'toolkit/scripts/lint-scope.mjs\0escaped.zig\0' }
    })
    const functions = sourceFunctions(new URL('../lint-scope.mjs', import.meta.url), ['listTrackedFiles', 'checkLintScope'], {
      spawnSync: run, classifyTrackedFiles: scope.classifyTrackedFiles,
      makeIsLinted: () => (file: string) => file.endsWith('.mjs'), LINT_SCOPE_EXCLUSIONS: [],
    })
    const result = await functions.checkLintScope('/fixture')
    expect(result).toEqual({ covered: ['toolkit/scripts/lint-scope.mjs'], excluded: [], escaped: ['escaped.zig'] })
    expect(lint.lintExitCode(0, result)).toBe(1)
    const stderr: string[] = []
    sourceFunctions(new URL('../lint-scope.mjs', import.meta.url), ['printLintScope'], {
      process: { stdout: { write: () => {} }, stderr: { write: appendTo(stderr) } },
    }).printLintScope(result)
    expect(stderr).toEqual(['escaped: escaped.zig\n'])
    expect(run).toHaveBeenCalledOnce()
  })
})

describe('review locks for effective gate scope', () => {
  it('requires both target selection and ESLint configuration on the real tree', async () => {
    const isLinted = scope.makeIsLinted(ROOT)
    for (const file of ['plugin/bin/lib/vendor/yaml.mjs', 'plugin/bin/git-hooks/pre-push', 'plugins/x/foo.ts', 'probes/new.ts', 'plugin/hooks/other-cli']) {
      expect(await isLinted(file), `${file}: excluded or unselected source must not be linted`).toBe(false)
    }
    for (const file of ['plugin/hooks/snapshot-cli', 'probes/host-platform/probe-lib.mjs', 'toolkit/.dependency-cruiser.cjs']) {
      expect(await isLinted(file), file).toBe(true)
    }
    const result = await scope.classifyTrackedFiles(scope.listTrackedFiles(ROOT), isLinted, config.LINT_SCOPE_EXCLUSIONS)
    for (const file of ['plugin/bin/lib/vendor/yaml.mjs', 'plugin/bin/git-hooks/pre-push']) {
      expect(result.excluded.map((entry: { file: string }) => entry.file)).toContain(file)
    }
  }, 120_000)

})

describe('review locks for effective gate scope', () => {
  it('fails the lint exit decision for escaped sources and preserves pass failures', () => {
    expect(lint.lintExitCode, 'lint gate must centralize its exit decision').toBeTypeOf('function')
    expect(lint.lintExitCode(0, { escaped: ['probes/escaped.ts'] })).toBe(1)
    expect(lint.lintExitCode(0, { escaped: [] })).toBe(0)
    expect(lint.lintExitCode(2, { escaped: [] })).toBe(2)
  })

  it('fails the quality exit decision on area errors but permits warnings', () => {
    expect(quality.qualityExitCode, 'quality gate must centralize its exit decision').toBeTypeOf('function')
    expect(quality.qualityExitCode(0, [{ errors: 1, warnings: 0 }])).toBe(1)
    expect(quality.qualityExitCode(0, [{ errors: 0, warnings: 5000 }])).toBe(0)
    expect(quality.qualityExitCode(2, [{ errors: 0, warnings: 0 }])).toBe(2)
  })

})

describe('review locks for effective gate scope', () => {
  it('gives all real-area and on-disk witness locks a generous timeout', () => {
    const text = readFileSync(join(ROOT, 'toolkit/scripts/test/lint-scope.test.ts'), 'utf8')
    const section = text.slice(text.indexOf("describe('widened quality passes"))
    expect(section.match(/}, 120_000\)/g), 'each of the three area/witness groups needs an explicit 120s timeout').toHaveLength(3)
  })

  it('unlinks every toolkit fixture before recursive root cleanup', () => {
    const text = readFileSync(join(ROOT, 'toolkit/scripts/test/lint-scope.test.ts'), 'utf8')
    const cleanups = [...text.matchAll(/finally \{([^}]+)\}/g)]
    expect(cleanups).toHaveLength(2)
    for (const [, cleanup] of cleanups) {
      expect(cleanup, 'remove the junction itself before recursively deleting its parent').toMatch(/unlinkSync\(join\(root, 'toolkit'\)\)[\s\S]*rmSync\(root/)
    }
  })

  it('applies the shipped warning policy and CommonJS correctness floor to snapshot-cli', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-snapshot-policy-'))
    const link = join(root, 'toolkit')
    try {
      symlinkSync(join(ROOT, 'toolkit'), link, process.platform === 'win32' ? 'junction' : 'dir')
      mkdirSync(join(root, 'plugin/hooks'), { recursive: true })
      const file = join(root, 'plugin/hooks/snapshot-cli')
      writeFileSync(file, 'const planted = 1\nundefinedName()\nif (module.exports) {}\n')
      const eslint = new ESLint({ cwd: root, overrideConfigFile: join(link, 'eslint.config.mjs') })
      const [result] = await eslint.lintFiles([file])
      for (const rule of ['no-unused-vars', 'no-undef']) expect(result!.messages.find((entry) => entry.ruleId === rule)?.severity, rule).toBe(2)
      expect(result!.messages.find((entry) => entry.ruleId === 'no-empty')?.severity, 'empty block must warn, not fail correctness').toBe(1)
      expect(result!.fatalErrorCount).toBe(0)
      expect((await eslint.calculateConfigForFile(file))?.languageOptions.sourceType).toBe('commonjs')
    } finally {
      unlinkSync(link)
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)

})

describe('review locks for effective gate scope', () => {
  it('matches dotfiles and dot-directories using ESLint dot-inclusive glob semantics', () => {
    for (const file of ['probes/.hidden.mjs', 'probes/.private/a.js', 'probes/a/.hidden.js']) {
      expect(scope.globToRegExp('probes/**/*.{mjs,js}').test(file), file).toBe(true)
    }
    const files = [...scope.listTrackedFiles(ROOT), 'plugins/.new/.hidden.mjs', 'toolkit/.private/.check.ts']
    for (const pass of scope.GATE_PASSES as Pass[]) for (const target of pass.targets) {
      const glob = pass.cwd === 'toolkit' ? 'toolkit/**' : target
      const selects = scope.makeTargetSelector(pass, target)
      expect(files.filter((file) => selects(file) !== minimatch(file, glob, { dot: true })), glob).toEqual([])
    }
  })

  it('declares data exclusions with reasons in the ESLint config, including source-looking text fixtures', async () => {
    expect(config.LINT_SCOPE_DATA, 'data policy belongs in the reason-bearing ESLint config').toBeDefined()
    for (const group of config.LINT_SCOPE_DATA) expect(group.reason.trim()).not.toBe('')
    const textGroup = config.LINT_SCOPE_DATA.find((group: { extensions?: string[] }) => group.extensions?.includes('txt'))
    expect(textGroup.reason).toMatch(/\.mjs\.txt.*\.js\.txt/)
    expect(await scope.classifyTrackedFiles(['fixture.mjs.txt', 'fixture.js.txt'], () => false, [])).toEqual({ covered: [], excluded: [], escaped: [] })
  })

  it('requires the lint-scope inventory witness even after a successful git command', () => {
    for (const stdout of ['', 'probes/only.mjs\0']) {
      expect(() => scope.listTrackedFiles(ROOT, () => ({ status: 0, stdout })), 'a partial or empty inventory must fail closed').toThrow('toolkit/scripts/lint-scope.mjs')
    }
  })

})

describe('review locks for effective gate scope', () => {
  it('counts every tracked marketplace/probe source directory and discovers a newly added area', async () => {
    const files = scope.listTrackedFiles(ROOT)
    const directories = new Set(files.filter((file: string) => /^(plugins|probes)\/[^/]+\/.*\.(mjs|js)$/.test(file)).map((file: string) => file.split('/').slice(0, 2).join('/')))
    const coveredByQuality = (file: string, passes: Pass[]) => passes.filter((pass) => pass.gate === 'quality').some((pass) => pass.targets.some((target) => scope.globToRegExp(target).test(file)))
    for (const directory of directories) for (const file of files.filter((file: string) => file.startsWith(`${directory}/`) && /\.(mjs|js)$/.test(file))) {
      expect(coveredByQuality(file, scope.GATE_PASSES), file).toBe(true)
    }
    expect(scope.qualityAreaPasses, 'area counts must be discovered from the tracked inventory').toBeTypeOf('function')
    const next = 'plugins/new-marketplace/hooks/check.mjs'
    const areaPasses = scope.qualityAreaPasses([...files, next])
    expect(areaPasses.some((pass: Pass) => pass.name === 'area:plugins/new-marketplace' && pass.targets.some((target) => scope.globToRegExp(target).test(next)))).toBe(true)
    const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: join(ROOT, 'toolkit/eslint.config.mjs') })
    const nextConfig = await eslint.calculateConfigForFile(join(ROOT, next))
    expect(nextConfig?.rules['sonarjs/cognitive-complexity']?.[0]).toBe(1)
    expect(nextConfig?.rules['complexity']?.[0]).toBe(1)
    expect(nextConfig?.rules['no-undef']?.[0]).toBe(2)
  }, 120_000)
})
