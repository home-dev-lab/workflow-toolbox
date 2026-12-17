import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone plugin runtime module has no declaration surface.
import { checkGitWorktree } from '../../../../plugin/bin/lib/lane-helpers.mjs'

it('accepts a real git worktree without writing to stderr', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lane-git-'))
  const errors: string[] = []
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['init', '-q', root], { env, stdio: 'ignore', signal: AbortSignal.timeout(5000), killSignal: 'SIGKILL' })
      let error: Error | undefined
      child.once('error', caught => { error = caught })
      child.once('close', code => code === 0 && !error ? resolve() : reject(error ?? new Error(`git init exited ${code}`)))
    })
    expect(checkGitWorktree(root, {
      process: { env, stderr: { write: (text: string) => errors.push(text) } },
      // Exercise real Git through the leaf's injected spawn seam, with a bounded child.
      spawnSync: (command: string, args: string[], options: object) => spawnSync(command, args, { ...options, timeout: 5000, killSignal: 'SIGKILL' }),
    })).toBe(true)
    expect(errors).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
