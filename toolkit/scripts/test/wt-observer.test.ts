import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildObserverPrompt, parseObserverLaneOutput, parseObserverLaneUsage } from '../../../plugin/bin/lib/observer-lane.mjs'
import { queueSnapshotFileName, resolveQueueSnapshotPath } from '../../../plugin/bin/lib/queue-snapshot-path.mjs'
import { boundDeltaLines, readTranscriptDelta, summarizeTranscriptRecords } from '../../../plugin/bin/lib/transcript-delta.mjs'
import { createConfiguredObserverPass, createObserverPass, observerCliPassInputs, observerTimingConfig } from '../../../plugin/bin/lib/host/observer-pass.mjs'

// Recording adapters use the real filesystem exclusively within each owned fixture root.
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync),
    mkdirSync: vi.fn(actual.mkdirSync), readdirSync: vi.fn(actual.readdirSync), rmSync: vi.fn(actual.rmSync),
    appendFileSync: vi.fn(actual.appendFileSync), statSync: vi.fn(actual.statSync),
    renameSync: vi.fn(actual.renameSync), utimesSync: vi.fn(actual.utimesSync), existsSync: vi.fn(actual.existsSync) }
})

// Seal the in-process boundary in the test, independently of the implementation.
// Every pass must provide its own lane result.
vi.mock('../../../plugin/bin/lib/observer-lane.mjs', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../plugin/bin/lib/observer-lane.mjs')>(),
  runObserverLane: () => { throw new Error('unexpected real observer lane in a unit test') },
}))

const tempDirs: string[] = []
const OBSERVER_NOW = 1_800_000_000_000

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempRoot(prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(root)
  return root
}

function writeTranscript(filePath: string, records: unknown[]) {
  writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8')
  stampMtime(filePath, OBSERVER_NOW)
}

function stampMtime(filePath: string, at: number) {
  const time = new Date(at)
  utimesSync(filePath, time, time)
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

function unitObserver(session: ReturnType<typeof setupSession>, outcome = { kind: 'clean' }, maxDeltaBytes = 12_000) {
  const root = path.dirname(session.spoolDir)
  const calls: { prompt: string }[] = []
  const errors: string[] = []
  let now = OBSERVER_NOW
  const config = {
    ...session, indexPath: session.lessonIndexPath,
    mandatePath: path.join(session.stateDir, `engine-${session.projectDir.replace(/[^A-Za-z0-9-]/g, '-')}.json`),
    laneState: path.join(root, 'observer-state', 'lane-rate.json'),
    costLog: path.join(root, 'lane-cost.jsonl'),
    laneIntervalMs: 600, idleMs: 5 * 60_000, maxDeltaBytes,
    timeoutSeconds: 45, mandateFreshnessMinutes: 480,
    observerBin: 'unused-lane-double', observerModel: 'synthetic-model',
  }
  const pass = createObserverPass(config, {
    now: () => now,
    runLane: (request: { prompt: string }) => { calls.push(request); return { outcome, usage: null } },
    writeError: recordTo(errors),
  })
  return { config, calls, errors, pass: () => pass('poll'), setNow: (value: number) => { now = value } }
}

function writeOpenWork(session: ReturnType<typeof setupSession>, mandatePath: string) {
  writeFileSync(mandatePath, JSON.stringify({ declaredAtMs: OBSERVER_NOW, sessionId: session.sessionId }))
  writeFileSync(path.join(session.stateDir, queueSnapshotFileName(session.projectDir)),
    JSON.stringify({ open: 3, at: OBSERVER_NOW, next: 'Card 42' }))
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
    const observer = unitObserver(session)

    writeTranscript(session.transcriptPath, [
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } },
    ])
    const freshAt = new Date(OBSERVER_NOW)
    utimesSync(session.transcriptPath, freshAt, freshAt)
    writeOpenWork(session, observer.config.mandatePath)
    await observer.pass()
    expect(readdirSync(session.spoolDir).filter((name) => name.endsWith('.txt'))).toEqual([])
    expect(observer.calls).toHaveLength(1)
    expect(observer.errors).toEqual([])
  })

}
function registerObserverIntervalCase() {
  it('does not call the model lane twice inside the configured interval', async () => {
    const root = tempRoot('wt-observer-rate-')
    const session = setupSession(root)
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'first change' }] } },
    ])

    await observer.pass()
    expect(observer.calls, 'a completed poll pass must invoke the model lane').toHaveLength(1)
    const secondRecord = `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'second change' }] } })}\n`
    const splitAt = Math.floor(secondRecord.length / 2)
    appendFileSync(session.transcriptPath, secondRecord.slice(0, splitAt))
    await observer.pass()
    expect(observer.calls).toHaveLength(1)
    appendFileSync(session.transcriptPath, secondRecord.slice(splitAt))
    await observer.pass()
    expect(observer.calls).toHaveLength(1)
    observer.setNow(OBSERVER_NOW + observer.config.laneIntervalMs + 1)
    await observer.pass()
    expect(observer.calls).toHaveLength(2)
    expect(observer.calls[1].prompt).toContain('user: second change')
    expect(observer.calls[1].prompt).not.toContain('user: first change')
  })

}
function registerObserverSharedIntervalCase() {
  it('shares the durable lane interval across independent observers for the same session', async () => {
    const root = tempRoot('wt-observer-shared-rate-')
    const session = setupSession(root)
    const first = unitObserver(session)
    const second = unitObserver(session)
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'shared interval' }] } },
    ])
    await Promise.all([first.pass(), second.pass()])
    expect([first.calls.length, second.calls.length]).toEqual([1, 0])
    expect(first.errors).toEqual([])
    expect(second.errors).toEqual([])
    expect(JSON.parse(readFileSync(first.config.laneState, 'utf8'))).toEqual({ lastCallAt: OBSERVER_NOW })
  })

}

describe('wt-observer poll pass', () => {
  it('allows the next lane call exactly at the interval boundary', async () => {
    const session = setupSession(tempRoot('wt-observer-boundary-'))
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [{ type: 'user', message: { content: [{ text: 'first' }] } }])
    await observer.pass()
    appendFileSync(session.transcriptPath, `${JSON.stringify({ type: 'user', message: { content: [{ text: 'second' }] } })}\n`)
    observer.setNow(OBSERVER_NOW + observer.config.laneIntervalMs - 1)
    await observer.pass()
    expect(observer.calls).toHaveLength(1)
    observer.setNow(OBSERVER_NOW + observer.config.laneIntervalMs)
    await observer.pass()
    expect(observer.calls).toHaveLength(2)
    expect(observer.calls[1].prompt).toContain('user: second')
  })

})

describe('wt-observer failed call', () => {
  it('releases a failed lane lease and retries the unconsumed delta', async () => {
    const session = setupSession(tempRoot('wt-observer-retry-'))
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [{ type: 'user', message: { content: [{ text: 'retry me' }] } }])
    const runLane = vi.fn().mockImplementationOnce(() => { throw new Error('synthetic lane failure') })
      .mockReturnValue({ outcome: { kind: 'clean' }, usage: null })
    let now = OBSERVER_NOW
    const pass = createObserverPass(observer.config, { now: () => now, runLane, writeError: (line: string) => { observer.errors.push(line) } })
    await pass('poll')
    expect(observer.errors).toEqual(['WT_OBSERVER DEGRADED: synthetic lane failure'])
    expect(existsSync(`${observer.config.laneState}.lock`)).toBe(false)
    now = OBSERVER_NOW + observer.config.laneIntervalMs - 1
    await pass('poll')
    expect(runLane, 'a failed call keeps its interval reservation').toHaveBeenCalledTimes(1)
    now = OBSERVER_NOW + observer.config.laneIntervalMs
    await pass('poll')
    expect(runLane).toHaveBeenCalledTimes(2)
    expect(runLane.mock.calls[1][0].prompt).toContain('user: retry me')
    now += observer.config.laneIntervalMs
    await pass('poll')
    expect(runLane, 'a successful retry consumes its delta').toHaveBeenCalledTimes(2)
  })
})
function registerObserverPrematureStopCase() {
  it('emits a premature-stop spool message without consulting the model lane', async () => {
    const root = tempRoot('wt-observer-stop-')
    const session = setupSession(root)
    const observer = unitObserver(session)

    writeTranscript(session.transcriptPath, [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'done with this batch' }] } },
    ])
    const quietAt = new Date(OBSERVER_NOW - 6 * 60_000)
    utimesSync(session.transcriptPath, quietAt, quietAt)
    writeOpenWork(session, observer.config.mandatePath)
    await observer.pass()
    const names = readFileSync(path.join(session.spoolDir, readdirSync(session.spoolDir).find((name) => name.endsWith('.txt')) || ''), 'utf8')
    expect(names.trim()).toBe('Observer: possible premature stop while open work remains.\nCard: Card 42')
    expect(observer.calls).toHaveLength(0)
    expect(observer.errors).toEqual([])
  })

}
function registerObserverDegradedCase() {
  it('writes stderr when the external lane cannot be measured cleanly', async () => {
    const root = tempRoot('wt-observer-degraded-')
    const session = setupSession(root)
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'please review this' }] } },
    ])

    const observer = unitObserver(session)
    const pass = createObserverPass(observer.config, { now: () => OBSERVER_NOW,
      runLane: () => ({ outcome: { kind: 'error', reason: 'wt-observer: Refused: effective OpenCode skill discovery failed' } }),
      writeError: (line: string) => observer.errors.push(line) })
    await pass('once')
    expect(observer.errors).toEqual(['WT_OBSERVER DEGRADED: wt-observer: Refused: effective OpenCode skill discovery failed'])
    expect(readdirSync(session.spoolDir)).toEqual([])
  })

}
function registerObserverMissingIndexCase() {
  it('reports a degraded pass and emits no spool message when the lesson index is absent', async () => {
    const root = tempRoot('wt-observer-no-index-')
    const session = setupSession(root)
    const observer = unitObserver(session)
    rmSync(session.lessonIndexPath, { force: true })
    writeTranscript(session.transcriptPath, [
      { type: 'user', message: { content: [{ type: 'text', text: 'inspect the repo' }] } },
    ])

    await observer.pass()
    expect(observer.errors.join('\n')).toContain(`WT_OBSERVER DEGRADED: lesson index unreadable at ${session.lessonIndexPath}`)
    expect(readdirSync(session.spoolDir).filter((name) => name.endsWith('.txt'))).toEqual([])
    expect(observer.calls).toHaveLength(0)
  })

}
function registerObserverFindingCase() {
  it('records the exact task byte count and parsed JSON token events for a finding', async () => {
    const root = tempRoot('wt-observer-finding-')
    const session = setupSession(root)
    const observer = unitObserver(session, { kind: 'finding', observation: 'recorded lesson matched', fiche: 'sample-lesson', evidence: 'assistant: [tool Bash]' }, 30)
    let task = ''
    const stdout = '{"type":"step_finish","part":{"tokens":{"input":100,"output":20,"reasoning":5,"total":125,"cache":{"read":80,"write":10}}}}\n'
    const pass = createObserverPass(observer.config, { now: () => OBSERVER_NOW, writeError: (line: string) => observer.errors.push(line),
      runLane: (request: { prompt: string }) => {
        task = request.prompt
        return { outcome: parseObserverLaneOutput('{"status":"finding","observation":"recorded lesson matched","fiche":"sample-lesson","evidence":"assistant: [tool Bash]"}\n__WT_OBSERVER_EXIT__=0\n', ''), usage: parseObserverLaneUsage(stdout) }
      } })
    writeFindingTranscript(session.transcriptPath)
    await pass('once')
    expect(task.length).toBeGreaterThan(0)
    assertCliFindingContent(session.spoolDir, task)
    const cost = JSON.parse(readFileSync(path.join(root, 'lane-cost.jsonl'), 'utf8').trim())
    expect(cost).toMatchObject({
      inputBytes: Buffer.byteLength('Read the attached observer task and return its requested JSON verdict.', 'utf8') + Buffer.byteLength(task, 'utf8'),
      tokens: { input: 100, output: 20, reasoning: 5, total: 125, cacheRead: 80, cacheWrite: 10 },
      outcome: 'finding', trigger: 'once',
    })
    expect(observer.errors).toEqual([])
  })
}

function assertCliFindingContent(spoolDir: string, task: string) {
  const spoolFiles = readdirSync(spoolDir).filter((name) => name.endsWith('.txt'))
  expect(spoolFiles).toHaveLength(1)
  expect(readFileSync(path.join(spoolDir, spoolFiles[0]), 'utf8')).toBe(
    'Observer: recorded lesson matched\nFiche: sample-lesson\nEvidence: assistant: [tool Bash] [delta truncated]\n',
  )
  expect(task).toContain('assistant: [tool Bash]')
  expect(task).toContain('sample-lesson - Check repository inspection against the recorded lesson.')
  expect(task).not.toContain('Follow the rule.')
  expect(task).not.toContain('## Rules corpus')
  expect(task).not.toContain('SECRET TOOL OUTPUT')
  expect(task).not.toContain('inspect the repo')
  expect(task).not.toContain('I inspected it.')
}

function writeFindingTranscript(transcriptPath: string) {
  writeTranscript(transcriptPath, [
    { type: 'user', message: { content: [{ type: 'text', text: 'inspect the repo' }] } },
    { type: 'assistant', message: { content: [
      { type: 'text', text: 'I inspected it.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'git status' } },
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'SECRET TOOL OUTPUT' },
    ] } },
  ])
}

describe('wt-observer finding pass', () => {
  it('emits a lesson finding with evidence and includes only the index plus tool names', async () => {
    const session = setupSession(tempRoot('wt-observer-finding-unit-'))
    const finding = { kind: 'finding', observation: 'recorded lesson matched', fiche: 'sample-lesson', evidence: 'assistant: [tool Bash]' }
    const observer = unitObserver(session, finding, 30)
    writeFindingTranscript(session.transcriptPath)
    await observer.pass()
    const spoolFile = readdirSync(session.spoolDir).find((name) => name.endsWith('.txt'))
    expect(spoolFile).toBeTruthy()
    const body = readFileSync(path.join(session.spoolDir, String(spoolFile)), 'utf8').trim().split('\n')
    expect(body).toEqual(['Observer: recorded lesson matched', 'Fiche: sample-lesson', 'Evidence: assistant: [tool Bash] [delta truncated]'])
    expect(observer.calls).toHaveLength(1)
    const task = observer.calls[0].prompt
    expect(task).toContain('assistant: [tool Bash]')
    expect(task).toContain('sample-lesson - Check repository inspection against the recorded lesson.')
    expect(task).not.toContain('Follow the rule.')
    expect(task).not.toContain('## Rules corpus')
    expect(task).not.toContain('SECRET TOOL OUTPUT')
    expect(observer.errors).toEqual([])
  })
})

describe('wt-observer timing configuration', () => {
  it('enforces the idle minimum and poll floor while converting minutes without rounding', () => {
    expect(observerTimingConfig({ WT_OBSERVER_IDLE_MINUTES: '0' }, 60)).toEqual({ idleMs: 300_000, laneIntervalMs: 1_800_000 })
    expect(observerTimingConfig({ WT_OBSERVER_IDLE_MINUTES: '2' }, 420)).toEqual({ idleMs: 420_000, laneIntervalMs: 1_800_000 })
    expect(observerTimingConfig({ WT_OBSERVER_IDLE_MINUTES: '6.25', WT_OBSERVER_LANE_INTERVAL_MINUTES: '0.01' }, 60))
      .toEqual({ idleMs: 375_000, laneIntervalMs: 600 })
  })

  it('keeps zero interval valid and falls back on invalid or missing environment values', () => {
    expect(observerTimingConfig({ WT_OBSERVER_LANE_INTERVAL_MINUTES: '0' }, 60)).toEqual({ idleMs: 300_000, laneIntervalMs: 0 })
    for (const invalid of [undefined, '-1', 'NaN', 'Infinity']) {
      expect(observerTimingConfig({ WT_OBSERVER_IDLE_MINUTES: invalid, WT_OBSERVER_LANE_INTERVAL_MINUTES: invalid }, 60))
        .toEqual({ idleMs: 300_000, laneIntervalMs: 1_800_000 })
    }
  })

  it('hands the calculated environment values and dependencies to the pass factory used by the CLI', () => {
    const pass = vi.fn()
    const createPass = vi.fn().mockReturnValue(pass)
    const config = { laneIntervalMs: -1, idleMs: -1, sessionId: 'synthetic-handoff' }
    const dependencies = { now: () => OBSERVER_NOW, runLane: vi.fn(), writeError: vi.fn() }
    const env = { WT_OBSERVER_IDLE_MINUTES: '7.5', WT_OBSERVER_LANE_INTERVAL_MINUTES: '2.5' }
    expect(createConfiguredObserverPass(config, { env, pollSeconds: 60 }, dependencies, createPass)).toBe(pass)
    expect(createPass).toHaveBeenCalledExactlyOnceWith({ ...config, idleMs: 450_000, laneIntervalMs: 150_000 }, dependencies)
  })
})

describe('wt-observer CLI configuration inputs', () => {
  it('maps parsed non-default poll and environment into the configured pass inputs', () => {
    const args = { pollSeconds: 420 }
    const env = {
      WT_OBSERVER_IDLE_MINUTES: '2', WT_OBSERVER_LANE_INTERVAL_MINUTES: '2.5',
      WT_OBSERVER_MAX_DELTA_BYTES: '30', WT_OBSERVER_TIMEOUT_SECONDS: '12',
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: '90',
    }
    const config = { sessionId: 'synthetic-cli-inputs', projectDir: 'synthetic-project' }
    const inputs = observerCliPassInputs(args, env, config)
    const expectedConfig = { ...config, maxDeltaBytes: 30, timeoutSeconds: 12, mandateFreshnessMinutes: 90 }
    expect(inputs).toEqual({ config: expectedConfig, timing: { env, pollSeconds: 420 } })
    const pass = vi.fn()
    const createPass = vi.fn().mockReturnValue(pass)
    const dependencies = { now: () => OBSERVER_NOW, runLane: vi.fn(), writeError: vi.fn() }
    expect(createConfiguredObserverPass(inputs.config, inputs.timing, dependencies, createPass)).toBe(pass)
    expect(createPass).toHaveBeenCalledExactlyOnceWith({ ...expectedConfig, idleMs: 420_000, laneIntervalMs: 150_000 }, dependencies)
  })
})

describe('wt-observer synthetic filesystem ages', () => {
  it('keeps a fresh existing lease and recovers it only after the stale boundary', async () => {
    const session = setupSession(tempRoot('wt-observer-lock-age-'))
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [{ type: 'user', message: { content: [{ text: 'lease age' }] } }])
    const lock = `${observer.config.laneState}.lock`
    mkdirSync(lock, { recursive: true })
    stampMtime(lock, OBSERVER_NOW)
    const staleMs = (observer.config.timeoutSeconds + 5) * 1000 + 10_000
    observer.setNow(OBSERVER_NOW + staleMs)
    await observer.pass()
    expect(observer.calls).toHaveLength(0)
    observer.setNow(OBSERVER_NOW + staleMs + 1)
    await observer.pass()
    expect(observer.calls).toHaveLength(1)
    expect(existsSync(lock)).toBe(false)
  })

  it('suppresses a premature stop for a fresh delegation and reports after it ages out', async () => {
    const session = setupSession(tempRoot('wt-observer-delegation-age-'))
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [{ type: 'assistant', message: { content: [{ text: 'delegated' }] } }])
    stampMtime(session.transcriptPath, OBSERVER_NOW - 360_000)
    writeOpenWork(session, observer.config.mandatePath)
    const subagent = path.join(session.subagentsDir, 'synthetic-agent.jsonl')
    writeFileSync(subagent, '{}\n')
    stampMtime(subagent, OBSERVER_NOW - 180_000)
    await observer.pass()
    expect(readdirSync(session.spoolDir)).toEqual([])
    expect(observer.calls).toHaveLength(1)
    observer.setNow(OBSERVER_NOW + 1)
    await observer.pass()
    expect(readdirSync(session.spoolDir).filter((name) => name.endsWith('.txt'))).toHaveLength(1)
    expect(observer.calls).toHaveLength(1)
    expect(observer.errors).toEqual([])
  })
})

describe('wt-observer configured passes', () => {
  registerObserverActiveCase()
  registerObserverIntervalCase()
  registerObserverSharedIntervalCase()
  registerObserverPrematureStopCase()
  registerObserverDegradedCase()
  registerObserverMissingIndexCase()
  registerObserverFindingCase()
})

describe('wt-observer explicit configuration fallbacks', () => {
  it.each([undefined, ''])('uses || numeric fallbacks for omitted or empty strings: %s', value => {
    const env = { WT_OBSERVER_MAX_DELTA_BYTES: value, WT_OBSERVER_TIMEOUT_SECONDS: value,
      WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES: value }
    expect(observerCliPassInputs({ pollSeconds: 60 }, env, { sessionId: 'fixture' })).toEqual({
      config: { sessionId: 'fixture', maxDeltaBytes: 12_000, timeoutSeconds: 45, mandateFreshnessMinutes: 480 },
      timing: { env, pollSeconds: 60 },
    })
  })

  it('counts UTF-8 bytes rather than UTF-16 characters in a finding cost record', async () => {
    const session = setupSession(tempRoot('wt-observer-bytes-'))
    const observer = unitObserver(session)
    writeTranscript(session.transcriptPath, [{ type: 'user', message: { content: [{ text: 'é🙂' }] } }])
    await observer.pass()
    const task = observer.calls[0].prompt
    const cost = JSON.parse(readFileSync(observer.config.costLog, 'utf8'))
    expect(cost.inputBytes).toBe(Buffer.byteLength('Read the attached observer task and return its requested JSON verdict.') + Buffer.byteLength(task))
    expect(cost).toMatchObject({ timestamp: '2027-01-15T08:00:00.000Z', tokens: null, outcome: 'clean', trigger: 'poll' })
    expect(task).toContain('user: é🙂')
  })
})
import { recordTo } from '../../test-support/captured-output.mjs'
