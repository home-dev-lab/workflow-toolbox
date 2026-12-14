// integration: proves the real CLI and Git worktree admission order before consent.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lane-consent-contract-'))); roots.push(root)
  const project = join(root, 'project'), home = join(root, 'home'), config = join(root, 'config')
  for (const directory of [project, home, config]) mkdirSync(directory)
  const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, WT_LANE_FIXTURE_HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' }
  const brief = join(project, 'brief.md'); writeFileSync(brief, '# brief\n## Gates\npnpm test\n')
  const launcher = resolve(import.meta.dirname, 'fixtures/launcher-counter/wt-lane.mjs')
  const run = (extra: string[] = []) => spawnSync(process.execPath,
    [launcher, '--dir', project, '--model', 'openai/gpt-5.6-luna', '--brief', brief, ...extra], { encoding: 'utf8', env })
  return { project, env, run }
}

it('refuses a non-repository directory before consent, unless --allow-no-git is explicit', () => {
  const f = fixture()
  const rejected = f.run()
  expect(rejected.status).toBe(2)
  expect(rejected.stderr).toContain(`--dir is not inside a git work tree: ${f.project}`)
  expect(rejected.stderr).toContain(`git worktree add ${f.project}`)
  const allowed = f.run(['--allow-no-git'])
  expect(allowed.status).toBe(1)
  expect(allowed.stderr).toContain('Refused:')
})

it('reaches the consent gate for a committed git fixture', () => {
  const f = fixture()
  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']]) {
    expect(spawnSync('git', args, { cwd: f.project, encoding: 'utf8', env: f.env }).status).toBe(0)
  }
  const result = f.run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Refused:')
})

it('the real hook entry denies an unconsented lane call with the complete hook envelope', () => {
  const f = fixture()
  const hook = resolve(import.meta.dirname, '../../../../plugin/bin/wt-lane-consent-gate-hook.mjs')
  const result = spawnSync(process.execPath, [hook], { encoding: 'utf8', env: f.env,
    input: JSON.stringify({ tool_name: 'Bash', cwd: f.project, tool_input: { command: 'opencode run review' } }) })
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('account has not opted in'),
  } })
})
