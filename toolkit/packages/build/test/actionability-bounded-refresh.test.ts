// @ts-expect-error test-only in-process adapter
import { fixedDate, runPlugin, runVirtualCommand as spawnSync, sandboxEnv } from '../../../test-support/in-process-plugin.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
import { virtualPath } from '../../../test-support/virtual-path.mjs'
import { readFileSync as readRepositoryFile } from 'node:fs'
import { join as nativeJoin } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error runtime module
import { collectCompleteCards } from '../../../../plugin/bin/lib/actionability-board-collect.mjs'

// Every hook, producer and refresh run below executes in the in-process plugin loader: fixture files live on
// the virtual filesystem, the clock is the loader's fixed instant (or the instant a case passes), a detached
// refresh launch reaches the recording spawn double below, and the board endpoint is a fake fetch. The cases
// whose purpose is a real detached child or a real socket live in actionability-bounded-refresh.integration.test.ts.
const { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } = files
const tmpdir = () => '/virtual/tmp'
const Date = fixedDate()
const process = { env: sandboxEnv, execPath: '/virtual/node' }
const { join } = virtualPath()
const readFileSync = (file: string, encoding: 'utf8') => files.readFileSync(file, encoding) as string

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const BIN = nativeJoin(ROOT, 'plugin/bin')
const PRODUCER = nativeJoin(BIN, 'wt-actionable-snapshot-producer-hook.mjs')
const REFRESH = nativeJoin(BIN, 'wt-actionable-snapshot-refresh.mjs')
const GATE = nativeJoin(BIN, 'wt-actionable-gate-hook.mjs')
const MANIFEST = nativeJoin(ROOT, 'plugin/.claude-plugin/plugin.json')
const KNOWN_ISSUES = nativeJoin(ROOT, 'docs/public/known-issues.md')
const CHANGELOG = nativeJoin(ROOT, 'plugin/CHANGELOG.md')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Call = unknown[]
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
    WT_ACTIONABLE_LANE_FIXTURE_PATH: fixture } as Record<string, string | undefined>
  // One ordered list of every call the gate makes on the detached-launch double, and what the "child" does.
  const launches: Call[] = []
  return { root, cwd, state, prefix, env, transcript, launches, child: (() => {}) as () => void, launchError: null as Error | null }
}
type Project = ReturnType<typeof project>
function json(path: string) { return JSON.parse(readFileSync(path, 'utf8')) }
function run(source: string, p: Project) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], { env: p.env, encoding: 'utf8', timeout: 120_000 })
}
function payload(p: Project, extra: Record<string, unknown> = {}) {
  return { tool_name: 'mcp__planka__find_cards', tool_input: { boardId: 'board' }, cwd: p.cwd,
    tool_response: { content: [{ type: 'text', text: JSON.stringify([{ id: '100020', name: 'Ready',
      listName: 'Next', listId: 'next', description: 'Depends-on: none' }]) }] }, ...extra }
}
// `after` runs once the synchronous producer returns: the simulated process has no exit event.
function produce(p: Project, extra: Record<string, unknown> = {}, before = '', after = '') {
  return run(`${before}\nconst { produceSnapshot } = await import(${JSON.stringify(pathToFileURL(PRODUCER).href)}); produceSnapshot(${JSON.stringify(payload(p, extra))})\n${after}`, p)
}
function snapshot(p: Project, at = Date.now() - 20 * 60_000) {
  writeFileSync(`${p.prefix}.json`, JSON.stringify({ at, actionable: 2, next: 'Ready', workPossible: true,
    reason: '', blockedUntil: null, inFlightUntil: null }))
  return at
}
function failure(p: Project, extra: Record<string, unknown> = {}) {
  writeFileSync(`${p.prefix}.project-state.json`, JSON.stringify({ optedIn: true, heartbeatAt: Date.now(),
    lastOutcome: 'unavailable', lastReason: 'refresh-timeout', ...extra }))
}
// The double records the exact spawn argv and options, then every listener and unref call, in order.
function launcher(p: Project) {
  return (command: string, args: string[], options: Record<string, unknown>) => {
    p.launches.push(['spawn', command, args, options])
    p.child()
    return {
      once: (event: string, listener: (error: Error) => void) => {
        p.launches.push(['once', event])
        if (p.launchError) listener(p.launchError)
      },
      unref: () => { p.launches.push(['unref']) },
    }
  }
}
function stop(p: Project, cwd = p.cwd, now = Date.now()) {
  const result = runPlugin(GATE, { env: p.env, now, spawn: launcher(p),
    input: JSON.stringify({ hook_event_name: 'Stop', cwd, session_id: 'test', transcript_path: p.transcript }) })
  expect(result.status).toBe(0)
  return result.stdout ? JSON.parse(result.stdout) : {}
}
function live(p: Project, cwd = p.cwd) {
  mkdirSync(join(p.root, 'mandate'), { recursive: true })
  writeFileSync(join(p.root, 'mandate', `engine-${cwd.replace(/[^A-Za-z0-9-]/g, '-')}.json`),
    JSON.stringify({ declaredAtMs: Date.now(), sessionId: 'test' }))
}
function optIn(p: Project) {
  writeFileSync(join(p.cwd, '.claude/planka.json'), JSON.stringify({ boardId: 'board', actionableAutoRefresh: true }))
}
const stubPath = (root: string) => join(root, 'refresh-stub.mjs')
// The stub is never executed in a unit case: the launch double stands for the detached child.
function stub(p: Project) {
  const path = stubPath(p.root)
  writeFileSync(path, '// launched only through the recording spawn double\n')
  p.env = { ...p.env, WT_ACTIONABLE_REFRESH_BIN: path }
  return path
}
// The exact detached launch the gate must request for this project.
function launchedOnce(p: Project, cwd = p.cwd) {
  return [['spawn', '/virtual/node', [stubPath(p.root)], { cwd, detached: true, stdio: 'ignore', windowsHide: true }],
    ['once', 'error'], ['unref']]
}
  it('bounded actionability producer: writes a snapshot from a ten MiB spilled board payload', () => {
    const p = project()
    const path = join(p.root, 'board-spill.json')
    writeFileSync(path, JSON.stringify({ lists: [{ name: 'Next', cards: [{ id: '100020', name: 'Ready',
      description: 'Depends-on: none' }] }], padding: 'x'.repeat(10 * 1024 * 1024) }))
    const result = produce(p, { tool_name: 'mcp__planka__get_board', tool_response: { content: [{ type: 'text',
      text: `Error: result exceeds maximum allowed tokens. Output has been saved to ${path}.\nFormat: Plain text` }] } })
    expect(result.status).toBe(0)
    expect(existsSync(`${p.prefix}.json`)).toBe(true)
    expect(json(`${p.prefix}.json`).actionable).toBe(1)
  })

  it('bounded actionability producer: publishes snapshot and state through temporary files and cleans them', () => {
    const p = project()
    const result = produce(p, {}, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const writes = []; const original = fs.writeFileSync; fs.writeFileSync = (path, ...args) => {
        writes.push(String(path)); return original(path, ...args) }; syncBuiltinESMExports();`,
    'process.stdout.write(JSON.stringify(writes))')
    expect(result.status).toBe(0)
    const writes: string[] = JSON.parse(result.stdout)
    expect(writes).not.toContain(`${p.prefix}.json`)
    expect(writes).not.toContain(`${p.prefix}.project-state.json`)
    expect(writes.filter((path) => path.startsWith(`${p.prefix}.json.`) && path.endsWith('.tmp'))).toHaveLength(1)
    expect(json(`${p.prefix}.json`).actionable).toBe(1)
    expect(json(`${p.prefix}.project-state.json`).lastOutcome).toBe('snapshot-written')
    expect(readdirSync(p.state).filter((name: string) => name.endsWith('.tmp'))).toEqual([])
  })

  it('bounded actionability producer: ordinary hook readings declare their ninety second deadline', () => {
    const p = project()
    const result = produce(p, {}, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const write = fs.writeFileSync; let reading;
      fs.writeFileSync = (path, data, ...args) => { if (String(path).includes('.project-state.json')) {
        const state = JSON.parse(String(data)); if (state.lastOutcome === 'reading') reading = state }
        return write(path, data, ...args) }; syncBuiltinESMExports();`,
    'process.stdout.write(JSON.stringify(reading))')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).deadlineAt - json(`${p.prefix}.json`).at).toBe(90_000)
  })

  it('the hook host allows the producer budget and cleanup time for every producer registration', () => {
    const manifest = JSON.parse(readRepositoryFile(MANIFEST, 'utf8'))
    const hooks = manifest.hooks.PostToolUse.flatMap((group: { hooks?: Array<{ command: string; timeout: number }> }) => group.hooks ?? [])
      .filter((hook: { command: string }) => hook.command.includes('wt-actionable-snapshot-producer-hook.mjs'))
    expect(hooks.length).toBeGreaterThan(0)
    for (const hook of hooks) expect(hook.timeout * 1000).toBeGreaterThanOrEqual(90_000 + 2000)
  })

  it('bounded actionability producer: a failing rename preserves the previous snapshot and removes its temporary file', () => {
    const p = project()
    const at = snapshot(p)
    const result = produce(p, {}, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const original = fs.renameSync; fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(`${p.prefix}.json`)}) throw new Error('rename refused');
        return original(from, to) }; syncBuiltinESMExports()`)
    expect(result.status).toBe(0)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('snapshot-write-failed')
    expect(readdirSync(p.state).filter((name: string) => name.endsWith('.tmp'))).toEqual([])
  })

  it('bounded actionability producer: keeps a newer acquisition when an older producer completes afterwards', () => {
    const p = project()
    const at = snapshot(p, Date.now() - 1000)
    expect(produce(p, { acquisitionStartedAt: at - 1000 }).status).toBe(0)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`)).toMatchObject({ lastOutcome: 'superseded', snapshotAt: at })
  })

  it('bounded actionability producer: records acquisition start and the generation described by producer state', () => {
    const p = project()
    const at = Date.now() - 1000
    expect(produce(p, { acquisitionStartedAt: at }).status).toBe(0)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).snapshotAt).toBe(at)
  })

  it('bounded actionability producer: without an acquisition start the snapshot carries the producer clock', () => {
    const p = project()
    expect(produce(p).status).toBe(0)
    expect(json(`${p.prefix}.json`).at).toBe(Date.UTC(2026, 11, 1, 12))
  })

  it('bounded actionability producer: does not spawn a parser or publish after the deadline', () => {
    const p = project()
    const at = snapshot(p)
    const dir = join(p.cwd, '.claude/scripts/lib')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'depends-on-parser.mjs'), `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(join(p.root, 'parser-ran'))}, 'yes'); process.stdout.write('{"ids":[],"unparseable":[]}')`)
    expect(produce(p, { deadlineAt: Date.now() - 1 }).status).toBe(0)
    expect(existsSync(join(p.root, 'parser-ran'))).toBe(false)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('refresh-timeout')
  })

  it('bounded actionability producer: a deadline one millisecond ahead still runs the parser and publishes', () => {
    const p = project()
    snapshot(p)
    const dir = join(p.cwd, '.claude/scripts/lib')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'depends-on-parser.mjs'), `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(join(p.root, 'parser-ran'))}, 'yes'); process.stdout.write('{"ids":[],"unparseable":[]}')`)
    expect(produce(p, { acquisitionStartedAt: Date.now(), deadlineAt: Date.now() + 1 }).status).toBe(0)
    expect(existsSync(join(p.root, 'parser-ran'))).toBe(true)
    expect(json(`${p.prefix}.json`).at).toBe(Date.now())
    expect(json(`${p.prefix}.project-state.json`).lastOutcome).toBe('snapshot-written')
  })

  it('bounded actionability producer: kills a parser ignoring SIGTERM within the remaining deadline and never publishes', () => {
    const p = project()
    const at = snapshot(p, 99000)
    const dir = join(p.cwd, '.claude/scripts/lib')
    mkdirSync(dir, { recursive: true })
    const parser = join(dir, 'depends-on-parser.mjs')
    writeFileSync(parser, 'process.on("SIGTERM", () => {})')
    const before = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
      Date.now = () => 100000; const calls = [];
      cp.execFileSync = (command, args, options) => {
        calls.push({ command, args, timeout: options.timeout, killSignal: options.killSignal, input: options.input });
        if (options.killSignal === 'SIGKILL') throw Object.assign(new Error('parser killed'), { code: 'ETIMEDOUT', signal: 'SIGKILL' });
        return '{"ids":[],"unparseable":[]}' };
      syncBuiltinESMExports();`
    const result = produce(p, { acquisitionStartedAt: 100000, deadlineAt: 100200 }, before, 'process.stdout.write(JSON.stringify(calls))')
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([{ command: process.execPath, args: [parser],
      timeout: 200, killSignal: 'SIGKILL', input: 'Depends-on: none' }])
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('refresh-timeout')
  })

  it.each(['valid', 'invalid'])('bounded actionability producer: refuses publication when the deadline expires during synchronous computation (%s parser reply)', (reply) => {
    const p = project()
    const at = snapshot(p)
    const marker = join(p.root, 'computation-finished')
    const dir = join(p.cwd, '.claude/scripts/lib')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'depends-on-parser.mjs'), `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'yes'); process.stdout.write(${JSON.stringify(reply === 'valid' ? '{"ids":[],"unparseable":[]}' : 'not json')})`)
    const now = Date.now()
    expect(produce(p, { deadlineAt: now + 1000 }, `import { existsSync } from 'node:fs';
      Date.now = () => ${now} + (existsSync(${JSON.stringify(marker)}) ? 2000 : 0)`).status).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('refresh-timeout')
  })
  it('bounded actionability producer: a deadline expiring in the generation read prevents publication', () => {
    const p = project()
    const at = snapshot(p)
    const before = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFileSync, write = fs.writeFileSync, now = Date.now; let armed = false, expired = false;
      fs.writeFileSync = (path, ...args) => { if (String(path).startsWith(${JSON.stringify(`${p.prefix}.json.`)})) armed = true; return write(path, ...args) };
      fs.readFileSync = (path, ...args) => { if (path === ${JSON.stringify(`${p.prefix}.json`)} && armed) expired = true; return read(path, ...args) };
      Date.now = () => now() + (expired ? 10000 : 0); syncBuiltinESMExports();`
    expect(produce(p, { deadlineAt: Date.now() + 2000 }, before).status).toBe(0)
    expect(json(`${p.prefix}.json`).at).toBe(at)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('refresh-timeout')
  })

// Stable board acquisition.
  for (const shape of ['empty', 'duplicate', 'missing', 'over-count']) {
    it(`retries an unstable ${shape} scan from offset zero`, async () => {
      let scans = 0
      const result = await collectCompleteCards(async (offset: number, limit: number) => {
          expect([offset, limit]).toEqual([0, 5000]); scans++
          if (scans === 1) { const cards = shape === 'empty' ? [] : shape === 'missing' ? [{}] : [{ id: '1' }, { id: '1' }];
            return { offset, total: shape === 'over-count' || shape === 'missing' ? 1 : 2, cards } }
          return { offset, total: 1, cards: [{ id: '1' }] }
      })
      expect({ count: result.length, scans }).toEqual({ count: 1, scans: 2 })
    })
  }
  it('reads a board of this size in one 5000-card page', async () => {
    const calls: number[][] = [], cards = Array.from({ length: 2481 }, (_, i) => ({ id: String(i) }))
    const result = await collectCompleteCards(async (offset: number, limit: number) => {
      calls.push([offset, limit])
      return { offset, total: cards.length, cards: cards.slice(offset, offset + limit) }
    })
    expect({ count: result.length, calls }).toEqual({ count: 2481, calls: [[0, 5000]] })
  })

  it('restarts a moving total and accepts two agreeing complete scans', async () => {
    let scans = 0
    const cards = Array.from({ length: 5001 }, (_, i) => ({ id: String(i) })), calls: number[][] = []
    const result = await collectCompleteCards(async (offset: number, limit: number) => {
      calls.push([offset, limit]); if (offset === 0) scans++
      return { offset, total: scans === 1 && offset > 0 ? 5002 : 5001, cards: cards.slice(offset, offset + limit) }
    })
    expect({ count: result.length, scans }).toEqual({ count: 5001, scans: 3 })
    expect(calls).toEqual([[0, 5000], [5000, 5000], [0, 5000], [5000, 5000], [0, 5000], [5000, 5000]])
  })

  it('a same-total list move requires a third agreeing scan', async () => {
    let scans = 0
    const cards = Array.from({ length: 5001 }, (_, i) => ({ id: String(i), listId: 'next' }))
    const result = await collectCompleteCards(async (offset: number, limit: number) => {
      expect(limit).toBe(5000); if (offset === 0) scans++
      if (scans === 1 && offset > 0) cards[0]!.listId = 'done'
      return { offset, total: cards.length, cards: cards.slice(offset, offset + limit).map(card => ({ ...card })) }
    })
    expect({ listId: result[0].listId, scans }).toEqual({ listId: 'done', scans: 3 })
  })

  it('a board that keeps changing fails plainly after three scans', async () => {
    let scans = 0
    const cards = Array.from({ length: 5001 }, (_, i) => ({ id: String(i) }))
    const result = collectCompleteCards(async (offset: number, limit: number) => {
      expect(limit).toBe(5000); if (offset === 0) scans++
      return { offset, total: cards.length, cards: cards.slice(offset, offset + limit).map(card => ({ ...card, updatedAt: scans })) }
    })
    await expect(result).rejects.toThrow('board kept changing over 3 scans')
    expect(scans).toBe(3)
  })

  for (const field of ['updatedAt', 'description']) {
    it(`detects a changed ${field} across complete scans`, async () => {
      let scans = 0
      const source = Array.from({ length: 5001 }, (_, i) => ({ id: String(i), listId: 'next', updatedAt: 'old', description: 'old' }))
      const result = await collectCompleteCards(async (offset: number, limit: number) => {
          expect(limit).toBe(5000); if (!offset) scans++
          const cards = source.slice(offset, offset + limit).map(card => ({ ...card }));
          if (scans > 1 && !offset) cards[0]![field as 'updatedAt' | 'description'] = 'new-value'
          return { offset, total: source.length, cards }
      })
      expect({ value: result[0][field], scans }).toEqual({ value: 'new-value', scans: 3 })
    })
  }
// Unrefreshable readings and detached refresh.
  it('the pure decision passes an explicitly unrefreshable reading', () => {
    const p = project()
    const result = run(`import { decide } from ${JSON.stringify(pathToFileURL(nativeJoin(BIN, 'lib/actionability-core.mjs')).href)};
      process.stdout.write(JSON.stringify(decide({ snapshot: { status: 'missing' }, now: 1000,
        staleAfterMs: 1000, mandateKind: 'live', unrefreshable: true })))`, p)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ block: false, reason: 'snapshot-unrefreshable', nextConsecutiveBlocks: 0 })
  })
  it('an old failed reading passes three Stops with one diagnostic and remedy', () => {
    const p = project(); live(p); snapshot(p); failure(p)
    const messages: string[] = []
    for (let i = 0; i < 3; i++) {
      const result = stop(p)
      expect(result.hookSpecificOutput).toBeUndefined()
      if (result.systemMessage) messages.push(result.systemMessage)
    }
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('refresh-timeout')
    expect(messages[0]).toContain('wt-actionable-snapshot-refresh.mjs')
    const heartbeatAt = json(`${p.prefix}.project-state.json`).heartbeatAt
    expect(json(`${p.prefix}--test.session-state.json`).reportedFailureHeartbeatAt).toBe(heartbeatAt)
    failure(p, { heartbeatAt: heartbeatAt + 1 })
    expect(stop(p).systemMessage).toContain('refresh-timeout')
    expect(stop(p).systemMessage).toBeUndefined()
  })

  it.each(['absent', 'expired'])('an unrefreshable reading stays silent with an %s mandate', (kind) => {
    const p = project(); snapshot(p); failure(p)
    if (kind === 'expired') {
      live(p)
      const path = join(p.root, 'mandate', `engine-${p.cwd.replace(/[^A-Za-z0-9-]/g, '-')}.json`)
      writeFileSync(path, JSON.stringify({ declaredAtMs: Date.now() - 24 * 60 * 60_000, sessionId: 'test' }))
    }
    expect(stop(p)).toEqual({})
    expect(existsSync(join(p.root, 'journal'))).toBe(false)
    live(p)
    expect(stop(p).systemMessage).toContain('refresh-timeout')
  })

  it('an unknown mandate reports a producer failure only once', () => {
    const p = project(); snapshot(p); failure(p); live(p)
    writeFileSync(join(p.root, 'mandate', `engine-${p.cwd.replace(/[^A-Za-z0-9-]/g, '-')}.json`), 'not json')
    expect(stop(p).systemMessage).toContain('refresh-timeout')
    expect(stop(p)).toEqual({})
  })

  it('diagnostic memory survives intervening actionable-work holds', () => {
    const p = project(); live(p); const oldAt = snapshot(p); failure(p)
    expect(stop(p).systemMessage).toContain('refresh-timeout')
    snapshot(p, Date.now() - 1000)
    expect(stop(p).hookSpecificOutput).toBeDefined()
    snapshot(p, oldAt)
    expect(stop(p)).toEqual({})
  })

  it('an unwritable diagnostic memory passes silently rather than repeating an unremembered failure', () => {
    const p = project(); live(p); snapshot(p); failure(p)
    mkdirSync(`${p.prefix}--test.session-state.json`)
    for (let i = 0; i < 3; i++) expect(stop(p)).toEqual({})
  })

  it('a missing snapshot with a recorded failure passes with a remedy', () => {
    const p = project(); live(p); failure(p)
    expect(stop(p)).toMatchObject({ systemMessage: expect.stringContaining('refresh-timeout') })
    expect(stop(p).hookSpecificOutput).toBeUndefined()
  })

  it('an abandoned reading past deadline passes with a diagnostic', () => {
    const p = project(); live(p); snapshot(p)
    failure(p, { lastOutcome: 'reading', lastReason: '', deadlineAt: Date.now() - 1 })
    expect(stop(p)).toMatchObject({ systemMessage: expect.stringContaining('read started and did not finish') })
  })

  it('a reading whose deadline is still ahead is not reported as abandoned', () => {
    const p = project(); live(p); snapshot(p, Date.now() - 1000)
    failure(p, { lastOutcome: 'reading', lastReason: '', deadlineAt: Date.now() + 1 })
    const result = stop(p)
    expect(result.systemMessage).toBeUndefined()
    expect(result.hookSpecificOutput?.additionalContext).toContain('2 actionable item(s) remain')
  })

  it('a fresh snapshot still holds after a newer failed refresh', () => {
    const p = project(); live(p); snapshot(p, Date.now() - 1000); failure(p)
    expect(stop(p).hookSpecificOutput?.additionalContext).toContain('2 actionable item(s) remain')
  })

  it('superseded producer state is not reported as a failure', () => {
    const p = project(); live(p); snapshot(p); failure(p, { lastOutcome: 'superseded', lastReason: '' })
    const result = stop(p)
    expect(result.systemMessage).toBeUndefined()
    expect(result.hookSpecificOutput?.additionalContext).not.toContain('superseded')
  })

  it('launches once without a mandate and throttles the next Stop', () => {
    const p = project(); snapshot(p); optIn(p); stub(p)
    stop(p)
    expect(existsSync(`${p.prefix}.auto-refresh.json`)).toBe(true)
    expect(json(`${p.prefix}.auto-refresh.json`)).toEqual({ launchedAt: Date.now(), deadlineAt: Date.now() + 90_000 })
    expect(p.launches).toEqual(launchedOnce(p))
    stop(p)
    expect(p.launches).toEqual(launchedOnce(p))
  })

  it('without the opt-in field never launches', () => {
    const p = project(); snapshot(p); stub(p)
    stop(p)
    expect(existsSync(`${p.prefix}.auto-refresh.json`)).toBe(false)
    expect(p.launches).toEqual([])
  })

  it('a fresh opted-in snapshot never launches', () => {
    const p = project(); snapshot(p, Date.now()); optIn(p); stub(p)
    stop(p)
    expect(existsSync(`${p.prefix}.auto-refresh.json`)).toBe(false)
    expect(p.launches).toEqual([])
  })

  it('throttles through the recorded deadline even after the age window elapsed', () => {
    const p = project(); optIn(p); stub(p)
    writeFileSync(`${p.prefix}.auto-refresh.json`, JSON.stringify({ launchedAt: Date.now() - 20 * 60_000,
      deadlineAt: Date.now() + 60_000 }))
    stop(p)
    expect(p.launches).toEqual([])
    expect(json(`${p.prefix}.auto-refresh.json`).launchedAt).toBeLessThan(Date.now() - 10 * 60_000)
  })

  it('a recorded deadline reached exactly is no longer a throttle', () => {
    const p = project(); optIn(p); stub(p)
    writeFileSync(`${p.prefix}.auto-refresh.json`, JSON.stringify({ launchedAt: Date.now() - 20 * 60_000,
      deadlineAt: Date.now() }))
    stop(p)
    expect(p.launches).toEqual(launchedOnce(p))
    expect(json(`${p.prefix}.auto-refresh.json`).launchedAt).toBe(Date.now())
  })

  it('a nested Stop reads and refreshes the pointer-bearing ancestor', () => {
    const p = project(); snapshot(p); optIn(p); stub(p)
    const nested = join(p.cwd, 'packages/app'); mkdirSync(nested, { recursive: true }); live(p, nested)
    expect(stop(p, nested).hookSpecificOutput?.additionalContext).toContain('2 actionable item(s) remain')
    expect(existsSync(`${p.prefix}.auto-refresh.json`)).toBe(true)
    expect(p.launches).toEqual(launchedOnce(p, p.cwd))
  })

  it('missing refresh script records a launch failure and remains fail-open', () => {
    const p = project(); optIn(p)
    stub(p); rmSync(join(p.root, 'refresh-stub.mjs'))
    expect(stop(p).hookSpecificOutput).toBeUndefined()
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('auto-refresh-launch-failed')
    expect(p.launches).toEqual([])
  })

  it('a launch error reported by the child records a launch failure', () => {
    const p = project(); optIn(p); stub(p)
    p.launchError = new Error('spawn EACCES')
    stop(p)
    expect(p.launches).toEqual(launchedOnce(p))
    expect(json(`${p.prefix}.project-state.json`)).toMatchObject({ lastOutcome: 'unavailable', lastReason: 'auto-refresh-launch-failed' })
  })

  it('a failed launch-record write launches nothing and an old reading passes immediately', () => {
    const p = project(); optIn(p); live(p); snapshot(p); stub(p)
    mkdirSync(`${p.prefix}.auto-refresh.json`)
    const result = stop(p)
    expect(result.hookSpecificOutput).toBeUndefined()
    expect(result.systemMessage).toContain('auto-refresh-launch-failed')
    expect(p.launches).toEqual([])
  })

  it('without a refresh override the launch targets the shipped refresh script', () => {
    const p = project(); snapshot(p); optIn(p)
    stop(p)
    expect(p.launches).toEqual([['spawn', '/virtual/node', [REFRESH], { cwd: p.cwd, detached: true, stdio: 'ignore', windowsHide: true }],
      ['once', 'error'], ['unref']])
  })

  it('a child dying after reading is detected on its next Stop', () => {
    const p = project(); optIn(p); live(p)
    stub(p)
    p.child = () => writeFileSync(`${p.prefix}.project-state.json`,
      JSON.stringify({ optedIn: true, heartbeatAt: Date.now(), lastOutcome: 'reading', deadlineAt: Date.now() - 1 }))
    stop(p)
    expect(existsSync(`${p.prefix}.project-state.json`)).toBe(true)
    const result = stop(p)
    expect(result.hookSpecificOutput).toBeUndefined()
    expect(result.systemMessage).toContain('read started and did not finish')
  })

  it('a detached child exiting before its heartbeat passes Stop after the launch deadline', () => {
    const p = project(); optIn(p); live(p); snapshot(p)
    const at = Date.now() - 1000
    failure(p, { heartbeatAt: at, lastOutcome: 'snapshot-written', lastReason: '' })
    stub(p)
    expect(stop(p).hookSpecificOutput).toBeDefined()
    const launch = json(`${p.prefix}.auto-refresh.json`)
    const result = stop(p, p.cwd, launch.deadlineAt + 1)
    expect(result.hookSpecificOutput).toBeUndefined()
    expect(result.systemMessage).toContain('read started and did not finish')
    expect(stop(p, p.cwd, launch.deadlineAt + 1)).toEqual({})
    expect(json(`${p.prefix}.project-state.json`).heartbeatAt).toBe(at)
  })

  it.each(['absent', 'older', 'equal', 'newer'])('expired launch checks the %s producer heartbeat', (kind) => {
    const p = project(); live(p); snapshot(p)
    const launchedAt = Date.now() - 1000
    if (kind !== 'absent') failure(p, { heartbeatAt: launchedAt + (kind === 'older' ? -1 : kind === 'newer' ? 1 : 0),
      lastOutcome: 'snapshot-written', lastReason: '' })
    writeFileSync(`${p.prefix}.auto-refresh.json`, JSON.stringify({ launchedAt, deadlineAt: launchedAt + 1 }))
    const result = stop(p)
    if (kind === 'absent' || kind === 'older') {
      expect(result.hookSpecificOutput).toBeUndefined()
      expect(result.systemMessage).toContain('read started and did not finish')
    } else expect(result.hookSpecificOutput).toBeDefined()
  })

  it('a block journals producer reason, age, and auto-refresh status', () => {
    const p = project(); live(p); snapshot(p, Date.now() - 1000); failure(p)
    Object.assign(p.env, { WT_GUARD_JOURNAL_DIR: join(p.root, 'journal') })
    stop(p)
    const path = join(p.root, 'journal', readdirSync(join(p.root, 'journal'))[0]!)
    const entry = JSON.parse(readFileSync(path, 'utf8').trim())
    expect(entry.evidence).toMatchObject({ producerReason: 'refresh-timeout', autoRefresh: 'off' })
    expect(Number(entry.evidence.snapshotAgeMs)).toBe(1000)
  })

  for (const mode of ['fresh', 'launched', 'throttled', 'failed']) {
    it(`journals auto-refresh status ${mode}`, () => {
      const p = project(); live(p); optIn(p); stub(p)
      snapshot(p, Date.now() - (mode === 'fresh' ? 1000 : 20 * 60_000))
      if (mode === 'failed') rmSync(join(p.root, 'refresh-stub.mjs'))
      if (mode === 'throttled') writeFileSync(`${p.prefix}.auto-refresh.json`, JSON.stringify({ launchedAt: Date.now(), deadlineAt: Date.now() + 90_000 }))
      Object.assign(p.env, { WT_GUARD_JOURNAL_DIR: join(p.root, 'journal') })
      stop(p)
      const path = join(p.root, 'journal', readdirSync(join(p.root, 'journal'))[0]!)
      const entry = JSON.parse(readFileSync(path, 'utf8').trim())
      expect(entry.evidence.autoRefresh).toBe(mode)
      expect(p.launches).toEqual(mode === 'launched' ? launchedOnce(p) : [])
    })
  }

// Refresh deadline CLI. The board endpoint is a fake fetch and the deadline signal a fake AbortSignal whose
// timer is the loader's own queue: firing it advances the clock by the requested interval, then aborts.
const FAKE_SIGNAL = `let now = Date.now(); Date.now = () => now; const signals = [];
  globalThis.AbortSignal = { timeout: (ms) => { const listeners = [];
    const signal = { aborted: false, reason: undefined, addEventListener: (_type, listener) => listeners.push(listener), removeEventListener: () => {} };
    signals.push(ms);
    setTimeout(() => { now += ms; signal.aborted = true; signal.reason = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      for (const listener of listeners) listener() }, ms);
    return signal } };`
const EMPTY_BOARD = `const body = JSON.parse(options.body); const result = body.method === 'tools/call'
  ? { content: [{ type: 'text', text: JSON.stringify({ offset: 0, total: 0, cards: [] }) }] } : {};
  return { ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) }`
function refresh(p: Project, preloadSource: string, args: string[] = [], env: Record<string, string | undefined> = {}) {
  const preload = join(p.root, 'refresh-preload.cjs')
  writeFileSync(preload, preloadSource)
  return runPlugin(REFRESH, { preload, args, cwd: p.cwd, env: { ...p.env, ...env } })
}
describe('refresh deadline CLI', () => {
  it('a deadline crossed after publication exits one with a published-snapshot diagnostic', () => {
    const p = project()
    const result = refresh(p, `${FAKE_SIGNAL} const fs = require('node:fs'); const rename = fs.renameSync;
      fs.renameSync = (from, to) => { const result = rename(from, to);
        if (to === ${JSON.stringify(`${p.prefix}.project-state.json`)} &&
          JSON.parse(fs.readFileSync(to, 'utf8')).lastOutcome === 'snapshot-written') now += 2000;
        return result };
      globalThis.fetch = async (_url, options) => { ${EMPTY_BOARD} }`, ['--timeout-s', '1'])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr.trim()).toBe('Actionability snapshot refresh finished in 2.00 s, past its 1 s bound (snapshot was published)')
    expect(json(`${p.prefix}.json`)).toMatchObject({ at: Date.now(), actionable: 0 })
    expect(json(`${p.prefix}.project-state.json`).lastOutcome).toBe('snapshot-written')
  })

  it('uses the default 90 second bound, records reading before requests, and prints elapsed time', () => {
    const p = project()
    const result = refresh(p, `${FAKE_SIGNAL} const { readFileSync } = require('node:fs'); globalThis.fetch = async (_url, options) => {
      const state = JSON.parse(readFileSync(${JSON.stringify(`${p.prefix}.project-state.json`)}, 'utf8'));
      if (state.lastOutcome !== 'reading' || state.deadlineAt - state.heartbeatAt !== 90000) throw new Error('reading deadline missing');
      if (signals.at(-1) !== 90000 - (now - state.heartbeatAt)) throw new Error('request signal is not the remaining deadline');
      now += 125; ${EMPTY_BOARD} }`, [], { WT_ACTIONABLE_REFRESH_TIMEOUT_MS: undefined })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/from 0 cards in \d+\.\d{2} s\./)
    // Captured once: three endpoint requests at 125 ms each on the advancing clock.
    expect(result.stdout).toBe('Actionability snapshot refreshed: 0 actionable from 0 cards in 0.38 s.\n')
  })
})

describe('refresh deadline CLI', () => {
  it('an environment deadline aborts a body that never completes', () => {
    const p = project()
    const intervals = join(p.root, 'signal-intervals.json')
    const result = refresh(p, `${FAKE_SIGNAL} const { writeFileSync } = require('node:fs');
      globalThis.fetch = async (_url, options) => ({ ok: true, headers: { get: () => null },
      text: () => new Promise((_resolve, reject) => { writeFileSync(${JSON.stringify(intervals)}, JSON.stringify(signals));
        options.signal.addEventListener('abort', () => { reject(options.signal.reason) }, { once: true }) }) })`,
    [], { WT_ACTIONABLE_REFRESH_TIMEOUT_MS: '100' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('did not finish within 0.1 s (board acquisition)')
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('refresh-timeout')
    // The request's abort signal carries the remaining environment deadline, not the 90 s default.
    expect(json(intervals)).toEqual([100])
  })

  it('pointer failures are recorded even before acquisition begins', () => {
    const p = project()
    writeFileSync(join(p.cwd, '.claude/planka.json'), '{}')
    const result = runPlugin(REFRESH, { cwd: p.cwd, env: p.env })
    expect(result.status).toBe(1)
    expect(existsSync(`${p.prefix}.project-state.json`)).toBe(true)
    expect(json(`${p.prefix}.project-state.json`).lastReason).toBe('board-pointer-unreadable')
    live(p)
    const message = stop(p).systemMessage
    expect(message).toContain('Fix .claude/planka.json')
    expect(message).not.toContain('endpoint answered')
  })
})
// Documentation contract.
  it('documents the bound, opt-in, and non-blocking failure policy', () => {
    const issues = readRepositoryFile(KNOWN_ISSUES, 'utf8')
    expect(issues).toContain('actionableAutoRefresh')
    expect(issues).toContain('WT_ACTIONABLE_REFRESH_TIMEOUT_MS')
    expect(issues).toContain('unrefreshable reading passes')
    expect(readRepositoryFile(CHANGELOG, 'utf8')).toContain('5000-card')
  })

// `||` fallbacks: an unset and an empty value both take the default; a set value is used as given.
describe('refresh environment fallbacks', () => {
  const firstRequest = (p: Project, env: Record<string, string | undefined>) => {
    const seen = join(p.root, 'first-request.json')
    const result = refresh(p, `${FAKE_SIGNAL} const { existsSync, writeFileSync } = require('node:fs');
      globalThis.fetch = async (url, options) => { if (!existsSync(${JSON.stringify(seen)}))
        writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ url, interval: signals.at(-1) })); ${EMPTY_BOARD} }`, [], env)
    expect(result.status, result.stderr).toBe(0)
    return json(seen)
  }
  it.each([['unset', undefined, 'http://localhost:25478/mcp'], ['empty', '', 'http://localhost:25478/mcp'],
    ['set', 'http://127.0.0.1:9/board', 'http://127.0.0.1:9/board']])('BOARD_LIST_MCP_URL %s', (_label, value, url) => {
    expect(firstRequest(project(), { BOARD_LIST_MCP_URL: value }).url).toBe(url)
  })
  it.each([['unset', undefined, 90_000], ['empty', '', 90_000], ['set', '2500', 2500]])('WT_ACTIONABLE_REFRESH_TIMEOUT_MS %s', (_label, value, interval) => {
    expect(firstRequest(project(), { WT_ACTIONABLE_REFRESH_TIMEOUT_MS: value }).interval).toBe(interval)
  })
  it('an empty refresh override falls back to the shipped refresh script', () => {
    const p = project(); snapshot(p); optIn(p)
    p.env = { ...p.env, WT_ACTIONABLE_REFRESH_BIN: '' }
    stop(p)
    expect(p.launches[0]).toEqual(['spawn', '/virtual/node', [REFRESH], { cwd: p.cwd, detached: true, stdio: 'ignore', windowsHide: true }])
  })
  // The auto-refresh window is inclusive: a snapshot exactly ten minutes old is still fresh.
  it.each([[10 * 60_000, 0], [10 * 60_000 + 1, 1]])('a snapshot %i ms old launches %i refresh(es)', (age, count) => {
    const p = project(); snapshot(p, Date.now() - age); optIn(p); stub(p)
    stop(p)
    expect(p.launches.filter((call) => call[0] === 'spawn')).toHaveLength(count)
  })
})
