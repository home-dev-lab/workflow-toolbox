// The real CLI boundary must consume argv, print usage on stderr, and exit with its documented code.
import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it('the direct probe entry reports missing worktrees through the process exit boundary', () => {
  const result = spawnSync(process.execPath, [new URL('../../../../plugin/bin/wt-lane-probe.mjs', import.meta.url).pathname, '--pattern', 'fixture'], {
    encoding: 'utf8', env: {},
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('wt-lane-probe: at least one --worktree <abs-path> is required\n')
})
