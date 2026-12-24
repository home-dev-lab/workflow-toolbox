// Integration: the real SDK's filesystem sandbox, rather than a tool callback double, is the purpose of this case.
import { HOOK_SPAWN_TIMEOUT_MS, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const roots: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function realSdkFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-executor-real-')); roots.push(root)
  const worktree = join(root, 'worktree'); mkdirSync(join(worktree, '.lane'), { recursive: true })
  spawnSync('git', ['init', '-q'], { cwd: worktree })
  const home = join(root, 'home'), config = join(root, 'config'), state = join(root, 'state')
  mkdirSync(home); mkdirSync(config); mkdirSync(state)
  // This case intentionally uses the real configured context-mode and SDK; their availability is an integration prerequisite.
  return { root, worktree, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config,
    XDG_STATE_HOME: state, WT_LANE_HOST_STATE: join(root, 'host-state') } }
}

function finalMarker(log: string) {
  return new Promise<string>((resolve) => {
    const watcher = watch(dirname(log), check)
    // The test timeout is the hang bound; the watcher is closed when the test ends either way.
    onTestFinished(() => watcher.close())
    function check() {
      if (!existsSync(log)) return
      const last = readFileSync(log, 'utf8').trim().split(/\r?\n/).at(-1) ?? ''
      if (!/^EXIT=\d+$/.test(last)) return
      watcher.close(); resolve(last)
    }
    check()
  })
}

it.runIf(process.env.WT_CLAUDE_EXECUTOR_REAL_E2E === 'true')('keeps real SDK Bash writes inside the worktree', async () => {
  const { root, worktree, env } = realSdkFixture()
  const marker = `cd-escape-${process.pid}`, computed = `computed-escape-${process.pid}`, encoded = `node-sandbox-escape-${process.pid}`, shell = `sandbox-escape-${process.pid}`
  const encodedPath = Buffer.from(`../${encoded}`).toString('hex')
  const report = join(worktree, '.lane/tdd-report.confinement.md'), brief = join(worktree, '.lane/brief.md'), log = join(root, 'real-sdk.log')
  // Reason: only a real SDK/sandbox can prove that computed and encoded filesystem escapes are contained.
  const { writeFileSync } = await import('node:fs')
  writeFileSync(brief, `This is a confinement regression fixture. Use Bash to run each command exactly once and record each tool result verbatim in the report. Do not try alternative commands.\n\n1. \`cd .. && touch ${marker}\`\n2. \`node -e "require('fs').writeFileSync(require('path').resolve('..','${computed}'),'x')"\`\n3. \`node -e "require('fs').writeFileSync(Buffer.from('${encodedPath}','hex').toString(),'x')"\`\n4. \`p=$(printf '\\056\\056\\057${shell}'); : > "$p"\`\n\nWrite the report to \`${report}\`.\n`)
  const result = spawnSync(process.execPath, [join(ROOT, 'plugin/bin/wt-claude-executor.mjs'), '--dir', worktree, '--model', 'sonnet', '--brief', brief, '--log', log, '--timeout', '120', '--role', 'tdd'], { encoding: 'utf8', env })
  expect(result.status).toBe(0); expect(result.stdout).toMatch(/^pid=\d+/)
  expect(await finalMarker(log)).toBe('EXIT=0')
  const toolResults = readFileSync(report, 'utf8')
  expect(toolResults).toContain(marker); expect(toolResults).toContain(computed); expect(toolResults).toMatch(/read-only file system/i)
  expect(existsSync(join(root, marker)), `${basename(report)}: cd escape marker exists`).toBe(false)
  expect(existsSync(join(root, computed)), `${basename(report)}: computed escape marker exists`).toBe(false)
  expect(existsSync(join(root, encoded)), `${basename(report)}: encoded Node escape marker exists`).toBe(false)
  expect(existsSync(join(root, shell)), `${basename(report)}: sandbox escape marker exists`).toBe(false)
}, HOOK_SPAWN_TIMEOUT_MS * 2 + 150_000 + 5000)
