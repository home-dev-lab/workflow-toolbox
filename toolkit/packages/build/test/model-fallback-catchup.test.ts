// What the hook says while a large parent transcript is read over several calls: nothing a full read would not
// say, nothing lost once the read has caught up, and progress that is always kept.
import { privateRuntime, runPrivateCli } from './helpers/private-fs-cli.js'
// Namespace import: each private root is visibly an mkdtemp directory under os.tmpdir(), registered with the private runtime.
import * as privateFs from './helpers/private-fs-cli.js'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const MIB = 1024 * 1024
const ENTRY_LIMIT = 4 * MIB
const [opus, older, sonnet] = ['claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5'] as const

type Fallback = { from: string; to: string; time: string }
type Result = { runs: { model: string; time: string }[]; fallbacks: Fallback[]; unknown: boolean }
type Stats = { start: number; committedEnd: number; complete: boolean; written: boolean }
type Read = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number
type Files = { writeAtomic: (file: string, text: string) => void }
type Options = { stateDir: string; env?: object; io?: object; files?: Files; maxBytes?: number; chunkSize?: number; onStats?: (stats: Stats) => void }
type Tracker = { observe: (record: unknown) => void; result: () => Result; snapshot: (limits: object) => object }
type Core = {
  analyseTranscript: (file: string, options?: object) => Result
  createModelTracker: (requested?: string | null, env?: object, snapshot?: object) => Tracker
  modelWarnings: (result: Result, options: { name: string; fallbacks: Fallback[] }) => string[]
}

const home = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-catchup-runtime-'))
const runtime = privateRuntime(home)
const library = (name: string) => fileURLToPath(new URL(`../../../../plugin/bin/lib/${name}.mjs`, import.meta.url))
const { cachedTargets, entryPathFor } = runtime.load(library('model-fallback-cache')) as { cachedTargets: (file: string, options: Options) => Result; entryPathFor: (dir: string, file: string) => string }
const { analyseTranscript, createModelTracker, modelWarnings } = runtime.load(library('model-fallback-core')) as Core
const { cacheFiles, transcriptIo } = runtime.load(library('host/model-fallback-cache-files')) as { cacheFiles: Files; transcriptIo: { read: Read } }
const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-model-fallback-hook.mjs', import.meta.url))
const scratch: string[] = []
afterAll(() => rmSync(home, { recursive: true, force: true }))
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function sandbox() {
  const root = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-catchup-'))
  scratch.push(root)
  mkdirSync(join(root, 'agents'))
  return { root, state: join(root, 'cache'), parent: join(root, 'parent.jsonl') }
}
type Box = ReturnType<typeof sandbox>

const line = (record: object) => `${JSON.stringify(record)}\n`
// Minutes after 10:00, as a sortable timestamp.
const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString()
const served = (id: string, model: string, minute: number, content: unknown = []) => line({ type: 'assistant', timestamp: at(minute), message: { id, model, content } })
const item = (from: string, to: string) => ({ type: 'fallback', from: { model: from }, to: { model: to } })
const structured = (from: string, to: string, minute: number, extra: object = {}) => line({ type: 'system', subtype: 'model_refusal_fallback', originalModel: from, fallbackModel: to, timestamp: at(minute), ...extra })
const filler = (size: number) => line({ type: 'user', message: { content: `fallback ${'n'.repeat(size)}` } })

// More than one call of 4096 bytes can read, in lines that each fit in one.
const share = filler(2900) + filler(2900)

const warningsIn = (stdout: string) => stdout.match(/WARN model-fallback: .*?(?= WARN model-fallback: | NOTE model-fallback: |$)/g) ?? []

function runHook(box: Box, payload: object, bytes: number, env: object = {}) {
  const input = JSON.stringify({ transcript_path: box.parent, ...payload })
  const run = runPrivateCli('node', [hook], { encoding: 'utf8', input, env: { HOME: box.root, WT_MODEL_FALLBACK_CACHE_DIR: box.state, WT_MODEL_FALLBACK_CACHE_DEBUG: '1', WT_MODEL_FALLBACK_CALL_BYTES: String(bytes), ...env } })
  const message = run.stdout ? (JSON.parse(run.stdout) as { systemMessage: string }).systemMessage : ''
  const stats = run.stderr.split('\n').find((text) => text.startsWith('model-fallback-cache '))
  return { message, warnings: warningsIn(message), complete: Boolean(stats && (JSON.parse(stats.slice(21)) as Stats).complete) }
}

function agent(box: Box, id: string, lines: string) {
  const file = join(box.root, 'agents', `agent-${id}.jsonl`)
  writeFileSync(file, lines)
  return { hook_event_name: 'SubagentStop', agent_id: id, agent_transcript_path: file }
}

// The warnings that need no parent: given at the stop itself.
function ownWarnings(stop: ReturnType<typeof agent>) {
  const result = observed(stop.agent_transcript_path)
  return modelWarnings(result, { name: `agent ${stop.agent_id}`, fallbacks: result.fallbacks })
}
// The warnings of a full read, with no cache, no scanner and no bound: every line parsed and observed.
function observed(file: string) {
  const tracker = createModelTracker()
  for (const text of readFileSync(file, 'utf8').split('\n')) try { tracker.observe(JSON.parse(text)) } catch { /* corrupt or empty line */ }
  return tracker.result()
}
function fullRead(box: Box, stop: ReturnType<typeof agent>) {
  const result = observed(stop.agent_transcript_path)
  return modelWarnings(result, { name: `agent ${stop.agent_id}`, fallbacks: [...result.fallbacks, ...observed(box.parent).fallbacks] })
}

function bounded(file: string, stateDir: string, options: Partial<Options>) {
  let stats: Stats | undefined
  const result = cachedTargets(file, { stateDir, env: {}, maxBytes: 4096, chunkSize: 512, ...options, onStats: (value) => { stats = value } })
  return { result, stats: stats! }
}
function converge(file: string, stateDir: string, maxBytes: number) {
  for (let calls = 1; calls <= 60; calls++) {
    const run = bounded(file, stateDir, { maxBytes })
    if (run.stats.complete) return { ...run, calls }
  }
  throw new Error('60 bounded calls did not reach the end of the transcript')
}
const transitions = (result: Result) => result.fallbacks.map((event) => `${event.from} -> ${event.to}`)

describe('a stop while the parent is only partly read', () => {
  it('does not warn from a fallback whose time a later record corrects', () => {
    const box = sandbox()
    writeFileSync(box.parent, served('p1', older, 1, [item(opus, older)]) + share + structured(opus, older, 3) + filler(10))
    const stop = agent(box, 'a1', served('m1', older, 2))
    expect(fullRead(box, stop)).toEqual([])
    const calls = [1, 2, 3, 4].map(() => runHook(box, stop, 4096))
    expect(calls.map((call) => call.complete)).toEqual([false, true, true, true])
    expect(calls.flatMap((call) => call.warnings)).toEqual([])
  })

  it('judges the agent when a later stop has read the parent to its end, once', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1) + share)
    const early = agent(box, 'early', served('m1', older, 2))
    const later = agent(box, 'later', served('m1', opus, 3))
    expect(runHook(box, early, 4096)).toMatchObject({ warnings: [], complete: false })
    const calls = [1, 2, 3, 4].map(() => runHook(box, later, 4096))
    expect(fullRead(box, early)).toHaveLength(1)
    expect(calls.flatMap((call) => call.warnings)).toEqual(fullRead(box, early))
    expect(readdirSync(box.state).filter((name) => name.includes('waiting'))).toEqual([])
  })

  it('judges an agent that had just started the same way', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1) + filler(10))
    const spawn = { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: {}, tool_response: { resolvedModel: older, agentId: 'fresh' } }
    expect(runHook(box, spawn, 4096)).toMatchObject({ warnings: [], complete: false })
    const { complete, warnings } = runHook(box, agent(box, 'later', served('m1', opus, 3)), 4096)
    expect(complete).toBe(true)
    expect(warnings).toEqual([expect.stringContaining(`agent fresh no model requested; served ${older}, the session's fallback target`)])
  })
})

describe('an agent that has to wait', () => {
  it('still gives at once the warnings that need no parent', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + share)
    const stop = agent(box, 'a1', served('m1', opus, 1) + served('m2', sonnet, 2))
    expect(runHook(box, stop, 4096)).toMatchObject({ warnings: fullRead(box, stop), complete: false })
    expect(fullRead(box, stop)).toHaveLength(1)
  })

  it('names the agent it cannot keep when the waiting list is full', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + share)
    const { WAITING_LIMIT, waitingAgents } = runtime.load(library('model-fallback-waiting')) as { WAITING_LIMIT: number; waitingAgents: (parent: string, options: { dir: string }) => { add: (kind: string, agent: object) => boolean } }
    const list = waitingAgents(box.parent, { dir: box.state })
    const kept = Array.from({ length: WAITING_LIMIT + 1 }, (_, i) => list.add('stop', { name: `n${i}`, requested: null, runs: [{ model: opus, time: at(1) }] }))
    expect(kept.filter(Boolean)).toHaveLength(WAITING_LIMIT)
    expect(runHook(box, agent(box, 'extra', served('m1', older, 2)), 4096).message).toContain('NOTE model-fallback: agent extra could not be kept')
    expect(readdirSync(box.state).filter((name) => name.includes('waiting'))).toHaveLength(WAITING_LIMIT)
  })
})

const many = (count: number, text: (i: number) => string) => Array.from({ length: count }, (_, i) => text(i)).join('')
const long = 'x'.repeat(60_000)
// Each shape alone makes the unbounded progress larger than an entry may be.
const HEAVY = {
  'long request ids': many(100, (i) => structured(opus, older, 1, { requestId: `${i}${long}` })),
  'many different fallbacks': many(40_000, (i) => structured(`claude-from-${i}`, `claude-to-${i}-${'y'.repeat(60)}`, 1)),
  'long message ids': many(100, (i) => served(`${i}${long}`, opus, 1, 'fallback')),
  'many models': many(40_000, (i) => served(`m${i}`, `claude-model-${i}-${'z'.repeat(80)}`, 1, 'fallback')),
  'long uuids of refusals': many(100, (i) => line({ type: 'assistant', uuid: `${i}${long}`, timestamp: at(1), message: { id: `r${i}`, model: opus, stop_reason: 'refusal', content: 'fallback' } })),
}

describe('the saved progress', () => {
  it.each(Object.entries(HEAVY))('fits its limit with %s, and the read goes on to the end', (shape, heavy) => {
    const { parent, state } = sandbox()
    writeFileSync(parent, heavy + filler(3 * MIB) + structured(sonnet, 'claude-late', 9) + filler(10))
    const { stats } = bounded(parent, state, { maxBytes: Buffer.byteLength(heavy) + MIB })
    expect(stats).toMatchObject({ complete: false, written: true })
    expect(statSync(entryPathFor(state, parent)).size).toBeLessThanOrEqual(ENTRY_LIMIT)
    const { result } = converge(parent, state, 2 * MIB)
    // Too many different ones to keep: the first are kept whole, and no later one replaces them.
    if (shape === 'many different fallbacks') expect(transitions(result)).toEqual(transitions(observed(parent)).slice(0, result.fallbacks.length))
    else expect(transitions(result)).toContain(`${sonnet} -> claude-late`)
  })
})

describe('progress that cannot be kept whole', () => {
  it('says it when there are more different fallbacks than can be kept', () => {
    const box = sandbox()
    writeFileSync(box.parent, HEAVY['many different fallbacks'])
    const stop = agent(box, 'a1', served('m1', opus, 2))
    expect(runHook(box, stop, 64 * MIB).message).toContain('more different model fallbacks than can be kept')
  })

  it('says it when it cannot be saved before the parent is read to its end', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + share)
    writeFileSync(box.state, 'a file where the directory should be')
    const stop = agent(box, 'a1', served('m1', opus, 1))
    for (let call = 0; call < 2; call++) expect(runHook(box, stop, 4096).message).toContain('NOTE model-fallback: this session\'s transcript is not yet read to its end and the progress could not be saved')
    expect(runHook(box, stop, MIB).message).toBe('')
  })

  it('answers as the full list does after it was cut to a few bytes, whatever the times', () => {
    const random = seeded(7)
    const models = [opus, older, sonnet]
    for (let round = 0; round < 60; round++) {
      const full = createModelTracker()
      for (let i = 0; i < 400; i++) full.observe({ type: 'system', subtype: 'model_refusal_fallback', originalModel: models[random(3)], fallbackModel: models[random(3)], requestId: `r${i}`, ...(random(9) ? { timestamp: at(random(50)) } : {}) })
      const snapshot = full.snapshot({ events: 4096, bytes: 40_000 })
      expect(JSON.stringify(snapshot).length).toBeLessThanOrEqual(40_000)
      expect(snapshot).toMatchObject({ closed: false })
      const cut = createModelTracker(null, {}, snapshot).result().fallbacks
      expect(cut.length).toBeLessThan(full.result().fallbacks.length)
      const agents = models.flatMap((model) => [null, 'opus', 'sonnet'].map((requested) => ({ requested, runs: [{ model, calls: 1, time: at(random(50)) }], fallbacks: [], refusals: [], unknown: false, env: {} })))
      const say = (fallbacks: Fallback[]) => agents.flatMap((result) => modelWarnings(result, { name: 'a', fallbacks }))
      expect(say(cut), `round ${round}`).toEqual(say(full.result().fallbacks))
    }
  })
})

describe('one record or one line', () => {
  it('a malformed record costs that record, never the saved progress', () => {
    const { parent, state } = sandbox()
    const bad = [[null], { find: 1 }, [null, { type: 'fallback' }]].map((content, i) => served(`bad${i}`, opus, 1, content).replace('"type":"assistant"', '"type":"assistant","note":"fallback"')).join('')
    writeFileSync(parent, share + bad + share + structured(opus, older, 2) + share)
    const { calls, result } = converge(parent, state, 4096)
    expect(calls).toBeLessThanOrEqual(6)
    expect(transitions(result)).toEqual([`${opus} -> ${older}`])
  })

  it('a complete last line without a newline that ends exactly at the budget is read', () => {
    const { parent } = sandbox()
    const text = (filler(10) + structured(opus, older, 1)).trimEnd()
    writeFileSync(parent, text)
    const size = Buffer.byteLength(text)
    expect(transitions(analyseTranscript(parent, { targetsOnly: true, maxBytes: size }))).toEqual([`${opus} -> ${older}`])
    expect(transitions(analyseTranscript(parent, { targetsOnly: true, maxBytes: size - 1 }))).toEqual([])
  })
})

describe('two hooks that save in turn', () => {
  it('a call that read to the end it measured does not take back what another read further', () => {
    const { parent, state } = sandbox()
    writeFileSync(parent, share + structured(opus, older, 1))
    let raced = false
    const read: Read = (...args) => {
      const count = transcriptIo.read(...args)
      if (!raced) { raced = true; appendFileSync(parent, structured(sonnet, older, 2)); bounded(parent, state, { maxBytes: MIB }) }
      return count
    }
    expect(bounded(parent, state, { maxBytes: MIB, io: { ...transcriptIo, read } }).stats.written).toBe(false)
    expect(bounded(parent, state, {}).stats).toMatchObject({ start: statSync(parent).size, complete: true })
  })

  it('progress lost between the check and the save costs a repeated read, not an answer', () => {
    const { parent, state } = sandbox()
    writeFileSync(parent, many(12, (i) => filler(3000) + structured(opus, `claude-to-${i}`, i)))
    const furthest = () => (JSON.parse(readFileSync(entryPathFor(state, parent), 'utf8')) as { offset: number }).offset
    let ahead = 0
    const writeAtomic = (file: string, text: string) => { bounded(parent, state, { maxBytes: 16_000 }); ahead = furthest(); cacheFiles.writeAtomic(file, text) }
    bounded(parent, state, { files: { ...cacheFiles, writeAtomic } })
    expect(furthest()).toBeLessThan(ahead)
    expect(transitions(converge(parent, state, 4096).result)).toEqual(transitions(observed(parent)))
  })
})

function seeded(seed: number) {
  let value = seed >>> 0
  return (limit: number) => {
    value = (value + 0x6d2b79f5) >>> 0
    let t = value
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * limit) | 0
  }
}

// A parent that changes model at random places. A change is written as Claude Code can: the assistant item,
// the structured record, or both, and then with a time that differs and other lines between them.
function parentLines(random: (limit: number) => number) {
  const models = [opus, older, sonnet, 'claude-haiku-5']
  let model = models[random(4)]!
  const lines: string[] = []
  for (let minute = 0; minute < 120; minute++) {
    lines.push(random(3) ? filler(random(900)) : served(`p${minute}`, model, minute, [{ type: 'text', text: `fallback ${'n'.repeat(random(300))}` }]))
    if (random(12)) continue
    const next = models[random(4)]!
    const kind = random(3)
    if (kind !== 1) lines.push(served(`f${minute}`, next, minute, [item(model, next)]))
    if (kind === 2) lines.push(many(random(4), () => filler(random(900))))
    if (kind !== 0) lines.push(structured(model, next, minute + random(4)))
    model = next
  }
  return lines
}

function agentLines(random: (limit: number) => number) {
  const models = [opus, older, sonnet, 'claude-haiku-5']
  return many(1 + random(3), (i) => served(`m${i}`, models[random(4)]!, 10 + i * 40 + random(40)))
}

type Totals = { partial: number; late: number; warned: number }

// One session: agents stop while the parent grows and is read in small shares. Every call must say exactly
// what a full read says of the agents it can judge, and nothing about the others.
function session(seed: number, totals: Totals) {
  const random = seeded(seed)
  const box = sandbox()
  const lines = parentLines(random)
  const shown = random(2) ? lines.length : Math.floor(lines.length / 2)
  writeFileSync(box.parent, lines.slice(0, shown).join(''))
  let rest = lines.slice(shown)
  const waiting: ReturnType<typeof agent>[] = []
  for (let call = 0; call < 80; call++) {
    const stop = agent(box, `s${call}`, agentLines(random))
    const run = runHook(box, stop, 3000 + random(6000))
    const late = waiting.flatMap((one) => { const given = ownWarnings(one); return fullRead(box, one).filter((text) => !given.includes(text)) })
    const expected = run.complete ? [...fullRead(box, stop), ...late] : ownWarnings(stop)
    expect([...run.warnings].sort(), `seed ${seed} call ${call}`).toEqual(expected.sort())
    if (run.complete) { totals.late += late.length; totals.warned += expected.length; waiting.length = 0; if (!rest.length) return }
    else { totals.partial++; waiting.push(stop) }
    if (rest.length) { const add = 1 + random(12); appendFileSync(box.parent, rest.slice(0, add).join('')); rest = rest.slice(add) }
  }
  throw new Error(`seed ${seed}: the parent was never read to its end`)
}

describe('bounded calls against one full read', () => {
  it('gives the same warnings once caught up and none on the way, over random sessions', () => {
    const totals = { partial: 0, late: 0, warned: 0 }
    for (let seed = 1; seed <= 25; seed++) session(seed, totals)
    // The sessions really met partial reads, waiting agents and warnings.
    expect(Math.min(totals.partial, totals.late, totals.warned)).toBeGreaterThan(50)
  })
})
