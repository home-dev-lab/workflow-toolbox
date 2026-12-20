// Integration: these rows need a real detached child process or a real loopback socket, because that real behaviour is what they check.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const BIN = join(ROOT, 'plugin/bin')
const REFRESH = join(BIN, 'wt-actionable-snapshot-refresh.mjs')
const GATE = join(BIN, 'wt-actionable-gate-hook.mjs')
const roots: string[] = []
// One shared deadline per hook run covers every pid wait and exit wait; a kill adds only a short grace.
// Worst case with one root: CLEANUP_BUDGET_MS + KILL_GRACE_MS + RM_RETRY_MS = 10.5 s, under the 15 s config hookTimeout
// and under the explicit CLEANUP_HOOK_TIMEOUT_MS passed to afterEach.
const CLEANUP_BUDGET_MS = 8_000
const KILL_GRACE_MS = 2_000
const RM_RETRY_MS = 5 * 100
const CLEANUP_HOOK_TIMEOUT_MS = 20_000
const pidsFile = (root: string) => join(root, 'children.pids')
const stubPath = (root: string) => join(root, 'refresh-stub.mjs')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}
function recordedPids(root: string) {
  return existsSync(pidsFile(root)) ? readFileSync(pidsFile(root), 'utf8').split('\n').filter(Boolean).map(Number) : []
}
// A launch was recorded and its stub still exists, so a detached child is expected to report its pid.
function childExpected(root: string) {
  const dir = join(root, 'state/wt-actionable')
  return existsSync(stubPath(root)) && existsSync(dir) && readdirSync(dir).some((name) => name.endsWith('.auto-refresh.json'))
}
async function until(condition: () => boolean, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end && !condition();) await sleep(50)
  return condition()
}
// Cleanup never races a live child: a live process holding its cwd inside the temp dir makes Windows refuse the removal (EPERM).
// Waits for each recorded child to exit within the shared deadline, then kills the exact pid that outlived it.
async function settleChildren(root: string, deadline = Date.now() + CLEANUP_BUDGET_MS) {
  const left = () => Math.max(0, deadline - Date.now())
  if (childExpected(root)) await until(() => recordedPids(root).length > 0, left())
  for (const pid of recordedPids(root)) {
    if (await until(() => !alive(pid), left())) continue
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    await until(() => !alive(pid), KILL_GRACE_MS)
  }
}
afterEach(async () => {
  const deadline = Date.now() + CLEANUP_BUDGET_MS
  for (const root of roots.splice(0)) {
    await settleChildren(root, deadline)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, CLEANUP_HOOK_TIMEOUT_MS)

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-actionable-bounded-')))
  roots.push(root)
  const cwd = join(root, 'project')
  const state = join(root, 'state/wt-actionable')
  mkdirSync(join(cwd, '.claude'), { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(join(cwd, '.claude/planka.json'), JSON.stringify({ boardId: 'board' }))
  const prefix = join(state, cwd.replace(/[^A-Za-z0-9-]/g, '-'))
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, '{}\n')
  const fixture = join(root, 'lanes.json')
  writeFileSync(fixture, JSON.stringify({ hookPid: 100, processes: [] }))
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: undefined, CLAUDE_CONFIG_DIR: join(root, 'config'),
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), WT_GUARD_JOURNAL_DIR: join(root, 'journal'),
    XDG_STATE_HOME: join(root, 'state'), WT_AUTONOMY_WATCH_MANDATE_DIR: join(root, 'mandate'),
    WT_ACTIONABLE_MAX_SPILL_BYTES: undefined, WT_ACTIONABLE_DEPS_TIMEOUT_MS: undefined,
    WT_ACTIONABLE_REFRESH_TIMEOUT_MS: undefined, WT_ACTIONABLE_AUTO_REFRESH_AFTER_MS: undefined,
    WT_ACTIONABLE_PROPOSAL_MAX_AGE_MS: undefined, WT_ACTIONABLE_STALE_AFTER_MS: undefined,
    WT_ACTIONABLE_BLOCK_MAX: undefined,
    WT_ACTIONABLE_LANE_FIXTURE_PATH: fixture }
  return { root, cwd, state, prefix, env, transcript }
}
type Project = ReturnType<typeof project>
function json(path: string) { return JSON.parse(readFileSync(path, 'utf8')) }
function stop(p: Project, cwd = p.cwd) {
  const now = Date.now()
  const clock = `data:text/javascript,Date.now=()=>${now}`
  const args = (p.env as NodeJS.ProcessEnv).NODE_OPTIONS ? [GATE] : ['--import', clock, GATE]
  const result = spawnSync(process.execPath, args, { env: p.env, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'Stop', cwd, session_id: 'test', transcript_path: p.transcript }) })
  expect(result.status).toBe(0)
  return result.stdout ? JSON.parse(result.stdout) : {}
}
function optIn(p: Project) {
  writeFileSync(join(p.cwd, '.claude/planka.json'), JSON.stringify({ boardId: 'board', actionableAutoRefresh: true }))
}
const RECORD_PID = (root: string) => `import { appendFileSync as recordPid } from 'node:fs'; recordPid(${JSON.stringify(pidsFile(root))}, process.pid + '\\n');\n`
function stub(p: Project, source = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(join(p.root, 'marker'))}, process.cwd() + '\\n')`) {
  const path = stubPath(p.root)
  writeFileSync(path, RECORD_PID(p.root) + source)
  p.env = { ...p.env, WT_ACTIONABLE_REFRESH_BIN: path } as typeof p.env
  return path
}
  it('cleanup waits for the recorded detached child to exit before the temp dir is removed', async () => {
    const p = project(); optIn(p)
    stub(p, 'setTimeout(() => {}, 1500)')
    stop(p)
    await settleChildren(p.root)
    const pids = recordedPids(p.root)
    expect(pids).toHaveLength(1)
    expect(alive(pids[0]!)).toBe(false)
  })

  it('the cleanup bound fits inside the configured hook timeout with margin', () => {
    const configured = Number(/hookTimeout:\s*([\d_]+)/.exec(readFileSync(join(ROOT, 'toolkit/vitest.config.mts'), 'utf8'))?.[1]?.replace(/_/g, ''))
    expect(configured).toBeGreaterThan(0)
    expect(CLEANUP_BUDGET_MS + KILL_GRACE_MS + RM_RETRY_MS).toBeLessThan(configured)
    expect(CLEANUP_BUDGET_MS + KILL_GRACE_MS + RM_RETRY_MS).toBeLessThan(CLEANUP_HOOK_TIMEOUT_MS)
  })

  it('the parent exits before the detached child finishes', async () => {
    const p = project(); optIn(p)
    stub(p, `import { writeFileSync } from 'node:fs'; setTimeout(() => writeFileSync(${JSON.stringify(join(p.root, 'finished'))}, 'yes'), 700)`)
    stop(p)
    expect(existsSync(`${p.prefix}.auto-refresh.json`)).toBe(true)
    expect(existsSync(join(p.root, 'finished'))).toBe(false)
    await expect.poll(() => existsSync(join(p.root, 'finished')), { timeout: 30_000 }).toBe(true)
  })

  it('a fake endpoint that never answers exits within its bound with plain failure and state', async () => {
    const p = project()
    const server = createServer(() => {})
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    const started = Date.now()
    try {
      const child = spawn(process.execPath, [REFRESH, '--timeout-s', '0.2'], { cwd: p.cwd,
        env: { ...p.env, BOARD_LIST_MCP_URL: `http://127.0.0.1:${address.port}/mcp` } })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
      expect(code).toBe(1)
      expect(stderr).toContain('Actionability snapshot refresh did not finish within 0.2 s (board acquisition)')
      expect(Date.now() - started).toBeLessThan(2200)
      expect(json(`${p.prefix}.project-state.json`)).toMatchObject({ lastOutcome: 'unavailable', lastReason: 'refresh-timeout' })
      expect(readFileSync(join(p.state, 'actionable-producer-journal.jsonl'), 'utf8')).toContain('refresh-timeout')
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  })
