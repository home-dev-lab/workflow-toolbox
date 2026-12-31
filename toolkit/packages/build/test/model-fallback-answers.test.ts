// What the hook says must be what a plain full read says: no cache, no scanner, every line parsed. The one
// exception is a call that runs out of time, which says nothing and leaves its position to the next call.
import { privateRuntime, runPrivateCli, type FilesystemDecorator } from './helpers/private-fs-cli.js'
// Namespace import: each private root is visibly an mkdtemp directory under os.tmpdir(), registered with the private runtime.
import * as privateFs from './helpers/private-fs-cli.js'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const [opus, older, sonnet] = ['claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5'] as const
const CHUNK = 256 * 1024

type Fallback = { from: string; to: string; time: string }
type Result = { fallbacks: Fallback[] }
type Tracker = { observe: (record: unknown) => void; result: () => Result }
type Core = { createModelTracker: () => Tracker; modelWarnings: (result: Result, options: { name: string; fallbacks: Fallback[] }) => string[] }
type Stats = { start: number; committedEnd: number; complete: boolean; written: boolean; hit: boolean }
type Cache = { cachedTargets: (file: string, options: { stateDir: string; env: object; chunkSize: number; expired: () => boolean; onStats: (stats: Stats) => void; io?: ReturnType<typeof memoryParent>['io']; files?: ReturnType<typeof memoryParent>['files'] }) => Result }

const home = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-answers-runtime-'))
const runtime = privateRuntime(home)
const library = (name: string) => fileURLToPath(new URL(`../../../../plugin/bin/lib/${name}.mjs`, import.meta.url))
const { createModelTracker, modelWarnings } = runtime.load(library('model-fallback-core')) as Core
const { cachedTargets } = runtime.load(library('model-fallback-cache')) as Cache
const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-model-fallback-hook.mjs', import.meta.url))
const manifest = fileURLToPath(new URL('../../../../plugin/.claude-plugin/plugin.json', import.meta.url))
const scratch: string[] = []
afterAll(() => rmSync(home, { recursive: true, force: true }))
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function sandbox() {
  const root = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-answers-'))
  scratch.push(root)
  mkdirSync(join(root, 'agents'))
  return { root, state: join(root, 'cache'), parent: join(root, 'parent.jsonl'), journal: join(root, 'journal') }
}
type Box = ReturnType<typeof sandbox>

const line = (record: object) => `${JSON.stringify(record)}\n`
// Minutes after 10:00, as a sortable timestamp.
const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString()
const served = (id: string, model: string, minute: number, content: unknown = []) => line({ type: 'assistant', timestamp: at(minute), message: { id, model, content } })
const item = (from: string, to: string) => ({ type: 'fallback', from: { model: from }, to: { model: to } })
const structured = (from: string, to: string, minute: number, extra: object = {}) => line({ type: 'system', subtype: 'model_refusal_fallback', originalModel: from, fallbackModel: to, timestamp: at(minute), ...extra })
const filler = (size: number) => line({ type: 'user', message: { content: `fallback ${'n'.repeat(size)}` } })
const many = (count: number, text: (i: number) => string) => Array.from({ length: count }, (_, i) => text(i)).join('')
const share = filler(2900) + filler(2900)

function agent(box: Box, id: string, lines: string) {
  const file = join(box.root, 'agents', `agent-${id}.jsonl`)
  writeFileSync(file, lines)
  return { hook_event_name: 'SubagentStop', agent_id: id, agent_transcript_path: file }
}
type Stop = ReturnType<typeof agent>

function runHook(box: Box, payload: object, options: { filesystem?: FilesystemDecorator; clock?: () => number } = {}) {
  const input = JSON.stringify({ transcript_path: box.parent, ...payload })
  const env = { HOME: box.root, WT_MODEL_FALLBACK_CACHE_DIR: box.state, WT_GUARD_JOURNAL_DIR: box.journal, WT_MODEL_FALLBACK_CACHE_DEBUG: '1' }
  const run = runPrivateCli('node', [hook], { encoding: 'utf8', input, env, ...options })
  const stats = run.stderr.split('\n').find((text) => text.startsWith('model-fallback-cache '))
  return { stdout: run.stdout, status: run.status, stats: stats ? JSON.parse(stats.slice('model-fallback-cache '.length)) as Stats : undefined }
}

function observed(text: string) {
  const tracker = createModelTracker()
  for (const one of text.split('\n')) try { tracker.observe(JSON.parse(one)) } catch { /* corrupt or empty line */ }
  return tracker.result()
}
// The answer of a plain full read: the agent's own warnings, and those that depend on the session's fallbacks.
function plainAnswer(stop: Stop, parentText: string) {
  const result = observed(readFileSync(stop.agent_transcript_path, 'utf8'))
  const warnings = modelWarnings(result, { name: `agent ${stop.agent_id}`, fallbacks: [...result.fallbacks, ...observed(parentText).fallbacks] })
  return warnings.length ? `${JSON.stringify({ systemMessage: warnings.join(' ') })}\n` : ''
}
const answerNow = (box: Box, stop: Stop) => plainAnswer(stop, readFileSync(box.parent, 'utf8'))

/** Every open of the parent, numbered from 1, may be refused. */
function parentOpens(box: Box, refuse: (count: number) => boolean): FilesystemDecorator {
  let count = 0
  return (files) => ({ ...files, openSync: (...args: Parameters<typeof files.openSync>) => {
    if (args[0] === box.parent && refuse(++count)) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' })
    return files.openSync(...args)
  } }) as typeof files
}

/** A clock that only reading moves: each chunk of a transcript costs ms. onChunk runs after each one; it may throw. */
function slowReads(ms: number, onChunk: (count: number, bytes: number) => void = () => {}) {
  let now = 0
  let count = 0
  const filesystem: FilesystemDecorator = (files) => ({ ...files, readSync: (...args: Parameters<typeof files.readSync>) => {
    const read = Reflect.apply(files.readSync, files, args) as number
    // The two windows that validate an entry are at most 4096 bytes each; a chunk asks for more.
    if (Number((args as unknown[])[3]) > 4096 && read > 0) { now += ms; onChunk(++count, read) }
    return read
  } }) as typeof files
  return { clock: () => now, filesystem }
}

describe('each agent is judged at its own stop', () => {
  it('an older call that overlaps a newer one judges its own agent, and so does the newer', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1) + share)
    const [first, second] = [agent(box, 'first', served('m1', older, 2)), agent(box, 'second', served('m1', sonnet, 5))]
    const expected = answerNow(box, first)
    let nested = ''
    const reads = slowReads(0, (count) => {
      // The agent is chunk 1, the parent chunk 2: the parent grows and the next agent stops right after it.
      if (count !== 2) return
      appendFileSync(box.parent, structured(opus, sonnet, 4))
      nested = runHook(box, second).stdout
    })
    expect(runHook(box, first, reads).stdout).toBe(expected)
    expect(expected).toContain('fallback target')
    expect(nested).toBe(answerNow(box, second))
    expect(nested).toContain('fallback target')
  })

  it('an agent without a time that stops before a fallback is never blamed for it later', () => {
    const box = sandbox()
    writeFileSync(box.parent, share)
    const early = agent(box, 'early', line({ type: 'assistant', message: { id: 'm1', model: older } }))
    expect(runHook(box, early).stdout).toBe('')
    appendFileSync(box.parent, structured(opus, older, 3))
    const next = agent(box, 'next', served('m1', opus, 4))
    expect([1, 2, 3].map(() => runHook(box, next).stdout)).toEqual(['', '', ''])
  })

  it('the last agent of a session is warned at its own stop', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1) + share)
    const last = agent(box, 'last', served('m1', older, 2))
    expect(answerNow(box, last)).toContain('fallback target')
    expect(runHook(box, last).stdout).toBe(answerNow(box, last))
  })
})

describe('a parent transcript that cannot be read', () => {
  it('a first open that fails does not give the answer of a part of the parent', () => {
    const box = sandbox()
    writeFileSync(box.parent, served('p1', older, 1, [item(opus, older)]) + share + structured(opus, older, 3) + filler(10))
    const stop = agent(box, 'a1', served('m1', older, 2))
    expect(answerNow(box, stop)).toBe('')
    expect(runHook(box, stop, { filesystem: parentOpens(box, (count) => count === 1) }).stdout).toBe('')
  })

  it('an outage during one call loses no warning of a later one', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1) + share)
    const during = agent(box, 'during', served('m1', older, 2) + served('m2', opus, 3))
    const own = plainAnswer(during, '')
    expect(own).toContain('model changed')
    expect(runHook(box, during, { filesystem: parentOpens(box, () => true) }).stdout).toBe(own)
    expect(existsSync(box.state) ? readdirSync(box.state) : []).toEqual([])
    const after = agent(box, 'after', served('m1', older, 4))
    expect([after, during].map((stop) => runHook(box, stop).stdout)).toEqual([after, during].map((stop) => answerNow(box, stop)))
  })

  it('a parent that can only be read in part judges no agent and saves nothing', () => {
    const box = sandbox()
    writeFileSync(box.parent, structured(opus, older, 1) + many(200, () => filler(2900)))
    const stop = agent(box, 'a1', served('m1', older, 2))
    let chunks = 0
    // Every second full chunk is refused; only the parent is long enough to have one.
    const reads = slowReads(0, (_count, bytes) => { if (bytes === CHUNK && ++chunks % 2 === 0) throw new Error('EIO') })
    expect(runHook(box, stop, reads)).toMatchObject({ stdout: '', status: 0, stats: { complete: false, written: false } })
    expect(chunks).toBeGreaterThan(1)
    expect(runHook(box, stop).stdout).toBe(answerNow(box, stop))
  })
})

describe('every line and every change counts', () => {
  it('a line whose type is written with escapes is read', () => {
    const box = sandbox()
    writeFileSync(box.parent, share + structured(opus, older, 1).replace('"system"', String.raw`"s\u0079stem"`) + share)
    const stop = agent(box, 'a1', served('m1', opus, 2) + served('m2', older, 3).replace('"assistant"', String.raw`"\u0061ssistant"`) + served('m3', sonnet, 4).replace('"type"', String.raw`"ty\u0070e"`))
    const expected = answerNow(box, stop)
    expect(expected).toContain('fallback target')
    expect(expected.match(/model changed/g)).toHaveLength(2)
    expect(runHook(box, stop).stdout).toBe(expected)
  })

  it('two changes of model with the same text are both said', () => {
    const box = sandbox()
    writeFileSync(box.parent, share)
    const stop = agent(box, 'a1', [opus, older, opus, older].map((model, i) => served(`m${i}`, model, 1)).join(''))
    expect(answerNow(box, stop).match(/model changed/g)).toHaveLength(3)
    expect(runHook(box, stop).stdout).toBe(answerNow(box, stop))
  })

  it('a fallback record too large to be saved does not hide a later one', () => {
    const box = sandbox()
    writeFileSync(box.parent, structured(opus, older, 1, { requestId: 'x'.repeat(4_200_000) }) + share)
    const stop = agent(box, 'a1', served('m1', older, 2))
    expect(runHook(box, stop)).toMatchObject({ stdout: answerNow(box, stop), stats: { written: false } })
    appendFileSync(box.parent, structured(opus, sonnet, 3))
    const later = agent(box, 'a2', served('m1', sonnet, 4))
    expect(answerNow(box, later)).toContain('fallback target')
    expect(runHook(box, later).stdout).toBe(answerNow(box, later))
  })
})

describe('a parent that does not only grow', () => {
  it('a parent that was cut and has grown again is read from the cut, not from the position saved before it', () => {
    const box = sandbox()
    const pad = '{}\n'.repeat(1400)
    const stop = agent(box, 'a1', served('m1', older, 2))
    // Rewritten in place, so the file keeps its identity; both validation windows only ever hold padding.
    const starts = [pad + structured(opus, sonnet, 1) + pad, pad, pad + structured(opus, older, 1) + pad].map((text) => {
      writeFileSync(box.parent, text)
      const { stdout, stats } = runHook(box, stop)
      expect(stdout).toBe(answerNow(box, stop))
      return stats!.start
    })
    expect(starts).toEqual([0, 0, pad.length])
    expect(answerNow(box, stop).match(/fallback target/g)).toHaveLength(1)
  })
})

const journalLines = (box: Box) => existsSync(box.journal)
  ? readdirSync(box.journal).flatMap((name) => readFileSync(join(box.journal, name), 'utf8').trim().split('\n').map((text) => JSON.parse(text) as Record<string, unknown>)) : []

describe('a call that runs out of time', () => {
  it('says nothing, keeps its position and leaves one journal line; later calls finish the read', () => {
    const box = sandbox()
    // About ten chunks, with one fallback in the middle.
    writeFileSync(box.parent, many(400, () => filler(2900)) + structured(opus, older, 1) + many(400, () => filler(2900)))
    const stop = agent(box, 'a1', served('m1', older, 2) + served('m2', opus, 3))
    const calls = [runHook(box, stop, slowReads(4000))]
    expect(calls[0]).toMatchObject({ stdout: '', status: 0, stats: { start: 0, complete: false, written: true } })
    expect(calls[0]!.stats!.committedEnd).toBeGreaterThan(CHUNK)
    expect(journalLines(box)).toMatchObject([{ guard: 'wt-model-fallback-hook.mjs', decision: 'silent', class: 'time-limit', agent: 'a1' }])
    while (!calls.at(-1)!.stats!.complete && calls.length < 12) {
      calls.push(runHook(box, stop, slowReads(4000)))
      expect(calls.at(-1)!.stats!.start).toBe(calls.at(-2)!.stats!.committedEnd)
    }
    expect(calls.map((call) => call.stdout)).toEqual([...calls.slice(1).map(() => ''), answerNow(box, stop)])
    expect(journalLines(box)).toHaveLength(calls.length - 1)
  })

  it('says nothing either when the transcript of the agent takes all the time', () => {
    const box = sandbox()
    writeFileSync(box.parent, structured(opus, older, 1))
    const stop = agent(box, 'a1', served('m1', older, 2) + many(800, () => filler(2900)))
    expect(runHook(box, stop, slowReads(4000))).toEqual({ stdout: '', status: 0, stats: undefined })
    expect(journalLines(box)).toMatchObject([{ class: 'time-limit', evidence: { transcript: 'agent' } }])
    expect(runHook(box, stop).stdout).toBe(answerNow(box, stop))
  })

  it('stops well before Claude Code would stop the hook', () => {
    const { TIME_LIMIT_MS } = runtime.load(library('model-fallback-notices')) as { TIME_LIMIT_MS: number }
    const timeouts = [...readFileSync(manifest, 'utf8').matchAll(/wt-model-fallback-hook\.mjs[^}]*"timeout": (\d+)/g)].map((match) => Number(match[1]))
    expect(timeouts).toHaveLength(2)
    for (const seconds of timeouts) expect(TIME_LIMIT_MS).toBeLessThanOrEqual(seconds * 1000 - 3000)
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
type Random = ReturnType<typeof seeded>
const MODELS = [opus, older, sonnet, 'claude-haiku-5']
const SPELLINGS: [string, string][] = [['"assistant"', String.raw`"\u0061ssistant"`], ['"type"', String.raw`"typ\u0065"`], ['"system"', String.raw`"syste\u006d"`]]
function maybeEscaped(random: Random, text: string) {
  const [plain, escaped] = SPELLINGS[random(12)] ?? ['', '']
  return text.replace(plain, escaped)
}

// A parent that changes model at random places. A change is written as Claude Code can: the assistant item,
// the structured record, or both, and then with a time that differs and other lines between them.
function parentLines(random: Random) {
  let model = MODELS[random(4)]!
  const lines: string[] = []
  for (let minute = 0; minute < 120; minute++) {
    lines.push(random(3) ? filler(random(900)) : served(`p${minute}`, model, minute, [{ type: 'text', text: `fallback ${'n'.repeat(random(300))}` }]))
    if (random(12)) continue
    const next = MODELS[random(4)]!
    const kind = random(3)
    if (kind !== 1) lines.push(served(`f${minute}`, next, minute, [item(model, next)]))
    if (kind === 2) lines.push(many(random(4), () => filler(random(900))))
    if (kind !== 0) lines.push(maybeEscaped(random, structured(model, next, minute + random(4))))
    model = next
  }
  return lines
}

const agentLines = (random: Random) => many(1 + random(3), (i) => {
  const text = maybeEscaped(random, served(`m${i}`, MODELS[random(4)]!, 10 + i * 40 + random(40)))
  return random(6) ? text : text.replace(/"timestamp":"[^"]*",/, '')
})

// One session: agents stop while the parent grows. Now and then a call has no time to read; it says nothing.
function session(seed: number, totals: { warned: number; late: number }) {
  const random = seeded(seed)
  const box = sandbox()
  const lines = parentLines(random)
  writeFileSync(box.parent, '')
  for (let call = 0; lines.length; call++) {
    appendFileSync(box.parent, lines.splice(0, 1 + random(20)).join(''))
    const stop = agent(box, `s${call}`, agentLines(random))
    const outOfTime = random(5) === 0
    const { stdout } = runHook(box, stop, outOfTime ? slowReads(20_000) : {})
    const expected = answerNow(box, stop)
    expect(stdout, `seed ${seed} call ${call}`).toBe(outOfTime ? '' : expected)
    if (outOfTime) totals.late++
    else if (expected) totals.warned++
  }
}

// position counts the observed records, and a line without the needle is never observed: only its order matters.
const facts = (fallbacks: Fallback[]) => fallbacks.map((event) => ({ ...event, position: 0 }))

// Exercise cache/scanner semantics without making thousands of native filesystem calls.
function memoryParent() {
  let text = ''
  const entries = new Map<string, string>()
  return {
    append: (more: string) => { text += more },
    text: () => text,
    io: {
      open: () => 1, close: () => {},
      fstat: () => ({ size: Buffer.byteLength(text), dev: 'fixture', ino: 'parent' }),
      read: (_fd: number, buffer: Buffer, offset: number, length: number, position: number) => Buffer.from(text).copy(buffer, offset, position, position + length),
    },
    files: {
      names: () => [...entries.keys()].map(file => file.slice(file.lastIndexOf('/') + 1)),
      read: (file: string) => { if (!entries.has(file)) throw new Error('missing entry'); return entries.get(file)! },
      writeAtomic: (file: string, value: string) => { entries.set(file, value) },
      remove: (file: string) => { entries.delete(file) },
      prune: () => {},
    },
  }
}

// One growing parent read by calls that each stop after a random number of small chunks.
function cutReads(seed: number, totals: { cut: number; complete: number }) {
  const random = seeded(seed)
  const parent = memoryParent()
  const lines = parentLines(random)
  let resumed = false
  while (lines.length) {
    parent.append(lines.splice(0, 1 + random(12)).join(''))
    let left = random(24)
    let stats: Stats | undefined
    const { fallbacks } = cachedTargets('/memory/parent.jsonl', { stateDir: '/memory/cache', env: {}, io: parent.io, files: parent.files, chunkSize: 100 + random(900), expired: () => left-- <= 0, onStats: (value) => { stats = value } })
    totals[stats!.complete ? 'complete' : 'cut']++
    resumed ||= stats!.hit
    if (stats!.complete) expect(facts(fallbacks), `seed ${seed}`).toEqual(facts(observed(parent.text()).fallbacks))
  }
  expect(resumed, `seed ${seed} must exercise cached continuation`).toBe(true)
}

describe('over random sessions', () => {
  it('the hook says what a plain full read says', () => {
    const totals = { warned: 0, late: 0 }
    for (let seed = 1; seed <= 12; seed++) session(seed, totals)
    // The sessions really met warnings and calls without time.
    expect(Math.min(totals.warned, totals.late)).toBeGreaterThan(10)
  })

  it('a parent read in random parts gives the fallbacks of a read in one', () => {
    const totals = { cut: 0, complete: 0 }
    for (let seed = 1; seed <= 60; seed++) cutReads(seed, totals)
    expect(Math.min(totals.cut, totals.complete)).toBeGreaterThan(100)
  })
})
