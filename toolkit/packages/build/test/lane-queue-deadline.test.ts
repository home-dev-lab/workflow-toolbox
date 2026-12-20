import type { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { requirePasses } from './helpers/node-test-result.js'

// The real worker runs live in lane-queue-deadline.integration.test.ts; these cases lock the result protocol it relies on.
it('rejects an all-skipped or partially skipped successful Node run', () => {
  for (const stdout of ['ℹ pass 0\nℹ skipped 1\n', 'ℹ pass 1\nℹ skipped 1\n']) {
    const result = { status: 0, stdout, stderr: '' } as ReturnType<typeof spawnSync>
    expect(result.status, String(result.stderr)).toBe(0)
    expect(() => requirePasses(result)).toThrow()
  }
})

it.each([
  { status: 0, stdout: 'ℹ pass 2\nℹ skipped 0\n', stderr: '', succeeds: true },
  { status: 0, stdout: 'ℹ pass 0\nℹ skipped 0\n', stderr: '', succeeds: false },
  { status: 7, stdout: 'ℹ pass 2\nℹ skipped 0\n', stderr: 'fixture failed', succeeds: false },
  { status: 0, stdout: 'ℹ pass 2\nℹ skipped 0\n', stderr: '', error: Error('spawn failed'), succeeds: false },
])('checks the Node result protocol: $status $stdout', ({ succeeds, ...result }) => {
  const check = () => requirePasses(result as ReturnType<typeof spawnSync>)
  if (succeeds) expect(check).not.toThrow()
  else expect(check).toThrow()
})
