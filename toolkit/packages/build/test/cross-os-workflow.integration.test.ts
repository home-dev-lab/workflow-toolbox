import { appendTo } from '../../../test-support/captured-output.mjs'
// Integration: native Bash pipelines, Git descriptor history and real Vitest selection/child coverage are the behavior under test.
import { HOOK_SPAWN_TIMEOUT_MS, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { historySkipReason } from './helpers/environment-guards.js'
// @ts-expect-error JS script module
import * as shardChecker from '../../../scripts/check-posix-shards.mjs'

const root = resolve(import.meta.dirname, '../../../..')
const DESCRIPTOR = 'toolkit/test-support/base-version-client.json'
const baseClients = JSON.parse(readFileSync(join(root, DESCRIPTOR), 'utf8')) as { clients: Record<string, string> }
type Step = { name?: string; run?: string }
type MatrixEntry = { os: string; shard?: number }
const config = parse(readFileSync(join(root, '.github/workflows/cross-os.yml'), 'utf8')) as {
  jobs: { matrix: { steps: Step[]; strategy: { matrix: { include: MatrixEntry[] } } } }
}
const steps = config.jobs.matrix.steps as Step[]
const linux = config.jobs.matrix.strategy.matrix.include.filter(entry => entry.os === 'ubuntu-latest')
const macos = config.jobs.matrix.strategy.matrix.include.filter(entry => entry.os === 'macos-latest')
const linuxSuites = (entry: MatrixEntry) => steps.filter(step => entry.os === 'ubuntu-latest' && step.name?.startsWith('Test (Ubuntu shard'))
const macosSuites = (entry: MatrixEntry) => steps.filter(step => entry.os === 'macos-latest' && step.name?.startsWith('Test (macOS shard'))
const historyRoots: string[] = []
afterEach(() => { for (const directory of historyRoots.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const partitionScript = join(root, 'toolkit/scripts/check-posix-shards.mjs')
const PARTITION_CLI_HANG_BOUND_MS = HOOK_SPAWN_TIMEOUT_MS * 2
const PARTITION_CLI_BUDGET_MS = PARTITION_CLI_HANG_BOUND_MS + 10_000
type Plan = { full: string[]; shards: string[][] }

function partitionFixture(plan: Plan) {
  const directory = mkdtempSync(join(tmpdir(), 'posix-shard-reports-')); historyRoots.push(directory)
  plan.shards.forEach((files, index) => writeFileSync(join(directory, `ubuntu-shard-${index + 1}.json`),
    JSON.stringify({ testResults: files.map((file) => ({ name: join(root, 'toolkit', file) })) })))
  return { directory }
}

async function checkWithPlan(plan: Plan, args: string[]) {
  const stdout: string[] = [], stderr: string[] = []
  const status = await shardChecker.runCli(args, { plan: async () => structuredClone(plan),
    log: appendTo(stdout), error: appendTo(stderr) })
  return { status, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

it('executes the descriptor fetch step with distinct Git arguments', () => {
  const fetchStep = steps.find(step => /git fetch\b/.test(step.run ?? '') && /base-version-client/.test(step.run ?? ''))!
  const capture = `git() { node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1))+"\\n")' "$@"; }\n${fetchStep.run}`
  const fetched = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', capture], { cwd: join(root, 'toolkit'), encoding: 'utf8' })
  expect(fetched.status, fetched.stderr).toBe(0)
  expect(fetched.stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual(
    Object.values(baseClients.clients).map((commit) => ['fetch', '--no-tags', '--depth=1', 'origin', commit]),
  )
})

it('resolves every descriptor client in this clone; skips missing history only in local shallow or history-free repositories', ({ skip }) => {
  expect(baseClients.clients, `clients in ${DESCRIPTOR}`).toBeDefined()
  const missing = Object.entries(baseClients.clients).filter(([, commit]) =>
    spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: root }).status !== 0,
  )
  if (missing.length === 0) return
  const reason = `${DESCRIPTOR}: historical clients unavailable: ${missing.map(([role, commit]) => `${role} (${commit})`).join(', ')}`
  const exemption = historySkipReason(root, process.env.CI)
  if (exemption) skip(`${exemption}; ${reason}`)
  expect(missing, reason).toEqual([])
})

function runSuiteCommand(step: Step, body: string) {
  const directory = mkdtempSync(join(tmpdir(), 'posix-shard-command-'))
  historyRoots.push(directory)
  const command = step.run!.replaceAll('${{ matrix.shard }}', '1')
  return spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', `pnpm() { ${body}; }\n${command}`], { cwd: directory, encoding: 'utf8' })
}

describe('Ubuntu suite command runs with the hosted Bash pipeline semantics', () => {
  it('propagates a failing suite through tee rather than returning the log writer exit code', () => {
    expect(runSuiteCommand(linuxSuites(linux[0]!)[0]!, 'return 23').status).toBe(23)
  })
  it('passes one shard selector, coverage and all reporter outputs as distinct argv values', () => {
    const result = runSuiteCommand(linuxSuites(linux[0]!)[0]!, `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"`)
    expect(result.status, result.stderr).toBe(0)
    const args = JSON.parse(result.stdout) as string[]
    expect(args.filter((arg) => arg.startsWith('--shard='))).toEqual([`--shard=1/${linux.length}`])
    expect(args).toEqual(['test:shard', `--shard=1/${linux.length}`, '--coverage',
      '--reporter=default', '--reporter=blob', '--reporter=json', '--outputFile.blob=ci-coverage/blob-1.json', '--outputFile.json=ci-diagnostics/ubuntu-shard-1.json'])
  })
})

describe('macOS suite command runs with the hosted Bash pipeline semantics', () => {
  it('propagates macOS exit 23 through tee rather than swallowing a suite failure', () => {
    expect(runSuiteCommand(macosSuites(macos[0]!)[0]!, 'return 23').status).toBe(23)
  })
  it('passes exactly the macOS shard 1/3 arguments to pnpm', () => {
    const result = runSuiteCommand(macosSuites(macos[0]!)[0]!, `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"`)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(['test:shard', '--shard=1/3'])
  })
})

function partitionCommand(...args: string[]) {
  return spawnSync(process.execPath, [partitionScript, ...args], { cwd: join(root, 'toolkit'), encoding: 'utf8', timeout: PARTITION_CLI_HANG_BOUND_MS, maxBuffer: 4 * 1024 * 1024 })
}

it('covers the real full file list exactly once, including every configured project', async () => {
  const result = partitionCommand('--plan')
  expect(result.status, result.stderr).toBe(0)
  const plan = JSON.parse(result.stdout) as Plan
  expect(plan.full.length).toBeGreaterThan(0)
  expect(plan.shards).toHaveLength(linux.length)
  expect(plan.shards.flat().sort()).toEqual(plan.full)
  const { directory } = partitionFixture(plan)
  const checked = await checkWithPlan(plan, [directory])
  expect(checked.status, checked.stderr).toBe(0)
  expect(checked.stdout).toContain('FULL_MINUS_UNION=[]\nUNION_MINUS_FULL=[]\nDUPLICATES=[]')
}, PARTITION_CLI_BUDGET_MS)

function coverageFixture() {
  const parent = mkdtempSync(join(tmpdir(), 'posix-coverage-merge-'))
  historyRoots.push(parent)
  mkdirSync(join(parent, 'real'))
  symlinkSync(join(parent, 'real'), join(parent, 'alias'), 'junction')
  const directory = realpathSync(join(parent, 'alias'))
  const branch = join(directory, 'branch.mjs')
  writeFileSync(branch, 'export function choose(flag) {\n  if (flag) {\n    return 1\n  }\n  return 2\n}\n')
  const testConfig = { include: ['*.test.mjs'], globals: true, maxWorkers: 1, coverage: {
    provider: 'custom', customProviderModule: join(root, 'toolkit/scripts/child-process-coverage-provider.mjs').replaceAll('\\', '/'),
    include: ['branch.mjs'], reporter: ['json-summary'], reportsDirectory: 'coverage',
    thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
  } }
  writeFileSync(join(directory, 'vitest.config.mjs'), `export default ${JSON.stringify({ test: testConfig })}`)
  for (const flag of [true, false]) {
    const child = `import { choose } from ${JSON.stringify(pathToFileURL(branch).href)}; choose(${flag})`
    writeFileSync(join(directory, `${flag}.test.mjs`), `import { execFileSync } from 'node:child_process';\nit('child branch', () => { execFileSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(child)}]) })`)
  }
  return directory
}

function coverageRun(directory: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(root, 'plugin/bin/wt-suite-lock.mjs'), 'run', '--light', '--', process.execPath,
    join(root, 'toolkit/node_modules/vitest/vitest.mjs'), ...args, '--config', join(directory, 'vitest.config.mjs'), '--root', directory, '--coverage.enabled=true'], {
    cwd: directory, encoding: 'utf8', timeout: 45_000, maxBuffer: 4 * 1024 * 1024,
  })
}

function coverageManifests(directory: string) {
  const manifests: string[][] = []
  for (let index = 1; index <= 2; index++) {
    const result = coverageRun(directory, 'run', `--shard=${index}/2`, '--reporter=blob', '--reporter=json',
      `--outputFile.blob=blobs/blob-${index}.json`, `--outputFile.json=manifest-${index}.json`)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const report = JSON.parse(readFileSync(join(directory, `manifest-${index}.json`), 'utf8')) as { testResults: { name: string }[] }
    manifests.push(report.testResults.map(({ name }) => name.slice(directory.length + 1)))
  }
  return manifests
}

it('enforces thresholds on merged custom-provider blobs, including coverage executed only in child processes', () => {
  const directory = coverageFixture()
  const manifests = coverageManifests(directory)
  expect(manifests.flat().sort()).toEqual(['false.test.mjs', 'true.test.mjs'])
  expect(() => shardChecker.assertCoverageBlobs(join(directory, 'blobs'), manifests, directory)).not.toThrow()
  const singleShard = coverageRun(directory, 'run', 'true.test.mjs', '--shard=1/1')
  expect(singleShard.status, singleShard.stdout + singleShard.stderr).toBe(1)
  expect(singleShard.stderr + singleShard.stdout).toMatch(/Coverage for .* does not meet global.*threshold/)
  const incomplete = join(directory, 'incomplete')
  mkdirSync(incomplete)
  writeFileSync(join(incomplete, 'blob-1.json'), readFileSync(join(directory, 'blobs/blob-1.json')))
  const red = coverageRun(directory, '--merge-reports=incomplete', '--coverage.provider=v8')
  expect(red.status, red.stdout + red.stderr).toBe(1)
  expect(red.stderr + red.stdout).toMatch(/Coverage for .* does not meet global.*threshold/)
  const green = coverageRun(directory, '--merge-reports=blobs', '--coverage.provider=v8')
  expect(green.status, green.stdout + green.stderr).toBe(0)
  const summary = JSON.parse(readFileSync(join(directory, 'coverage/coverage-summary.json'), 'utf8')) as { total: Record<string, { total: number; covered: number }> }
  for (const metric of ['lines', 'branches', 'functions', 'statements']) {
    expect(summary.total[metric]!.total).toBeGreaterThan(0)
    expect(summary.total[metric]!.covered).toBe(summary.total[metric]!.total)
  }
}, 180_000)
