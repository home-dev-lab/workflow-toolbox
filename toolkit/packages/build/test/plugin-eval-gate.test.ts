import * as fs from 'node:fs'
import * as path from 'node:path'
import * as url from 'node:url'
import { inProcessCli } from './helpers/in-process-cli.mjs'
// @ts-expect-error Standalone plugin helper has no declaration surface.
import { spawnCommand } from '../../../../plugin/bin/lib/opencode-skill-fence.mjs'
import { handleHelpFlag } from '../../../../plugin/bin/lib/cli-help.mjs'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const GATE = join(REPO_ROOT, 'plugin/bin/wt-plugin-eval-gate.mjs')

// The shape `claude plugin eval --json` wrote on 2026-09-07 (schemaVersion 1), reduced to the
// fields the gate reads. Kept INLINE: a fixture under the git-ignored `.lane/` directory exists
// only in the worktree that ran the eval and makes this lock fail everywhere else.
const FAILED_RESULT = {
  schemaVersion: '1',
  cases: [
    {
      name: 'external-lane-names-launcher',
      arms: { with: [{ score: 0, passed: false, graders: [{ name: 'criteria', passed: false, judgeVotes: [false, false, false] }] }] },
    },
  ],
}

function resultFor(name: string, passed: boolean) {
  return { cases: [{ name, arms: { with: [{ passed }] } }] }
}

function resultForRuns(name: string, passed: boolean[]) {
  return { cases: [{ name, arms: { with: passed.map((value) => ({ passed: value })) } }] }
}

function withFixture(content: unknown, body: (fixture: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-plugin-eval-gate-'))
  const fixture = join(dir, 'result.json')
  writeFileSync(fixture, JSON.stringify(content))
  try {
    body(fixture)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

class EvalDate extends Date {
  static override now() { return 1_767_225_600_000 }
}

function fixtureClaude(command: string, args: string[], options: unknown) {
  expect(command).toMatch(/fake-claude\.(?:mjs|cmd)$/)
  expect(args).toEqual(['plugin', 'eval', './plugin', '--runs', '3', '--ablation', 'none', '--no-publish',
    '--model', 'haiku', '--json', expect.any(String), '--report', join(REPO_ROOT, '.lane/plugin-eval-report.html')])
  expect(options).toEqual({ cwd: REPO_ROOT, encoding: 'utf8', stdio: 'inherit', env: expect.any(Object) })
  const entry = command.replace(/\.cmd$/, '.mjs')
  return inProcessCli(url.pathToFileURL(entry), { args, modules: { 'node:fs': fs } })
}

function run(env: NodeJS.ProcessEnv) {
  return inProcessCli(url.pathToFileURL(GATE), {
    env,
    globals: { URL, Date: EvalDate },
    modules: { 'node:fs': fs, 'node:path': path, 'node:url': url, 'node:process': { platform: 'linux' },
      'node:child_process': { spawnSync: fixtureClaude }, './lib/cli-help.mjs': { handleHelpFlag },
      './lib/opencode-skill-fence.mjs': { spawnCommand } },
  })
}

function withExpectedFailures(content: string, body: (expectedFailures: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-plugin-eval-expected-'))
  const expectedFailures = join(dir, 'expected-failures.json')
  writeFileSync(expectedFailures, content)
  try {
    body(expectedFailures)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('wt-plugin-eval-gate', () => {
  it('skips honestly when the early-access flag is absent', () => {
    const result = run({ CLAUDE_CODE_WALNUT_SPIRE: undefined })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('plugin eval: not run (early access flag absent)')
  })

  it('returns failure for a recorded eval result containing a failed case', () => {
    withFixture(FAILED_RESULT, (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain('plugin eval: failed 1/1 case(s): external-lane-names-launcher')
    })
  })

  it('passes a case when two of its three runs pass', () => {
    withFixture(resultForRuns('flaky-case', [true, true, false]), (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('plugin eval: flaky-case passed 2/3')
    })
  })

  it('fails a case when two of its three runs fail', () => {
    withFixture(resultForRuns('flaky-case', [true, false, false]), (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain('plugin eval: flaky-case passed 1/3')
    })
  })

  it('allows a declared expected failure', () => {
    withExpectedFailures(JSON.stringify([{ case: 'declared-failure', reason: 'sandbox limitation' }]), (expectedFailures) => {
      withFixture(resultFor('declared-failure', false), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(0)
        expect(result.stdout).toContain('plugin eval: expected failure declared-failure — sandbox limitation')
        expect(result.stdout).toContain('plugin eval: passed 0/1, expected failures 1')
      })
    })
  })

  it('fails when an expected-failure declaration has expired', () => {
    withExpectedFailures(JSON.stringify([{ case: 'declared-failure', reason: 'sandbox limitation', until: '2000-01-01' }]), (expectedFailures) => {
      withFixture(resultFor('declared-failure', false), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('plugin eval: expected failure declaration expired: declared-failure (until 2000-01-01)')
      })
    })
  })

  it('rejects a malformed expected-failure expiry', () => {
    withExpectedFailures(JSON.stringify([{ case: 'declared-failure', reason: 'sandbox limitation', until: 'tomorrow' }]), (expectedFailures) => {
      withFixture(resultFor('declared-failure', false), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(2)
        expect(result.stderr).toContain('plugin eval: invalid expected failures: declaration until must be an ISO date (YYYY-MM-DD)')
      })
    })
  })

  it('allows a future expected-failure expiry', () => {
    withExpectedFailures(JSON.stringify([{ case: 'declared-failure', reason: 'sandbox limitation', until: '2999-01-01' }]), (expectedFailures) => {
      withFixture(resultFor('declared-failure', false), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(0)
        expect(result.stdout).toContain('plugin eval: expected failure declared-failure — sandbox limitation')
      })
    })
  })

  it('keeps an undeclared failed case fatal', () => {
    withFixture(resultFor('undeclared-failure', false), (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain('plugin eval: failed 1/1 case(s): undeclared-failure')
    })
  })

  it('rejects an expected-failure declaration when the case now passes', () => {
    withExpectedFailures(JSON.stringify([{ case: 'declared-passing', reason: 'sandbox limitation' }]), (expectedFailures) => {
      withFixture(resultFor('declared-passing', true), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(1)
        expect(result.stdout).toContain('plugin eval: expected failure declared-passing now passes — remove its declaration')
      })
    })
  })

  it('exits 2 for a malformed expected-failures declaration', () => {
    withExpectedFailures('not json', (expectedFailures) => {
      withFixture(resultFor('passing-case', true), (fixture) => {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })

        expect(result.status).toBe(2)
        expect(result.stderr).toContain('plugin eval: invalid expected failures')
      })
    })
  })

  it('allows evals without an expected-failures declaration file', () => {
    withFixture(resultFor('passing-case', true), (fixture) => {
      const dir = mkdtempSync(join(tmpdir(), 'wt-plugin-eval-empty-'))
      try {
        const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: join(dir, 'missing.json') })

        expect(result.status).toBe(0)
        expect(result.stdout).toContain('plugin eval: passed 1/1, expected failures 0')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  it('uses the repository declaration file when no override is set', () => {
    withFixture(resultFor('undeclared-by-repository', false), (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: undefined })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain('plugin eval: failed 1/1 case(s): undeclared-by-repository')
    })
  })

  it('leaves the repository declaration file untouched by fixture tests', () => {
    const declaration = join(REPO_ROOT, 'plugin/evals/expected-failures.json')
    const before = readFileSync(declaration, 'utf8')
    withExpectedFailures(JSON.stringify([{ case: 'fixture-only', reason: 'test' }]), (expectedFailures) => {
      withFixture(resultFor('passing-case', true), (fixture) => {
        run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture, WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })
      })
    })
    expect(readFileSync(declaration, 'utf8')).toBe(before)
  })

  it('launches the CLI when the nominated result does not exist yet, and grades what the CLI wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-eval-gate-launch-'))
    try {
      const target = join(dir, 'fresh-result.json')
      const fake = join(dir, 'fake-claude.mjs')
      writeFileSync(fake, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs'\nconst args=process.argv.slice(2), out=args[args.indexOf('--json')+1]\nwriteFileSync(out, '{"cases":[{"name":"fresh-case","arms":{"with":[{"passed":true},{"passed":true},{"passed":false}]}}]}')\n`, 'utf8')
      chmodSync(fake, 0o755)
      const fakeCmd = join(dir, 'fake-claude.cmd')
      writeFileSync(fakeCmd, `@node "%~dp0fake-claude.mjs" %*\r\n`)
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: target, CLAUDE_BIN: process.platform === 'win32' ? fakeCmd : fake })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('fresh-case passed 2/3')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns success for a recorded eval result when every case passed', () => {
    withFixture({ cases: [{ name: 'passing-case', arms: { with: [{ passed: true }] } }] }, (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('plugin eval: passed 1/1, expected failures 0')
    })
  })

  it('exits 2 when the recorded result cannot be read', () => {
    withFixture('not json', (fixture) => {
      const result = run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture })

      expect(result.status).toBe(2)
      expect(result.stderr).toContain('plugin eval: invalid result')
    })
  })
})

it.each([undefined, ''])('skips without consulting a real environment when the flag is %s', flag => {
  expect(run({ CLAUDE_CODE_WALNUT_SPIRE: flag })).toMatchObject({
    status: 0, stdout: 'plugin eval: not run (early access flag absent)\n', stderr: '',
  })
})

it.each([
  ['2025-12-31', 1, 'plugin eval: expected failure declaration expired: boundary (until 2025-12-31)\n'],
  ['2026-01-01', 0, ''],
])('checks expiry at the UTC next-day boundary for %s', (until, status, stderr) => {
  withExpectedFailures(JSON.stringify([{ case: 'boundary', reason: 'test', until }]), expectedFailures => {
    withFixture(resultFor('boundary', false), fixture => {
      expect(run({ CLAUDE_CODE_WALNUT_SPIRE: '1', WT_PLUGIN_EVAL_RESULT: fixture,
        WT_PLUGIN_EVAL_EXPECTED_FAILURES: expectedFailures })).toMatchObject({ status, stderr })
    })
  })
})
