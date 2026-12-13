// Integration: the native parser performance bound and CLI wiring require real process execution and elapsed time.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, expect, it } from 'vitest'

const root = mkdtempSync(join(tmpdir(), 'live-tree-integration-'))
const live = join(root, '.claude', 'rules')
mkdirSync(join(live, '.git'), { recursive: true })
afterAll(() => rmSync(root, { recursive: true, force: true }))
const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-live-config-tree-guard-hook.mjs', import.meta.url))
const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'),
  WT_GUARD_JOURNAL_DIR: join(root, 'journal'), WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
const repeatedGit = (count: number) => `printf '%s' '${'git '.repeat(count)}switch main'`
const rows: [string, string, string, string][] = [
  ['git, 50000 spaces and reset --hard', `git${' '.repeat(50_000)}reset --hard`, 'deny', live],
  ['a 30-space redirect target after reset --hard', `git reset --hard > '${' '.repeat(30)}'`, 'deny', live],
  ['a 100000-space redirect target after reset --hard', `git reset --hard > '${' '.repeat(100_000)}'`, 'deny', live],
  ['git, 50000 spaces and reset --hard outside the live tree', `git${' '.repeat(50_000)}reset --hard`, 'silent', root],
  ['32000 repeated git words (128 KB)', repeatedGit(32_000), 'deny', live],
  ['64000 repeated git words (256 KB)', repeatedGit(64_000), 'deny', live],
  ['17000 repeated checkouts outside the live tree (256 KB)', 'git checkout x '.repeat(17_000), 'silent', root],
]

for (const [name, command, expected, cwd] of rows) {
  it(`${name} finishes within 1 s with the verdict ${expected}`, () => {
    const started = performance.now()
    const result = spawnSync(process.execPath, [hook], { cwd, env, encoding: 'utf8', timeout: 5_000,
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } }) })
    const elapsed = performance.now() - started
    expect(result.status, 'hook must finish, not time out').toBe(0)
    const verdict = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision ?? 'warn' : 'silent'
    expect(verdict).toBe(expected)
    expect(elapsed).toBeLessThan(1_000)
  })
}
