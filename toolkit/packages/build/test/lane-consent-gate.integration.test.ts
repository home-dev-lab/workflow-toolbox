// Integration of the complete launcher and consent entries with fake host boundaries.
import { posix, win32 } from 'node:path'
import { expect, it } from 'vitest'
import { consentIntegrationFixture as fixture } from './helpers/consent-integration-fixture.js'

it.each([['posix', posix], ['win32', win32]] as const)('refuses a non-repository directory before consent, unless --allow-no-git is explicit (%s)', async (_name, paths) => {
  const f = fixture(paths)
  const rejected = await f.run()
  expect(rejected.status).toBe(2)
  expect(rejected.stderr).toContain(`--dir is not inside a git work tree: ${f.project}`)
  expect(rejected.stderr).toContain(`git worktree add ${f.project}`)
  expect(f.calls.some(([name]) => name === 'inspect')).toBe(false)
  const allowed = await f.run(['--allow-no-git'])
  expect(allowed.status).toBe(1)
  expect(allowed.stderr).toContain('Refused:')
  expect(allowed.stderr).toContain('account has not opted in')
})

it('reaches the consent gate for a committed git fixture', async () => {
  const f = fixture()
  f.commit()
  const result = await f.run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Refused:')
})

it('the real hook entry denies an unconsented lane call with the complete hook envelope', () => {
  const f = fixture()
  const result = f.hook()
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('account has not opted in'),
  } })
})
