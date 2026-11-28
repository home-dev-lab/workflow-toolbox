import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HOOK_SPAWN_TIMEOUT_MS } from '../../test-support/bounded-hook-spawn.mjs'

import { buildObserverPrompt, observerLaneInputBytes, parseObserverLaneOutput, parseObserverLaneUsage } from '../../../plugin/bin/lib/observer-lane.mjs'
import { queueSnapshotFileName, resolveQueueSnapshotPath } from '../../../plugin/bin/lib/queue-snapshot-path.mjs'
import { boundDeltaLines, readTranscriptDelta, summarizeTranscriptRecords } from '../../../plugin/bin/lib/transcript-delta.mjs'

const observerScript = fileURLToPath(new URL('../../../plugin/bin/wt-observer.mjs', import.meta.url))
const fakeOpencodeScript = fileURLToPath(new URL('../../packages/build/test/fixtures/fake-opencode.mjs', import.meta.url))
const children: ChildProcessWithoutNullStreams[] = []
const tempDirs: string[] = []
const CONTAINMENT_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
// Initial readiness and two poll witnesses for each of the four passes, plus teardown.
const OBSERVER_INTERVAL_TEST_BUDGET_MS = CONTAINMENT_CEILING_MS * 9 + 5000

function waitForExit(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>((resolve, reject) => {
    const signal = AbortSignal.timeout(CONTAINMENT_CEILING_MS)
    const onTimeout = () => reject(new Error(`waiting for observer fixture child ${child.pid} to exit`))
    signal.addEventListener('abort', onTimeout, { once: true })
    child.once('close', () => { signal.removeEventListener('abort', onTimeout); resolve(true) })
  })
}

afterEach(async () => {
  const spawned = children.splice(0)
  await Promise.all(spawned.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGKILL')
    await waitForExit(child)
  }))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}, CONTAINMENT_CEILING_MS + 5000)

function tempRoot(prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(root)
  return root
}

function writeFake(root: string, action: Record<string, unknown>) {
  const bin = path.join(root, 'fake-opencode')
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeOpencodeScript)} opencode "$@"\n`, 'utf8')
  writeFileSync(`${bin}.cmd`, `@echo off\r\n"${process.execPath}" "${fakeOpencodeScript}" opencode %*\r\n`, 'utf8')
  chmodSync(bin, 0o755)
  return { bin: process.platform === 'win32' ? `${bin}.cmd` : bin, action: `observer:${JSON.stringify(action)}` }
}

function waitFor(predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const watchers = tempDirs.map((dir) => watch(dir, { recursive: true }, check))
    const signal = AbortSignal.timeout(CONTAINMENT_CEILING_MS)
    const onTimeout = () => { cleanup(); reject(new Error(`waiting for observer file/output/exit witness: ${predicate.toString()}`)) }
    signal.addEventListener('abort', onTimeout, { once: true })
    function cleanup() {
      signal.removeEventListener('abort', onTimeout)
      for (const watcher of watchers) watcher.close()
      for (const child of children) {
        child.off('close', check)
        child.stdout.off('data', check)
        child.stderr.off('data', check)
      }
    }
    function check() {
      try { if (predicate()) { cleanup(); resolve() } }
      catch (error) { cleanup(); reject(error) }
    }
    for (const child of children) {
      child.on('close', check)
      child.stdout.on('data', check)
      child.stderr.on('data', check)
    }
    check()
  })
}

function writeTranscript(filePath: string, records: unknown[]) {
  writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8')
}

function setupSession(root: string, sessionId = 'sess-1') {
  const projectDir = path.join(root, 'project')
  const configDir = path.join(root, 'config')
  const spoolDir = path.join(root, 'spool')
  const stateDir = path.join(root, 'state')
  const sessionRoot = path.join(configDir, 'projects', projectDir.replace(/[^A-Za-z0-9-]/g, '-'))
  const transcriptPath = path.join(sessionRoot, `${sessionId}.jsonl`)
  const subagentsDir = path.join(sessionRoot, sessionId, 'subagents')
  const lessonIndexPath = path.join(sessionRoot, 'memory', 'MEMORY.md')
  mkdirSync(path.join(projectDir, 'plugin', 'rules'), { recursive: true })
  mkdirSync(path.dirname(transcriptPath), { recursive: true })
  mkdirSync(subagentsDir, { recursive: true })
  mkdirSync(path.dirname(lessonIndexPath), { recursive: true })
  mkdirSync(spoolDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(projectDir, 'plugin', 'rules', 'sample.md'), '# sample\nFollow the rule.', 'utf8')
  writeFileSync(lessonIndexPath, 'sample-lesson - Check repository inspection against the recorded lesson.\n', 'utf8')
  return { projectDir, configDir, spoolDir, stateDir, transcriptPath, subagentsDir, sessionRoot, sessionId, lessonIndexPath }
}

// The switched-off sandbox announces itself on stderr (never silent); these assertions are about everything else.
const SANDBOX_OFF_NOTICE = 'workflow-toolbox: lane sandbox: none (disabled by WT_LANE_SANDBOX=off); running with the environment allow-list only\n'
const withoutSandboxNotice = (stderr: string) => stderr.split(SANDBOX_OFF_NOTICE).join('')
// Launcher mechanics are exercised with a fake opencode the lane sandbox cannot see (by design);
// the sandbox itself is locked in lane-sandbox.test.ts.
function spawnObserver(env: Record<string, string>, args: string[] = ['--once']) {
  const child = spawn(process.execPath, [observerScript, ...args], {
    env: {
      ...process.env,
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_FAKE_OPENCODE_ACTION',
      WT_LANE_SANDBOX: 'off',
      WT_OBSERVER_COST_LOG: path.join(path.dirname(env.WT_WAKE_SPOOL), 'lane-cost.jsonl'),
      WT_OBSERVER_STATE_DIR: path.join(path.dirname(env.WT_WAKE_SPOOL), 'observer-state'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  return { child, stdout: () => stdout, stderr: () => stderr }
}

function observerClockPreload(clock: string, poll: string) {
  return `import fs from 'node:fs';
    Date.now = () => Number(fs.readFileSync(${JSON.stringify(clock)}, 'utf8'));
    if (process.argv[1] === ${JSON.stringify(observerScript)}) {
      const original = globalThis.setTimeout; let count = 0;
      globalThis.setTimeout = (callback, ms, ...args) => {
        if (ms !== 1000) return original(callback, ms, ...args);
        const previous = fs.readFileSync(${JSON.stringify(poll)}, 'utf8');
        const watcher = fs.watch(${JSON.stringify(poll)}, () => {
          if (fs.readFileSync(${JSON.stringify(poll)}, 'utf8') === previous) return;
          watcher.close(); callback(...args);
        });
        process.stdout.write('POLL_READY ' + (++count) + '\\n');
        return watcher;
      };
    }`
}

function virtualObserverPass(root: string, session: ReturnType<typeof setupSession>, fake: ReturnType<typeof writeFake>) {
  const clock = path.join(root, 'clock')
  const preload = path.join(root, 'clock.mjs')
  const poll = path.join(root, 'poll')
  const now = Date.now()
  const intervalMinutes = 0.01
  writeFileSync(clock, String(now))
  writeFileSync(poll, '0')
  writeFileSync(preload, observerClockPreload(clock, poll))
  const env = {
    CLAUDE_CODE_SESSION_ID: session.sessionId, CLAUDE_CONFIG_DIR: session.configDir,
    WT_QUEUE_GATE_DIR: session.stateDir, WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
    WT_WAKE_SPOOL: session.spoolDir, WT_OBSERVER_BIN: fake.bin,
    WT_FAKE_OPENCODE_ACTION: fake.action, WT_OBSERVER_LANE_INTERVAL_MINUTES: String(intervalMinutes),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  }
  const run = spawnObserver(env, ['--project', session.projectDir, '--poll', '1'])
  let passes = 0
  const pass = async () => {
    await waitFor(() => run.stdout().includes(`POLL_READY ${passes + 1}\n`))
    writeFileSync(poll, String(++passes))
    // Re-arming the poll happens only after triggerPass has finished.
    await waitFor(() => run.stdout().includes(`POLL_READY ${passes + 1}\n`))
    expect(run.child.exitCode, run.stderr()).toBeNull()
  }
  return { clock, now, pass, intervalMs: intervalMinutes * 60_000 }
}

describe('wt-observer helpers', () => {
  it('keeps only session text plus tool names and drops tool outputs', () => {
    const summary = summarizeTranscriptRecords([
      {
        type: 'user',
        message: { content: [{ type: 'text', text: 'check the queue' }] },
      },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'I will inspect it.' },
            { type: 'tool_use', name: 'Bash', input: { command: 'git status' } },
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'huge output' },
          ],
        },
      },
      { type: 'observer-ref', timestamp: '2026-08-10T12:00:00.000Z' },
    ])

    expect(summary.filteredLines).toEqual([
      'user: check the queue',
      'assistant: I will inspect it.',
      'assistant: [tool Bash]',
    ])
    expect(summary.lastRealRecordType).toBe('assistant')
  })

  it('bounds deltas to the most recent lines that fit and marks truncation', () => {
    const bounded = boundDeltaLines(['user: one', 'assistant: two', 'assistant: three'], 22)
    expect(bounded.truncated).toBe(true)
    expect(bounded.text).toBe('assistant: three')
    expect(Buffer.byteLength(boundDeltaLines([`user: ${'x'.repeat(100)}`], 20).text, 'utf8')).toBeLessThanOrEqual(20)
  })

  it('resolves the nearest ancestor queue snapshot path', () => {
    const root = tempRoot('wt-observer-queue-')
    const stateDir = path.join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const projectRoot = path.join(root, 'repo')
    const nested = path.join(projectRoot, 'toolkit', 'pkg')
    mkdirSync(nested, { recursive: true })
    const snapshot = path.join(stateDir, queueSnapshotFileName(projectRoot))
    writeFileSync(snapshot, '{}', 'utf8')

    expect(resolveQueueSnapshotPath(stateDir, nested)).toEqual({ path: snapshot, ancestor: projectRoot })
  })

  it('builds the lane prompt from the lesson index and not the rules corpus', () => {
    const prompt = buildObserverPrompt({
      indexText: 'sample-lesson - Existing lesson summary.',
      rulesText: 'RULE CORPUS SENTINEL',
      deltaText: 'assistant: inspected the repository',
    })

    expect(prompt).toContain('## Knowledge-base index\nsample-lesson - Existing lesson summary.')
    expect(prompt).toContain('## Transcript delta\nassistant: inspected the repository')
    expect(prompt).not.toContain('RULE CORPUS SENTINEL')
    expect(prompt).not.toContain('## Rules corpus')
  })

  it('rejects a model finding that names a fiche without evidence', () => {
    expect(parseObserverLaneOutput('{"status":"finding","observation":"match","fiche":"sample-lesson"}\n__WT_OBSERVER_EXIT__=0\n', '')).toEqual({
      kind: 'error',
      reason: 'observer lane named fiche sample-lesson without an evidence line',
    })
  })

  it('reads the last record type from a bounded transcript tail and reports an indeterminate tail', () => {
    const root = tempRoot('wt-observer-tail-')
    const transcript = path.join(root, 'transcript.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', padding: 'x'.repeat(70_000) })}\n${JSON.stringify({ type: 'user' })}\n`, 'utf8')
    expect(readTranscriptDelta(transcript, 0, 100).lastRealRecordType).toBe('user')

    writeFileSync(transcript, JSON.stringify({ type: 'assistant', padding: 'x'.repeat(70_000) }), 'utf8')
    expect(readTranscriptDelta(transcript, 0, 100).lastRecordDegradedReason).toBe('bounded transcript tail contains no complete record')
  })

  it('extracts token counts reported by JSON lane events', () => {
    const stdout = `${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 10, output: 4, reasoning: 2, total: 16, cache: { read: 20, write: 3 } } } })}\n`
    expect(parseObserverLaneUsage(stdout)).toEqual({ input: 10, output: 4, reasoning: 2, total: 16, cacheRead: 20, cacheWrite: 3 })
  })
})

function registerObserverActiveCase() {
  it('does not report a premature stop while the transcript is freshly written', async () => {
    const root = tempRoot('wt-observer-active-')
    const session = setupSession(root)
    const fake = writeFake(root, {})

    writeTranscript(session.transcriptPath, [
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } },
    ])
    writeFileSync(path.join(session.stateDir, `engine-${session.projectDir.replace(/[^A-Za-z0-9-]/g, '-')}.json`), JSON.stringify({ declaredAtMs: Date.now(), sessionId: session.sessionId }), 'utf8')
    writeFileSync(
      path.join(session.stateDir, queueSnapshotFileName(session.projectDir)),
      JSON.stringify({ open: 3, at: Date.now(), next: 'Card 42' }),
      'utf8',
    )

    const run = spawnObserver({
      CLAUDE_CODE_SESSION_ID: session.sessionId,
      CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir,
      WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir,
      WT_OBSERVER_BIN: fake.bin,
      WT_FAKE_OPENCODE_ACTION: fake.action,
      WT_OBSERVER_IDLE_MINUTES: '0',
    }, ['--project', session.projectDir, '--once'])

    await waitFor(() => run.child.exitCode !== null)
    expect(readdirSync(session.spoolDir).filter((name) => name.endsWith('.txt'))).toEqual([])
  })

}
function registerObserverIntervalCase() {
  it.skipIf(process.platform === 'win32')('does not call the model lane twice inside the configured interval [POSIX shell-backed timing fixture]', async () => {
    const root = tempRoot('wt-observer-rate-')
    const session = setupSession(root)
    const calls = path.join(root, 'lane-calls')
    const capture = path.join(root, 'last-task.md')
    const fake = writeFake(root, { calls, capture })
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'first change' }] } },
    ])

    const { clock, now, pass, intervalMs } = virtualObserverPass(root, session, fake)

    await pass()
    expect(existsSync(calls), 'a completed poll pass must invoke the model lane').toBe(true)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['call'])
    const secondRecord = `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'second change' }] } })}\n`
    const splitAt = Math.floor(secondRecord.length / 2)
    appendFileSync(session.transcriptPath, secondRecord.slice(0, splitAt))
    await pass()
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['call'])
    appendFileSync(session.transcriptPath, secondRecord.slice(splitAt))
    await pass()
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['call'])
    writeFileSync(clock, String(now + intervalMs + 1))
    await pass()
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['call', 'call'])
    expect(readFileSync(capture, 'utf8')).toContain('user: second change')
  }, OBSERVER_INTERVAL_TEST_BUDGET_MS)

}
function registerObserverSharedIntervalCase() {
  it('shares the lane interval across observer processes for the same session', async () => {
    const root = tempRoot('wt-observer-shared-rate-')
    const session = setupSession(root)
    const calls = path.join(root, 'lane-calls')
    const fake = writeFake(root, { calls })
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'shared interval' }] } },
    ])
    const env = {
      CLAUDE_CODE_SESSION_ID: session.sessionId,
      CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir,
      WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir,
      WT_OBSERVER_BIN: fake.bin,
      WT_FAKE_OPENCODE_ACTION: fake.action,
      WT_OBSERVER_LANE_INTERVAL_MINUTES: '30',
    }

    const first = spawnObserver({ ...env, WT_OBSERVER_COST_LOG: path.join(root, 'cost-a.jsonl') }, ['--project', session.projectDir, '--once'])
    const second = spawnObserver({ ...env, WT_OBSERVER_COST_LOG: path.join(root, 'cost-b.jsonl') }, ['--project', session.projectDir, '--once'])
    await waitFor(() => first.child.exitCode !== null && second.child.exitCode !== null)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['call'])
  })

}
function registerObserverPrematureStopCase() {
  it('emits a premature-stop spool message without consulting the model lane', async () => {
    const root = tempRoot('wt-observer-stop-')
    const session = setupSession(root)
    const touched = path.join(root, 'lane-touched')
    const fake = writeFake(root, { touch: touched })

    writeTranscript(session.transcriptPath, [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'done with this batch' }] } },
    ])
    const quietAt = new Date(Date.now() - 6 * 60_000)
    utimesSync(session.transcriptPath, quietAt, quietAt)
    writeFileSync(path.join(session.stateDir, `engine-${session.projectDir.replace(/[^A-Za-z0-9-]/g, '-')}.json`), JSON.stringify({ declaredAtMs: Date.now(), sessionId: session.sessionId }), 'utf8')
    writeFileSync(
      path.join(session.stateDir, queueSnapshotFileName(session.projectDir)),
      JSON.stringify({ open: 3, at: Date.now(), next: 'Card 42' }),
      'utf8',
    )

    const run = spawnObserver({
      CLAUDE_CODE_SESSION_ID: session.sessionId,
      CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir,
      WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir,
      WT_OBSERVER_BIN: fake.bin,
      WT_FAKE_OPENCODE_ACTION: fake.action,
    }, ['--project', session.projectDir, '--once'])

    await waitFor(() => run.child.exitCode !== null)
    const names = readFileSync(path.join(session.spoolDir, readdirSync(session.spoolDir).find((name) => name.endsWith('.txt')) || ''), 'utf8')
    expect(names.trim()).toBe('Observer: possible premature stop while open work remains.\nCard: Card 42')
    expect(existsSync(touched)).toBe(false)
    expect(withoutSandboxNotice(run.stderr())).toBe('')
  })

}
function registerObserverDegradedCase() {
  it('writes stderr when the external lane cannot be measured cleanly', async () => {
    const root = tempRoot('wt-observer-degraded-')
    const session = setupSession(root)
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'please review this' }] } },
    ])

    const run = spawnObserver({
      CLAUDE_CODE_SESSION_ID: session.sessionId,
      CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir,
      WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir,
      WT_OBSERVER_BIN: path.join(root, 'missing-opencode'),
    }, ['--project', session.projectDir, '--once'])

    await waitFor(() => run.child.exitCode !== null)
    expect(run.stderr()).toContain('WT_OBSERVER DEGRADED: wt-observer: Refused: effective OpenCode skill discovery failed')
  })

}
function registerObserverMissingIndexCase() {
  it('reports a degraded pass and emits no spool message when the lesson index is absent', async () => {
    const root = tempRoot('wt-observer-no-index-')
    const session = setupSession(root)
    const touched = path.join(root, 'lane-touched')
    const fake = writeFake(root, { touch: touched })
    rmSync(session.lessonIndexPath, { force: true })
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'inspect the repo' }] } },
    ])

    const run = spawnObserver({
      CLAUDE_CODE_SESSION_ID: session.sessionId,
      CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir,
      WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir,
      WT_OBSERVER_BIN: fake.bin,
      WT_FAKE_OPENCODE_ACTION: fake.action,
    }, ['--project', session.projectDir, '--once'])

    await waitFor(() => run.child.exitCode !== null)
    expect(run.stderr()).toContain(`WT_OBSERVER DEGRADED: lesson index unreadable at ${session.lessonIndexPath}`)
    expect(readdirSync(session.spoolDir).filter((name) => name.endsWith('.txt'))).toEqual([])
    expect(existsSync(touched)).toBe(false)
  })

}
function registerObserverFindingCase() {
  it('emits a lesson finding, includes evidence, and passes only the index plus tool names into the lane task', async () => {
    const root = tempRoot('wt-observer-finding-')
    const session = setupSession(root)
    const capture = path.join(root, 'task.md')
    const fake = writeFake(root, { capture, finding: { status: 'finding', observation: 'recorded lesson matched', fiche: 'sample-lesson', evidence: 'assistant: [tool Bash]' } })

    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'inspect the repo' }] } },
      { type: 'assistant', message: { content: [
        { type: 'text', text: 'I inspected it.' },
        { type: 'tool_use', name: 'Bash', input: { command: 'git status' } },
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'SECRET TOOL OUTPUT' },
      ], }, },
    ])

    const run = spawnObserver({
      CLAUDE_CODE_SESSION_ID: session.sessionId, CLAUDE_CONFIG_DIR: session.configDir,
      WT_QUEUE_GATE_DIR: session.stateDir, WT_AUTONOMY_WATCH_MANDATE_DIR: session.stateDir,
      WT_WAKE_SPOOL: session.spoolDir, WT_OBSERVER_BIN: fake.bin,
      WT_FAKE_OPENCODE_ACTION: fake.action, WT_OBSERVER_MAX_DELTA_BYTES: '30',
    }, ['--project', session.projectDir, '--once'])

    await waitFor(() => run.child.exitCode !== null)
    const spoolFile = readdirSync(session.spoolDir).find((name) => name.endsWith('.txt'))
    expect(spoolFile).toBeTruthy()
    const body = readFileSync(path.join(session.spoolDir, String(spoolFile)), 'utf8').trim().split('\n')
    expect(body).toEqual(['Observer: recorded lesson matched', 'Fiche: sample-lesson', 'Evidence: assistant: [tool Bash] [delta truncated]', ])
    const task = readFileSync(capture, 'utf8')
    expect(task).toContain('assistant: [tool Bash]')
    expect(task).toContain('sample-lesson - Check repository inspection against the recorded lesson.')
    expect(task).not.toContain('Follow the rule.')
    expect(task).not.toContain('## Rules corpus')
    expect(task).not.toContain('SECRET TOOL OUTPUT')
    const cost = JSON.parse(readFileSync(path.join(root, 'lane-cost.jsonl'), 'utf8').trim())
    expect(cost).toMatchObject({
      inputBytes: observerLaneInputBytes(task),
      tokens: { input: 100, output: 20, reasoning: 5, total: 125, cacheRead: 80, cacheWrite: 10 },
      outcome: 'finding', trigger: 'once',
    })
    expect(withoutSandboxNotice(run.stderr())).toBe('')
  })
}

describe('wt-observer CLI', { timeout: CONTAINMENT_CEILING_MS + 5000 }, () => {
  registerObserverActiveCase()
  registerObserverIntervalCase()
  registerObserverSharedIntervalCase()
  registerObserverPrematureStopCase()
  registerObserverDegradedCase()
  registerObserverMissingIndexCase()
  registerObserverFindingCase()
})
