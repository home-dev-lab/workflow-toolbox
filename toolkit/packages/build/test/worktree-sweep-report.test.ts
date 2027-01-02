import { type SpawnSyncOptionsWithStringEncoding } from '../../../test-support/bounded-hook-spawn.mjs'
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import path from 'node:path'
// @ts-expect-error ESM module linker
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
// @ts-expect-error runtime module
import { sweepModule } from '../../../test-support/worktree-sweep-fixture.mjs'
// Verdicts over real Git repositories, real symlink canonicalization, the real CLI and kernel file times are in
// worktree-sweep-report.integration.test.ts; every case here injects its Git runner or reads committed sources.
const moduleUrl = sweepModule('bin/lib/worktree-sweep/scan.mjs')
const sweep = await import(/* @vite-ignore */ moduleUrl).catch(() => null)

  it('ships a report-only scanner', () => { expect(sweep, 'report-only scanner must ship').not.toBeNull() })
   it('G5 a timed-out git status is KEEP git-status-failed', () => {
     const seen: string[][] = []
     const gitRun = (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
       expect(command).toBe('git')
       expect(options).toEqual({ env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_PAGER: '', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' }, encoding: 'utf8', timeout: 60000, maxBuffer: 67108864, input: undefined, stdio: ['ignore', 'pipe', 'pipe'] })
       seen.push(args)
       return args.includes('status') ? { status: null, stdout: '', error: Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' }) } : { status: 0, stdout: '' }
     }
     expect(virtualGitVerdict().gitVerdict('/fixture', { env: {}, gitRun })).toEqual({ reason: 'git-status-failed' })
     expect(seen.map(args => args.slice(9))).toEqual([
       ['ls-files', '--stage', '-z'], ['ls-files', '--others', '--exclude-standard', '-z'],
       ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
     ])
  })
    it('failed preserving-ref enumeration is KEEP', () => {
      const gitRun = (command: string, args: string[]) => {
        expect(command).toBe('git')
        expect(args.slice(0, 9)).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-optional-locks', '-c', 'core.untrackedCache=false', '-C', '/fixture'])
        return { status: args.includes('for-each-ref') ? 37 : 0, stdout: args.includes('--absolute-git-dir') ? '/fixture/.git' : '' }
      }
      expect(virtualGitVerdict().gitVerdict('/fixture', { env: {}, gitRun })).toEqual({ branch: '(detached)', reason: 'commits not preserved elsewhere' })
   })
  it('sweep tests use injected procfs; only the designated host diagnostic reads the real host', () => {
    const dir = new URL('.', import.meta.url)
    for (const name of readdirSync(dir).filter(name => /^worktree-sweep-.*\.test\.ts$/.test(name) && name !== 'worktree-sweep-host.test.ts')) {
      const text = readFileSync(new URL(name, dir), 'utf8')
      expect(text).not.toContain("'" + '/pro' + 'c')
    }
  })

function virtualGitVerdict() {
  const module = sweepModule('bin/lib/worktree-sweep/git.mjs')
  const names = ['readOnlyGitEnv', 'readGit', 'statusPaths', 'filterRisk', 'statusRisk', 'changedCount', 'branchFor', 'headPreserved', 'verdictGitDirectory', 'gitVerdict']
  return sourceFunctions(module, names, {
    path, SAFE_CONFIG_ENV: new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']),
    INDEX_UNAVAILABLE: 'git index unavailable for read-only status', ATTRIBUTES_UNAVAILABLE: 'git attributes unavailable for read-only status',
    BASE_REFS: new Set(['refs/heads/develop', 'refs/heads/main', 'refs/heads/master']),
    gitFailed: (result: { status: number, error?: unknown }) => result.status !== 0 || result.error,
    existsSync: () => false,
    hardenedGitArgs: (args: string[]) => ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
  })
}
