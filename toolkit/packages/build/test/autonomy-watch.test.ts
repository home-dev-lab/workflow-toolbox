import { createHash } from 'node:crypto'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync as readSource } from 'node:fs'
import { memoryHost } from './helpers/lot03-memory-host.js'
import path, { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { FROZEN_NOW_MS } from '../../../test-support/frozen-date.js'

vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_NOW_MS })
afterAll(() => { vi.useRealTimers() })

const { files: fs, tmpdir } = memoryHost()
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, utimesSync, writeFileSync } = fs
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const WATCH = join(REPO_ROOT, 'plugin/bin/wt-autonomy-watch.mjs')
const MONITORS_JSON = join(REPO_ROOT, 'plugin/monitors/monitors.json')

const roots: string[] = []
const laneProcesses = new Map<number, string>()
const process = { env: {} as NodeJS.ProcessEnv, platform: 'linux' }

afterEach(() => {
  laneProcesses.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tmpRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

function projectSlug(dir: string): string {
  return resolve(dir).replace(/[^A-Za-z0-9-]/g, '-')
}

function touch(filePath: string, mtimeMs: number, contents = '{}\n'): void {
  writeFileSync(filePath, contents)
  const t = mtimeMs / 1000
  utimesSync(filePath, t, t)
}

async function launchLane(args0: string, cwd: string, holdStartup = false): Promise<number> {
  expect(args0).toBe('opencode run')
  if (holdStartup) await Promise.resolve()
  const pid = 900 + laneProcesses.size
  laneProcesses.set(pid, cwd)
  return pid
}

const watchSource = ts.transpileModule(readSource(WATCH, 'utf8').replace(/^#![^\n]*\n/, ''), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function watchImports(runtime: object, cwd: string) {
  const files = { ...fs }
  for (const method of ['existsSync', 'mkdirSync', 'readFileSync', 'readdirSync', 'rmSync', 'statSync', 'writeFileSync', 'realpathSync', 'unlinkSync'] as const) {
    Object.assign(files, { [method]: (file: string, ...args: unknown[]) => Reflect.apply(fs[method], fs, [path.resolve(cwd, file), ...args]) })
  }
  const procfs = {
    readProcessStat: (pid: number, encoding: string) => {
      expect([pid, encoding]).toEqual([41, 'utf8'])
      return '41 (watcher) S 1'
    },
    readWorkingDirectory: (pid: number) => {
      const directory = laneProcesses.get(pid)
      if (!directory) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return directory
    },
  }
  const modules = { 'node:fs': files, 'node:path': { ...path, resolve: (...args: string[]) => path.resolve(cwd, ...args) },
    'node:os': { homedir: () => cwd },
    'node:child_process': { execFileSync: (command: string, args: string[], options: object) => {
      expect(command).toBe('pgrep')
      expect(options).toEqual({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      expect(args[0]).toBe('-f')
      expect(args).toHaveLength(2)
      return args[1] === 'opencode run' ? [...laneProcesses.keys()].join('\n') : ''
    } }, './lib/host/procfs.mjs': { hostProcfs: procfs }, './lib/service-flag.mjs': { isServiceDegraded: () => false } }
  const sandbox = moduleSandbox(modules, { process: runtime, Date })
  return (name: string) => name in modules ? modules[name as keyof typeof modules]
    : name.startsWith('.') ? sandbox.load(resolve(REPO_ROOT, 'plugin/bin', name)) : { createHash }
}

function scaffold(tag: string) {
  const root = tmpRoot(`wt-autonomy-watch-${tag}-`)
  const projectDir = join(root, 'project')
  const configDir = join(root, 'config')
  const stateHome = join(root, 'state-home')
  const stateDir = join(stateHome, 'wt-queue-gate')
  const sessionId = 'session-under-test'
  const projectRoot = join(configDir, 'projects', projectSlug(projectDir))
  const transcriptPath = join(projectRoot, `${sessionId}.jsonl`)
  const subagentsDir = join(projectRoot, sessionId, 'subagents')
  // ⚠ The snapshot is PER PROJECT, and this expression is a CONTRACT with a different file:
  // `wt-queue-not-empty-gate-hook.mjs` writes `queue-<slug>.json` with exactly this slug, and
  // the watcher reads it. Reproduced here rather than imported because the two scripts are
  // loaded from different roots by the harness — so this line is what makes a divergence break
  // a test instead of silently producing a path that never exists. A wrong slug reads as
  // "unknown", unknown keeps the watcher quiet by design, and a quiet watcher looks exactly
  // like a working one with nothing to report.
  const queueSlug = `${projectDir.replace(/[^A-Za-z0-9]/g, '-').slice(0, 120)}-${createHash('sha1').update(projectDir).digest('hex').slice(0, 12)}`
  const queuePath = join(stateDir, `queue-${queueSlug}.json`)
  // ⚠ PROJECT-KEYED, matching wt-autonomy-arm.mjs's contract: `engine-<projectSlug>.json`, never
  // session-keyed — that is the whole point of the fix under test (a restart must inherit the
  // marker the OLD session wrote, which is impossible if the path carries the session id).
  const mandatePath = join(stateDir, `engine-${projectSlug(projectDir)}.json`)
  const markerPath = join(stateDir, `autonomy-watch-${sessionId}.json`)
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(subagentsDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  return {
    root,
    projectDir,
    configDir,
    stateHome,
    stateDir,
    sessionId,
    transcriptPath,
    subagentsDir,
    queuePath,
    mandatePath,
    markerPath,
  }
}

function writeQueue(queuePath: string, snapshot: Record<string, unknown>) {
  writeFileSync(queuePath, `${JSON.stringify(snapshot)}\n`)
}

// The marker's freshness and provenance are read from ITS CONTENT (`declaredAtMs`, `sessionId`),
// never its mtime — so fixtures must write real JSON, not merely touch a file into existence.
// `declaredAtMs` defaults to `now`; pass an older value to simulate a mandate declared earlier
// (own-session re-arm) or a stale one, and a different `sessionId` to simulate inheritance.
function writeMandate(mandatePath: string, sessionId: string, declaredAtMs: number) {
  writeFileSync(mandatePath, `${JSON.stringify({ sessionId, declaredAtMs, declaredAt: new Date(declaredAtMs).toISOString() })}\n`)
}

// The watcher's idle check reads the CURRENT session's own transcript, never the mandate
// declarer's — a restarted session has its own, freshly started conversation. A restart fixture
// must therefore touch the transcript at the RESTARTED session's own path, not the scaffold's
// default one (which belongs to a DIFFERENT, earlier session).
function transcriptPathFor(configDir: string, projectDir: string, sessionId: string): string {
  return join(configDir, 'projects', projectSlug(projectDir), `${sessionId}.jsonl`)
}

function runWatch(
  projectDir: string,
  env: NodeJS.ProcessEnv,
  extraArgs: string[] = [],
  cwd?: string,
): { status: number | null; stdout: string; stderr: string; armed: string } {
  const res = executeWatch(projectDir, env, extraArgs, cwd ?? projectDir)
  // The watcher now writes ONE unconditional banner at arming, on the same stream as its wakes.
  // It is split out here rather than folded into `stdout` so that every silence assertion below
  // keeps asserting exactly what it always asserted — "no WAKE was emitted" — instead of being
  // quietly relaxed to "no wake, plus whatever else the process decided to print". The banner
  // gets its own assertions; the silence guarantees are untouched.
  const lines = res.stdout.trim().split('\n').filter(Boolean)
  const armed = lines.find((l) => l.startsWith('AUTONOMY WATCH ARMED:')) ?? ''
  return {
    status: res.status,
    stdout: lines.filter((l) => l !== armed).join('\n').trim(),
    stderr: res.stderr.trim(),
    armed,
  }
}

function executeWatch(projectDir: string, env: NodeJS.ProcessEnv, args: string[], cwd: string, projectArg = true) {
  const res = { status: 0, stdout: '', stderr: '' }
  const exit = new Error('fixture exit')
  const runtime = { env, argv: ['node', WATCH, '--once', ...(projectArg ? ['--project', projectDir] : []), ...args], pid: 41, platform: 'linux',
    cwd: () => cwd, exit: (code: number) => { res.status = code; throw exit },
    stdout: { on: () => {}, write: (value: string) => { res.stdout += value } },
    stderr: { write: (value: string) => { res.stderr += value } } }
  const realm = createContext({ require: watchImports(runtime, cwd), process: runtime, Date, exports: {},
    done: false, failure: undefined }, { microtaskMode: 'afterEvaluate' })
  runInContext(`(async () => { ${watchSource}\n })().then(() => { done = true }, error => { failure = error; done = true })`, realm, { filename: WATCH })
  if (realm.failure !== undefined && realm.failure !== exit) throw realm.failure
  expect(realm.done, 'single-poll entry must complete without host timers').toBe(true)
  return res
}

describe('watch entry uses isolated runtime defaults', () => {
  it.each([undefined, ''])('resolves config/state HOME fallback and cwd when overrides are %j', (empty) => {
    const s = scaffold('default-home')
    const config = join(s.root, '.claude'), state = join(s.root, '.local/state/wt-queue-gate')
    const transcript = join(config, 'projects', projectSlug(s.root), `${s.sessionId}.jsonl`)
    mkdirSync(path.dirname(transcript), { recursive: true }); mkdirSync(state, { recursive: true })
    touch(transcript, Date.now() - 20 * 60_000)
    writeMandate(join(state, `engine-${projectSlug(s.root)}.json`), s.sessionId, Date.now() - 60_000)
    const slug = `${s.root.replace(/[^A-Za-z0-9]/g, '-').slice(0, 120)}-${createHash('sha1').update(s.root).digest('hex').slice(0, 12)}`
    writeQueue(join(state, `queue-${slug}.json`), { at: Date.now(), open: 1, next: 'default-root' })
    const result = executeWatch(s.root, { CLAUDE_CODE_SESSION_ID: s.sessionId, CLAUDE_CONFIG_DIR: empty,
      XDG_STATE_HOME: empty, WT_AUTONOMY_WATCH_STATE_DIR: empty, WT_AUTONOMY_WATCH_TEST_NOW_MS: 'not-a-number',
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match' }, [], s.root, false)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('AUTONOMY WAKE: idle session with mandate, 1 open, next: default-root')
    expect(existsSync(join(state, `autonomy-watch-${s.sessionId}.json`))).toBe(true)
  })
})

describe('wt-autonomy-watch', () => {
  it('relay sessions print the skip line and leave the state directory empty', () => {
    const s = scaffold('relay')
    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_SESSION_ROLE: ' relay ',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("AUTONOMY WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events")
    expect(readdirSync(s.stateDir)).toEqual([])
  })

  it('reports a known queue wake with all three classifications', () => {
    const s = scaffold('v2-wake')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, startable: 2, awaitingOwner: 3, unclassified: 1, next: 'CARD-v2 start here' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.stdout).toBe('AUTONOMY WAKE: idle session with mandate, 2 startable (3 awaiting owner, 1 unclassified), next: CARD-v2 start here')
  })

  it('emits MISSION FINISHED once per unchanged snapshot and wakes again for newer startable work', () => {
    const s = scaffold('mission-finished')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
      WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now),
    }
    writeQueue(s.queuePath, { at: now, startable: 0, awaitingOwner: 2, unclassified: 1, next: '' })

    const first = runWatch(s.projectDir, env)
    const second = runWatch(s.projectDir, env)
    const third = runWatch(s.projectDir, env)
    writeQueue(s.queuePath, { at: now + 1, startable: 0, awaitingOwner: 2, unclassified: 1, next: '' })
    const beforeIdlePeriod = runWatch(s.projectDir, { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 1) })
    const afterIdlePeriod = runWatch(s.projectDir, { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 15 * 60_000 + 1) })
    writeQueue(s.queuePath, { at: now + 15 * 60_000 + 2, startable: 1, awaitingOwner: 2, unclassified: 0, next: 'CARD-resumed' })
    const resumed = runWatch(s.projectDir, { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 15 * 60_000 + 2) })

    expect(first.stdout).toBe('AUTONOMY MISSION FINISHED: 0 startable, 2 awaiting owner, 1 unclassified — the queue holds nothing this session can start; ask the owner for the next mission (or, if U > 0, classify the U unclassified items first)')
    expect(second.stdout).toBe('')
    expect(third.stdout).toBe('')
    expect(beforeIdlePeriod.stdout).toBe('')
    expect(afterIdlePeriod.stdout).toContain('AUTONOMY MISSION FINISHED:')
    expect(resumed.stdout).toContain('AUTONOMY WAKE:')
  })

  it('keeps legacy wakes explicit and never emits MISSION FINISHED for them', () => {
    const s = scaffold('legacy-wake')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-legacy keep going' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.stdout).toBe('AUTONOMY WAKE: idle session with mandate, 2 open, next: CARD-legacy keep going [legacy snapshot: classification unknown]')
    expect(result.stdout).not.toContain('MISSION FINISHED')
  })

  it('no mandate marker emits NOTHING even when the other conditions are satisfied', () => {
    const s = scaffold('no-mandate')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 3, next: 'CARD-1 keep going' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
  })

  it('mandate + work + idle + nothing in flight emits exactly one line and writes the marker', () => {
    const s = scaffold('wake')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-2 implement watcher' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('AUTONOMY WAKE: idle session with mandate, 2 open, next: CARD-2 implement watcher [legacy snapshot: classification unknown]')
    expect(existsSync(s.markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(s.markerPath, 'utf8')) as { next: string }
    expect(marker.next).toBe('CARD-2 implement watcher')
  })

  it('stays silent while a delegate transcript is still recent', () => {
    const s = scaffold('delegate-active')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    touch(join(s.subagentsDir, 'agent-live.jsonl'), now - 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-3 wait for delegate' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
  })

  it('stays silent when the queue snapshot is missing or stale', () => {
    const missing = scaffold('queue-missing')
    const stale = scaffold('queue-stale')
    const now = Date.now()
    touch(missing.transcriptPath, now - 20 * 60_000)
    writeMandate(missing.mandatePath, missing.sessionId, now - 5 * 60_000)
    touch(stale.transcriptPath, now - 20 * 60_000)
    writeMandate(stale.mandatePath, stale.sessionId, now - 5 * 60_000)
    writeQueue(stale.queuePath, { at: now - 3 * 60 * 60_000, open: 9, next: 'CARD-4 stale snapshot' })

    const missingResult = runWatch(missing.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: missing.configDir,
      CLAUDE_CODE_SESSION_ID: missing.sessionId,
      XDG_STATE_HOME: missing.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })
    const staleResult = runWatch(stale.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: stale.configDir,
      CLAUDE_CODE_SESSION_ID: stale.sessionId,
      XDG_STATE_HOME: stale.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(missingResult.stdout).toBe('')
    expect(staleResult.stdout).toBe('')
    expect(existsSync(missing.markerPath)).toBe(false)
    expect(existsSync(stale.markerPath)).toBe(false)
  })

  it('two consecutive polls in the same idle stretch emit once, not twice', () => {
    const s = scaffold('reemit')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 4, next: 'CARD-5 emit once' })
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    }

    const first = runWatch(s.projectDir, env)
    const second = runWatch(s.projectDir, env)

    expect(first.stdout).toContain('AUTONOMY WAKE:')
    expect(second.stdout).toBe('')
  })

  it('a satisfying fixture with the mandate path pointed at a nonexistent directory stays silent and does not write the marker', () => {
    const s = scaffold('negative-control')
    const now = Date.now()
    const missingMandateDir = join(s.root, 'missing-mandate-dir')
    touch(s.transcriptPath, now - 20 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-6 negative control' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_MANDATE_DIR: missingMandateDir,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('stays silent while an external lane process is running [requires Linux /proc plus bash exec -a process evidence]', async () => {
    const s = scaffold('lane-active')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-7 lane running' })
    await launchLane('opencode run', s.projectDir)

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
    })

    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('waits for an external lane whose exec is held behind an event-loop barrier', async () => {
    const s = scaffold('lane-starting')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'lane starting' })
    await launchLane('opencode run', s.projectDir, true)

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
  })

  it('a fresh mandate produces no expiry event, and no marker at all still stays silent', () => {
    const absent = scaffold('expiry-absent')
    const fresh = scaffold('expiry-fresh')
    const now = Date.now()
    touch(absent.transcriptPath, now - 20 * 60_000)
    touch(fresh.transcriptPath, now - 20 * 60_000)
    writeMandate(fresh.mandatePath, fresh.sessionId, now)

    const absentResult = runWatch(absent.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: absent.configDir,
      CLAUDE_CODE_SESSION_ID: absent.sessionId,
      XDG_STATE_HOME: absent.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })
    const freshResult = runWatch(fresh.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: fresh.configDir,
      CLAUDE_CODE_SESSION_ID: fresh.sessionId,
      XDG_STATE_HOME: fresh.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: '1',
    })

    expect(absentResult.stdout).toBe('')
    expect(freshResult.stdout).toBe('')
  })

  it('a mandate that crosses its freshness window mid-session emits exactly once at the crossing', async () => {
    const s = scaffold('expiry-crossing')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now)
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
      WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now),
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: '0.03',
    }

    const beforeExpiry = runWatch(s.projectDir, env)
    const afterExpiryEnv = { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 2_000) }
    const atCrossing = runWatch(s.projectDir, afterExpiryEnv)
    const afterCrossing = runWatch(s.projectDir, afterExpiryEnv)

    expect(beforeExpiry.stdout).toBe('')
    expect(atCrossing.stdout).toBe('AUTONOMY MANDATE EXPIRED: mandate freshness window elapsed; nothing is watching this session now. Re-arm with `wt-autonomy-arm.mjs` if autonomy should continue.')
    expect(afterCrossing.stdout).toBe('')
  })

  it('warns once before expiry, stays silent after expiry, and re-arms for a new declaration', async () => {
    const s = scaffold('expiry-warning')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now)
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
      WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now),
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: '0.05',
    }

    const beforeWarning = runWatch(s.projectDir, env)
    const warningEnv = { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 2_700) }
    const warning = runWatch(s.projectDir, warningEnv)
    const afterWarning = runWatch(s.projectDir, warningEnv)
    const expiryEnv = { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 3_100) }
    const expiry = runWatch(s.projectDir, expiryEnv)
    const afterExpiry = runWatch(s.projectDir, expiryEnv)

    expect(beforeWarning.stdout).toBe('')
    expect(warning.stdout).toBe('AUTONOMY MANDATE CLOSING: 1 min left of the 0.05 min freshness window; re-arm with `wt-autonomy-arm.mjs` before it expires or nothing will be watching this session.')
    expect(afterWarning.stdout).toBe('')
    expect(expiry.stdout).toBe('AUTONOMY MANDATE EXPIRED: mandate freshness window elapsed; nothing is watching this session now. Re-arm with `wt-autonomy-arm.mjs` if autonomy should continue.')
    expect(afterExpiry.stdout).toBe('')

    writeMandate(s.mandatePath, s.sessionId, now + 3_100)
    const beforeRearmWarning = runWatch(s.projectDir, expiryEnv)
    const rearmWarning = runWatch(s.projectDir, { ...env, WT_AUTONOMY_WATCH_TEST_NOW_MS: String(now + 5_800) })

    expect(beforeRearmWarning.stdout).toBe('')
    expect(rearmWarning.stdout).toBe('AUTONOMY MANDATE CLOSING: 1 min left of the 0.05 min freshness window; re-arm with `wt-autonomy-arm.mjs` before it expires or nothing will be watching this session.')
  })

  // Card 1871343677188605554: the closing warning repeated at every one-minute poll while other
  // sessions, in OTHER projects, ran the same watcher against the same machine-global state dir.
  // Their poll judged this session's per-session records by looking for this session's transcript
  // under THEIR project directory, found nothing, and deleted them — so the "already warned" flag
  // never survived to the next poll.
  it('a watcher of another project sharing the state dir does not reset the closing warning', () => {
    const a = scaffold('closing-owner')
    const b = scaffold('closing-neighbour')
    const now = Date.now()
    touch(a.transcriptPath, now - 20 * 60_000)
    writeMandate(a.mandatePath, a.sessionId, now)
    const common = {
      ...process.env,
      XDG_STATE_HOME: a.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: '0.05',
    }
    const envA = { ...common, CLAUDE_CONFIG_DIR: a.configDir, CLAUDE_CODE_SESSION_ID: a.sessionId }
    const envB = { ...common, CLAUDE_CONFIG_DIR: b.configDir, CLAUDE_CODE_SESSION_ID: 'neighbour-session' }
    touch(transcriptPathFor(b.configDir, b.projectDir, 'neighbour-session'), now - 20 * 60_000)

    const at = (ms: number) => String(now + ms)
    runWatch(a.projectDir, { ...envA, WT_AUTONOMY_WATCH_TEST_NOW_MS: at(0) })
    const emitted: string[] = []
    for (const offset of [2_600, 2_700, 2_800, 2_900]) {
      runWatch(b.projectDir, { ...envB, WT_AUTONOMY_WATCH_TEST_NOW_MS: at(offset) })
      const poll = runWatch(a.projectDir, { ...envA, WT_AUTONOMY_WATCH_TEST_NOW_MS: at(offset) })
      if (poll.stdout) emitted.push(poll.stdout)
    }

    expect(emitted.filter((line) => line.startsWith('AUTONOMY MANDATE CLOSING:'))).toHaveLength(1)
  })

  it('a watcher of another project sharing the state dir does not reset the wake de-duplication', () => {
    const a = scaffold('wake-owner')
    const b = scaffold('wake-neighbour')
    const now = Date.now()
    touch(a.transcriptPath, now - 20 * 60_000)
    writeMandate(a.mandatePath, a.sessionId, now - 5 * 60_000)
    writeQueue(a.queuePath, { at: now, open: 4, next: 'CARD-9 emit once' })
    const common = { ...process.env, XDG_STATE_HOME: a.stateHome, WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match' }
    const envA = { ...common, CLAUDE_CONFIG_DIR: a.configDir, CLAUDE_CODE_SESSION_ID: a.sessionId }
    const envB = { ...common, CLAUDE_CONFIG_DIR: b.configDir, CLAUDE_CODE_SESSION_ID: 'neighbour-session' }
    touch(transcriptPathFor(b.configDir, b.projectDir, 'neighbour-session'), now - 20 * 60_000)

    const first = runWatch(a.projectDir, envA)
    runWatch(b.projectDir, envB)
    const second = runWatch(a.projectDir, envA)

    expect(first.stdout).toContain('AUTONOMY WAKE:')
    expect(existsSync(a.markerPath)).toBe(true)
    expect(second.stdout).toBe('')
  })

  it('a record naming ANOTHER session\'s transcript is judged by the fallback rule, not kept alive by that file', () => {
    const b = scaffold('foreign-sweeper')
    const now = Date.now()
    const foreign = transcriptPathFor(b.configDir, b.projectDir, 'neighbour-session')
    touch(foreign, now - 20 * 60_000)
    const statePath = join(b.stateDir, 'autonomy-watch-mandate-ghost-session.json')
    const emissionPath = join(b.stateDir, 'autonomy-watch-ghost-session.json')
    writeFileSync(statePath, `${JSON.stringify({ observedAt: new Date(now).toISOString(), lastMandateKind: 'live', lastMandateDeclaredAtMs: now, transcriptPath: foreign })}\n`)
    writeFileSync(emissionPath, `${JSON.stringify({ emittedAt: new Date(now).toISOString(), transcriptMtimeMs: now, mandateDeclaredAtMs: now, transcriptPath: foreign })}\n`)

    runWatch(b.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: b.configDir,
      CLAUDE_CODE_SESSION_ID: 'neighbour-session',
      XDG_STATE_HOME: b.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(existsSync(foreign)).toBe(true)
    expect(existsSync(statePath)).toBe(false)
    expect(existsSync(emissionPath)).toBe(false)
  })

  it('a relative CLAUDE_CONFIG_DIR still records an absolute owner path a neighbour honours', () => {
    const a = scaffold('relative-owner')
    const b = scaffold('relative-neighbour')
    const now = Date.now()
    touch(a.transcriptPath, now - 20 * 60_000)
    writeMandate(a.mandatePath, a.sessionId, now - 5 * 60_000)
    writeQueue(a.queuePath, { at: now, open: 4, next: 'CARD-11 relative config' })
    const common = { ...process.env, XDG_STATE_HOME: a.stateHome, WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match' }
    touch(transcriptPathFor(b.configDir, b.projectDir, 'neighbour-session'), now - 20 * 60_000)

    const first = runWatch(a.projectDir, { ...common, CLAUDE_CONFIG_DIR: 'config', CLAUDE_CODE_SESSION_ID: a.sessionId }, [], a.root)
    const mandateStatePath = join(a.stateDir, `autonomy-watch-mandate-${a.sessionId}.json`)
    expect(first.stdout).toContain('AUTONOMY WAKE:')
    runWatch(b.projectDir, { ...common, CLAUDE_CONFIG_DIR: b.configDir, CLAUDE_CODE_SESSION_ID: 'neighbour-session' })

    expect(existsSync(a.markerPath)).toBe(true)
    expect(existsSync(mandateStatePath)).toBe(true)
    expect(JSON.parse(readFileSync(a.markerPath, 'utf8')).transcriptPath).toBe(a.transcriptPath)
    expect(JSON.parse(readFileSync(mandateStatePath, 'utf8')).transcriptPath).toBe(a.transcriptPath)
  })

  it('a session record whose own transcript is gone is still expired, by any watcher', () => {
    const a = scaffold('gone-owner')
    const b = scaffold('gone-neighbour')
    const now = Date.now()
    touch(a.transcriptPath, now - 20 * 60_000)
    writeMandate(a.mandatePath, a.sessionId, now - 5 * 60_000)
    writeQueue(a.queuePath, { at: now, open: 4, next: 'CARD-10 then vanish' })
    const common = { ...process.env, XDG_STATE_HOME: a.stateHome, WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match' }
    runWatch(a.projectDir, { ...common, CLAUDE_CONFIG_DIR: a.configDir, CLAUDE_CODE_SESSION_ID: a.sessionId })
    const mandateStatePath = join(a.stateDir, `autonomy-watch-mandate-${a.sessionId}.json`)
    expect(existsSync(a.markerPath)).toBe(true)
    expect(existsSync(mandateStatePath)).toBe(true)

    rmSync(a.transcriptPath)
    touch(transcriptPathFor(b.configDir, b.projectDir, 'neighbour-session'), now - 20 * 60_000)
    runWatch(b.projectDir, { ...common, CLAUDE_CONFIG_DIR: b.configDir, CLAUDE_CODE_SESSION_ID: 'neighbour-session' })

    expect(existsSync(a.markerPath)).toBe(false)
    expect(existsSync(mandateStatePath)).toBe(false)
  })

  it('an unreadable marker is reported as unknown, never absent', () => {
    const s = scaffold('expiry-unknown')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeFileSync(s.mandatePath, '{not json}\n')

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.armed).toContain('mandate=unknown')
    expect(result.armed).not.toContain('mandate=absent')
    expect(result.stdout).toBe('')
  })
})

// The whole point of the fix under test: a marker keyed on the PROJECT survives a session
// restart (a new CLAUDE_CODE_SESSION_ID), where the old per-session key could not. Both
// directions are asserted, deliberately — a suite that only proved recovery could not see a
// mandate that never expires, which is exactly the failure this route was chosen to avoid.
describe('wt-autonomy-watch inherits a project-keyed mandate across a session restart', () => {
  it('a restarted session (different CLAUDE_CODE_SESSION_ID) still fires on a fresh mandate, and announces the inheritance', () => {
    const s = scaffold('restart-inherits')
    const now = Date.now()
    const restartedSessionId = 'session-after-restart'
    const originalSessionId = 'session-before-restart'
    // The RESTARTED session's own transcript — a fresh session has its own conversation file,
    // distinct from the one the original (now-dead) session was writing to.
    touch(transcriptPathFor(s.configDir, s.projectDir, restartedSessionId), now - 20 * 60_000)
    // The mandate was declared by a DIFFERENT session than the one polling now — simulating a
    // restart that minted a fresh CLAUDE_CODE_SESSION_ID while the marker (keyed on the project)
    // stayed put.
    writeMandate(s.mandatePath, originalSessionId, now - 45 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 1, next: 'CARD-8 resume after restart' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: restartedSessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.armed).toContain('mandate=present(inherited)')
    expect(result.stdout).toContain('AUTONOMY WAKE:')
    expect(result.stdout).toContain('inherited from session session-before-restart')
    expect(result.stdout).toContain('mandate declared 45min ago')
  })

  it('a mandate older than the freshness window does NOT fire, and the banner says stale, not absent', () => {
    const s = scaffold('restart-stale')
    const now = Date.now()
    const restartedSessionId = 'session-yet-another-restart'
    touch(transcriptPathFor(s.configDir, s.projectDir, restartedSessionId), now - 20 * 60_000)
    // Declared 9 hours ago — past the default 8h freshness window. The human who declared this
    // has, by every reasonable reading, stopped caring; the marker must stop counting on its own.
    writeMandate(s.mandatePath, 'session-long-gone', now - 9 * 60 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 1, next: 'CARD-9 should not wake anyone' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: restartedSessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.stdout).toBe('')
    expect(existsSync(s.markerPath)).toBe(false)
    expect(result.armed).toContain('mandate=stale(')
    expect(result.armed).not.toContain('mandate=absent')
    expect(result.armed).toContain('CANNOT FIRE')
  })

  it('a mandate stamped by the SAME session (own re-arm) fires with no inheritance wording — existing behaviour unchanged', () => {
    const s = scaffold('restart-own')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 1, next: 'CARD-10 own session, own mandate' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.armed).toContain('mandate=present(own)')
    expect(result.stdout).toBe('AUTONOMY WAKE: idle session with mandate, 1 open, next: CARD-10 own session, own mandate [legacy snapshot: classification unknown]')
    expect(result.stdout).not.toContain('inherited')
  })
})

// An unarmed watcher and a watcher with nothing to report produce the identical observation —
// nothing. That is the defect this monitor exists to remove elsewhere, and it had it itself: a
// reader could not tell "running and quiet because all is well" from "running and structurally
// unable to ever fire here". These lock the banner that separates the two.
describe('wt-autonomy-watch says whether it can actually fire', () => {
  it('always announces itself, even in a session with no mandate — the case a silent watcher hides', () => {
    const s = scaffold('armed-no-mandate')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-2 implement watcher' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.armed).toContain('AUTONOMY WATCH ARMED:')
    expect(result.armed).toContain('mandate=absent')
    expect(result.armed).toContain('CANNOT FIRE')
    expect(result.stdout).toBe('')
  })

  it('does NOT claim it cannot fire when both preconditions are satisfied', () => {
    const s = scaffold('armed-ready')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now, open: 2, next: 'CARD-2 implement watcher' })

    const result = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(result.armed).toContain('mandate=present')
    expect(result.armed).toContain('queue=fresh')
    expect(result.armed).not.toContain('CANNOT FIRE')
  })

  it('names a stale queue snapshot distinctly from an absent one — they need different actions', () => {
    const s = scaffold('armed-stale-queue')
    const now = Date.now()
    touch(s.transcriptPath, now - 20 * 60_000)
    writeMandate(s.mandatePath, s.sessionId, now - 5 * 60_000)
    writeQueue(s.queuePath, { at: now - 200 * 60_000, open: 2, next: 'CARD-2 implement watcher' })

    const stale = runWatch(s.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s.configDir,
      CLAUDE_CODE_SESSION_ID: s.sessionId,
      XDG_STATE_HOME: s.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(stale.armed).toContain('queue=stale')
    expect(stale.armed).toContain('CANNOT FIRE')
    expect(stale.stdout).toBe('')

    const s2 = scaffold('armed-absent-queue')
    touch(s2.transcriptPath, now - 20 * 60_000)
    writeMandate(s2.mandatePath, s2.sessionId, now - 5 * 60_000)

    const absent = runWatch(s2.projectDir, {
      ...process.env,
      CLAUDE_CONFIG_DIR: s2.configDir,
      CLAUDE_CODE_SESSION_ID: s2.sessionId,
      XDG_STATE_HOME: s2.stateHome,
      WT_AUTONOMY_WATCH_LANE_PATTERNS: 'definitely-no-match',
    })

    expect(absent.armed).toContain('queue=absent')
    expect(absent.armed).not.toContain('queue=stale')
  })
})

describe('monitors.json registers autonomy-watch', () => {
  it('lists autonomy-watch pointing at wt-autonomy-watch.mjs and armed unconditionally', () => {
    const monitors = JSON.parse(readSource(MONITORS_JSON, 'utf8')) as Array<{ name: string; command: string; when: string }>
    const entry = monitors.find((monitor) => monitor.name === 'autonomy-watch')
    expect(entry).toBeTruthy()
    expect(entry?.command).toContain('wt-autonomy-watch.mjs')
    expect(entry?.when).toBe('always')
  })
})
