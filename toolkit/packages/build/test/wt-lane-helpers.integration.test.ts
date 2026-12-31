import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone plugin runtime module has no declaration surface.
import { checkGitWorktree } from '../../../../plugin/bin/lib/lane-helpers.mjs'
import { appendTo } from '../../../test-support/captured-output.mjs'

const CHILD_BUDGET_MS = 60_000
const CLEANUP_HEADROOM_MS = 5_000

function remainingBudget(deadline: number) {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new Error('Git integration child deadline exhausted')
  return remaining
}

it('accepts a real git worktree without writing to stderr', async () => {
  const deadline = performance.now() + CHILD_BUDGET_MS
  const root = mkdtempSync(join(tmpdir(), 'lane-git-'))
  const errors: string[] = []
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['init', '-q', root], { env, stdio: 'ignore', signal: AbortSignal.timeout(remainingBudget(deadline)), killSignal: 'SIGKILL' })
      let error: Error | undefined
      child.once('error', caught => { error = caught })
      child.once('close', code => code === 0 && !error ? resolve() : reject(error ?? new Error(`git init exited ${code}`)))
    })
    expect(checkGitWorktree(root, {
      process: { env, stderr: { write: appendTo(errors) } },
      // Both real Git children share one deadline, leaving runner headroom for cleanup.
      spawnSync: (command: string, args: string[], options: object) => spawnSync(command, args, { ...options, timeout: remainingBudget(deadline), killSignal: 'SIGKILL' }),
    })).toBe(true)
    expect(errors).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}, CHILD_BUDGET_MS + CLEANUP_HEADROOM_MS)
