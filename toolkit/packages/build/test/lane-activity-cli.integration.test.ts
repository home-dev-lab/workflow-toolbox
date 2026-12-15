// The activity CLI executes at import time; this checks its real argv and exit boundary.
import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'

it('the activity entry reports missing worktrees with the original usage protocol', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../../../plugin/bin/wt-lane-activity.mjs', import.meta.url)), '--pattern', 'fixture'], {
    encoding: 'utf8', env: {},
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('wt-lane-activity: at least one --worktree <abs-path> is required\n')
})
