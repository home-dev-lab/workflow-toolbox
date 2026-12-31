import { defineConfig } from 'vitest/config'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { spawningWorkers } from './scripts/spawning-workers.mjs'
import { spawningTestFiles } from './scripts/spawning-test-files.mjs'
import {
  blockingTestPattern,
  quarantinedTests,
  quarantineTestPattern,
  validateQuarantinedTests,
} from './scripts/quarantined-tests.mjs'

const testMode = process.env.WT_TEST_MODE ?? 'all'
if (!['all', 'blocking', 'quarantine'].includes(testMode)) throw new Error(`unknown WT_TEST_MODE: ${testMode}`)
validateQuarantinedTests()

const configuredMaxWorkers = process.env.WT_VITEST_MAX_WORKERS
  ? Number(process.env.WT_VITEST_MAX_WORKERS)
  : process.platform === 'darwin' ? 2 : undefined
if (configuredMaxWorkers !== undefined && (!Number.isInteger(configuredMaxWorkers) || configuredMaxWorkers < 1)) {
  throw new Error('WT_VITEST_MAX_WORKERS must be a positive integer')
}
const include = [
  'packages/*/test/**/*.test.ts',
  'packages/*/src/**/*.test.ts',
  'examples/test/**/*.test.ts',
  'scripts/test/**/*.test.ts',
]
const commonTestConfig = {
  reporters: ['default'],
  // macos-latest has three vCPUs. Two workers leave one core available for the runner agent
  // while preserving file parallelism; other hosts retain Vitest's default worker count.
  ...(configuredMaxWorkers === undefined ? {} : { maxWorkers: configuredMaxWorkers }),
  // A few tests drive the real TypeScript compiler (ts.createProgram in
  // globals-typecheck, the `build --typecheck` path in cli-subcommands).
  // They take ~4s cold and spike past the 5s default under full-suite CPU
  // contention (WSL2 / CI), producing intermittent "Test timed out in 5000ms"
  // flakes. 20s gives comfortable margin while still bounding a true hang.
  testTimeout: 20_000,
  hookTimeout: 15_000,
  teardownTimeout: 15_000,
  // Guard-hook tests spawn real plugin/bin/*guard*.mjs processes; without a redirect they
  // journal into the operator's own ~/.local/state/wt-guard-journal (card
  // 1836526445-journal-testpollution — measured 670 junk records from one `pnpm test` run).
  // setupFiles makes the redirect the DEFAULT for every worker (fixes the 17 test files that
  // never named WT_GUARD_JOURNAL_DIR); globalSetup makes a REGRESSION of that default
  // mechanically fail the suite instead of silently reintroducing the leak. See both files'
  // own headers for why this is two layers, not one.
  setupFiles: [
    './test-support/guard-journal-isolation.setup.ts',
    './test-support/lane-host-state-isolation.setup.ts',
    './test-support/child-process-coverage.setup.ts',
    // SIGKILL skips in-process cleanup; tag children so an external watchdog can reap detached keepalives.
    './test-support/orphan-reaper.setup.ts',
    // A held keepalive and everything its wrapper started stop when the test ends, not when the run does.
    './test-support/held-processes.setup.ts',
    // Every git child reads a suite-owned global config, never the machine's, and cannot reach
    // the machine's SSH agent (card 1838017282 — see the file's own header).
    './test-support/git-config-isolation.setup.ts',
    // Every claude child runs on a suite-owned config dir with no credential variable, never the
    // developer's login (card 1884998532654433637 — see the file's own header).
    './test-support/claude-config-isolation.setup.ts',
  ],
  globalSetup: ['./test-support/suite-lease.global-setup.mjs', './test-support/guard-journal-isolation.global-setup.ts', './test-support/orphan-reaper.global-setup.mjs'],
}

const parallelProject = {
  test: {
    ...commonTestConfig,
    name: 'parallel',
    include,
    exclude: [...spawningTestFiles, 'packages/build/test/what-is-running.test.ts'],
    sequence: { groupOrder: 0 },
  },
}
const processSpawningProject = {
  test: {
    ...commonTestConfig,
    name: 'process-spawning',
    // Standalone node:test files stay in the spawning policy; their Vitest wrapper runs them.
    include: spawningTestFiles.filter((file) => !file.endsWith('.mjs')
      && file !== 'packages/build/test/what-is-running.test.ts'),
    ...(testMode === 'blocking' ? { testNamePattern: blockingTestPattern() } : {}),
    maxWorkers: spawningWorkers({
      requested: process.env.WT_VITEST_SPAWN_WORKERS, cores: availableParallelism(), ceiling: configuredMaxWorkers,
    }),
    sequence: { groupOrder: 1 },
  },
}
const procSelftestProject = {
  test: {
    ...commonTestConfig,
    name: 'proc-selftest',
    include: ['packages/build/test/what-is-running.test.ts'],
    maxWorkers: 1,
    fileParallelism: false,
    sequence: { groupOrder: 2 },
  },
}
const quarantineProject = {
  test: {
    ...commonTestConfig,
    name: 'quarantine',
    include: [...new Set(quarantinedTests.map(({ file }) => file))],
    testNamePattern: quarantineTestPattern(),
    maxWorkers: 1,
  },
}

export default defineConfig({
  test: {
    // Real child processes share a small pool, so their timeout measures execution
    // rather than time queued behind the ordinary parallel population.
    projects: testMode === 'quarantine'
      ? [quarantineProject]
      : [parallelProject, processSpawningProject, procSelftestProject],
    coverage: {
      provider: 'custom',
      customProviderModule: './scripts/child-process-coverage-provider.mjs',
      allowExternal: true,
      reportOnFailure: true,
      reporter: ['text', 'json-summary'],
      reportsDirectory: '.lane/coverage',
      include: [
        'packages/*/src/**/*.ts',
        resolve(import.meta.dirname, '../plugin/bin/**/*.mjs'),
        resolve(import.meta.dirname, '../plugin/skills/adopt/scripts/install.mjs'),
      ],
      exclude: [
        '**/*.test.ts',
        '**/test/**',
        '**/fixtures/**',
        '**/dist/**',
        '../plugin/bin/**/*fixture*',
      ],
      // Windows skips ~176 POSIX-only tests (Linux skips 14), so its coverage is a different
      // denominator, not a regression; the thresholds judge Linux only (the macOS shards run no coverage).
      thresholds: process.platform === 'win32' ? undefined : {
        // ratchet 2026-09-18: 0.3 points below the child-process-aware observed floor
        // (76.69 / 67.81 / 77.85 / 73.91). A threshold pinned at the exact floor fails on the first timed-out or
        // skipped test (one 30 s fs.watch timeout moved functions by 0.04 and branches by 0.01);
        // the margin absorbs one such flake, never a real regression, which lands whole points.
        // Real improvement is judged by scripts/quality.mjs against quality-baseline.json, not here.
        lines: 76.3,
        branches: 67.5,
        functions: 77.5,
        statements: 73.6,
      },
    },
  },
})
