// What one hook call costs on a large transcript, as counts: bytes read, bytes copied, lines parsed. Never a duration.
import { privateRuntime, type FilesystemDecorator } from './helpers/private-fs-cli.js'
// Namespace import: each private root is visibly an mkdtemp directory under os.tmpdir(), registered with the private runtime.
import { memoryHost } from './helpers/lot03-memory-host.js'
import { readFileSync as readSource } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const MIB = 1024 * 1024
const { files: privateFs, tmpdir } = memoryHost(1_797_120_000_000)
const { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } = privateFs
const sourceRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const moduleFiles = { ...privateFs, readFileSync: ((file: string, ...args: unknown[]) =>
  typeof file === 'string' && file.startsWith(sourceRoot) ? Reflect.apply(readSource, null, [file, ...args])
    : Reflect.apply(privateFs.readFileSync, privateFs, [file, ...args])) as typeof readFileSync }
const CHUNK = 256 * 1024
const WINDOWS = 2 * 4096
const from = 'claude-opus-5-5'
const to = 'claude-opus-4-8'

type Read = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number
type Io = { open: (file: string) => number; read: Read }
type Stats = { hit: boolean; start: number; end: number; committedEnd: number; complete: boolean; written: boolean; timedOut?: boolean; readError?: boolean }
type Result = { runs: object[]; fallbacks: { requestId: string }[]; unknown: boolean }
type Files = { writeAtomic: (file: string, text: string) => void; read: (file: string, limit: number) => string; remove: (file: string) => void }
type Options = { stateDir: string; env?: object; io?: Io; files?: Files; expired?: () => boolean; now?: () => number; onStats?: (stats: Stats) => void }
type Cache = { cachedTargets: (file: string, options: Options) => Result }
type Core = { analyseTranscript: (file: string, options?: object) => Result; createModelTracker: () => { observe: (record: unknown) => void; result: () => Result } }

const home = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-cost-runtime-'))
const runtime = privateRuntime(home, {}, '', [], () => moduleFiles)
const load = (name: string) => runtime.load(fileURLToPath(new URL(`../../../../plugin/bin/lib/${name}.mjs`, import.meta.url)))
const { cachedTargets } = load('model-fallback-cache') as Cache
const { analyseTranscript, createModelTracker } = load('model-fallback-core') as Core
const { cacheFiles, transcriptIo } = load('host/model-fallback-cache-files') as { cacheFiles: Files; transcriptIo: Io }
const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-model-fallback-hook.mjs', import.meta.url))
const scratch: string[] = []
const runPrivateCli = (_binary: string, args: string[], options: { input: string; filesystem: FilesystemDecorator; env: NodeJS.ProcessEnv; encoding: string }) =>
  privateRuntime(home, options.env, options.input, args, () => options.filesystem(moduleFiles)).execute(args[0]!)
afterAll(() => rmSync(home, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function sandbox() {
  const root = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-cost-'))
  scratch.push(root)
  mkdirSync(join(root, 'agents'))
  return { root, state: join(root, 'cache'), parent: join(root, 'parent.jsonl'), agent: join(root, 'agents', 'agent-a1.jsonl') }
}

const text = (record: object) => `${JSON.stringify(record)}\n`
const assistant = (id: string, model: string, content: unknown = []) => text({ type: 'assistant', timestamp: '2026-10-01T00:00:00Z', message: { id, model, content } })
const structured = (i: number) => text({ type: 'system', subtype: 'model_refusal_fallback', originalModel: from, fallbackModel: to, requestId: `req-${i}`, timestamp: '2026-10-01T00:00:00Z' })
const toolResult = (size: number) => text({ type: 'user', message: { content: `fallback ${'n'.repeat(size)}` } })

function writeLines(file: string, count: number, line: (i: number) => string) {
  const fd = openSync(file, 'w')
  try {
    for (let i = 0; i < count; i += 1000) {
      let block = ''
      for (let k = i; k < Math.min(count, i + 1000); k++) block += line(k)
      writeSync(fd, block)
    }
  } finally { closeSync(fd) }
}

// The answer with no cache, no scanner and no line refused: every line parsed and observed.
function oracle(file: string) {
  const tracker = createModelTracker()
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.includes('fallback')) tracker.observe(JSON.parse(line))
  return tracker.result().fallbacks.map((event) => event.requestId)
}
const requestIds = (result: Result) => result.fallbacks.map((event) => event.requestId)

// Runs the real hook entry and counts the bytes it reads from each file through a descriptor.
function stop({ root, state, parent, agent }: ReturnType<typeof sandbox>) {
  const names = new Map<number, string>()
  const bytes = new Map<string, number>()
  const filesystem: FilesystemDecorator = (files) => ({
    ...files,
    openSync: (...args: Parameters<typeof openSync>) => { const fd = files.openSync(...args); names.set(fd, String(args[0])); return fd },
    readSync: (...args: Parameters<Read>) => {
      const count = files.readSync(...args)
      const name = names.get(args[0])!
      bytes.set(name, (bytes.get(name) ?? 0) + count)
      return count
    },
  }) as typeof files
  const input = JSON.stringify({ hook_event_name: 'SubagentStop', transcript_path: parent, agent_transcript_path: agent, agent_id: 'a1' })
  const run = runPrivateCli('node', [hook], { encoding: 'utf8', input, filesystem, env: { HOME: root, WT_MODEL_FALLBACK_CACHE_DIR: state } })
  return { stdout: run.stdout, parentBytes: bytes.get(parent) ?? 0 }
}

// One call that runs out of time after `reads` reads of the transcript. onRead runs after each of them.
function timed(file: string, stateDir: string, reads: number, { onRead = () => {}, ...options }: Partial<Options> & { onRead?: () => void } = {}) {
  let count = 0
  let bytes = 0
  const io: Io = { ...transcriptIo, read(...args) { const got = transcriptIo.read(...args); count++; bytes += got; onRead(); return got } }
  let stats: Stats | undefined
  const result = cachedTargets(file, { stateDir, env: {}, io, expired: () => count >= reads, onStats: (value) => { stats = value }, ...options })
  return { result, stats: stats!, bytes }
}
const unlimited = (file: string, stateDir: string) => timed(file, stateDir, Infinity)

describe('one line of a transcript', () => {
  it('copies a 20 MB line a fixed number of times, whatever the number of chunks it spans', () => {
    const { agent } = sandbox()
    const size = 20 * MIB
    writeFileSync(agent, assistant('m1', to, [{ type: 'text', text: 'n'.repeat(size) }]))
    let copied = 0
    const concat = Buffer.concat.bind(Buffer)
    vi.spyOn(Buffer, 'concat').mockImplementation((list, length) => { const joined = concat(list, length); copied += joined.length; return joined })
    const result = analyseTranscript(agent, { chunkSize: CHUNK })
    expect(result.runs).toMatchObject([{ model: to, calls: 1 }])
    expect(copied).toBeLessThan(2 * size)
  })

  it('parses only the record types the tracker reads', () => {
    const { parent, state } = sandbox()
    writeLines(parent, 200, (i) => i === 100 ? structured(i) : toolResult(2000))
    const parse = vi.spyOn(JSON, 'parse')
    const { result } = unlimited(parent, state)
    const lines = parse.mock.calls.filter(([source]) => String(source).startsWith('{"type"'))
    expect(requestIds(result)).toEqual(['req-100'])
    expect(lines).toHaveLength(1)
  })

  it('still reads a record whose type is spaced or whose key order differs', () => {
    const { agent } = sandbox()
    writeFileSync(agent, `{"message": {"id": "m1", "type": "message", "model": "${to}"}, "type" :\t"assistant"}\r\n{"type":"user","text":"\\"assistant\\""}\n`)
    expect(analyseTranscript(agent).runs).toMatchObject([{ model: to, calls: 1 }])
  })
})

describe('a stop with a large parent', () => {
  it('stores what it learned of a 100 MB parent with 150,000 messages, so the next stop reads two windows', () => {
    const box = sandbox()
    const pad = 'n'.repeat(560)
    writeLines(box.parent, 150_000, (i) => i === 9 ? structured(9) : assistant(`msg_${String(i).padStart(26, '0')}`, from, [{ type: 'text', text: `fallback ${pad}` }]))
    writeFileSync(box.agent, assistant('m1', to))
    expect(statSync(box.parent).size).toBeGreaterThan(100 * MIB)
    const first = stop(box)
    expect(first.stdout).toContain('fallback target')
    const second = stop(box)
    expect(second.stdout).toBe(first.stdout)
    expect(second.parentBytes).toBe(WINDOWS)
    const entries = readdirSync(box.state)
    expect(entries).toHaveLength(1)
    expect(statSync(join(box.state, entries[0]!)).size).toBeLessThan(MIB)
  })
})

// About 4 MiB: sixteen reads.
const parentOf = (file: string) => writeLines(file, 4000, (i) => i % 400 === 399 ? structured(i) : toolResult(1000))

describe('a parent that takes longer than one call', () => {
  it('is read once: each call starts where the last one stopped', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    const runs = [timed(parent, state, 5)]
    // Two of the reads of a later call are the windows that validate its entry.
    while (!runs.at(-1)!.stats.complete && runs.length < 10) runs.push(timed(parent, state, 7))
    expect(runs.length).toBeGreaterThan(2)
    expect(runs.slice(0, -1).every((run) => run.stats.timedOut && run.stats.written)).toBe(true)
    expect(runs.slice(1).map((run) => run.stats.start)).toEqual(runs.slice(0, -1).map((run) => run.stats.committedEnd))
    expect(requestIds(runs.at(-1)!.result)).toEqual(oracle(parent))
    const total = runs.reduce((sum, run) => sum + run.bytes, 0)
    expect(total).toBeLessThan(statSync(parent).size + runs.length * (WINDOWS + 1100))
  })

  it('an older position saved last does not replace a newer one', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    // The other call runs whole between the moment this one decides to save and the moment it does.
    const files = { ...cacheFiles, writeAtomic(file: string, text: string) { unlimited(parent, state); cacheFiles.writeAtomic(file, text) } }
    expect(timed(parent, state, 3, { files }).stats).toMatchObject({ complete: false, timedOut: true })
    expect(unlimited(parent, state).stats).toMatchObject({ hit: true, complete: true, start: statSync(parent).size })
    expect(readdirSync(state).length).toBeLessThanOrEqual(2)
  })

  it('an entry replaced by a newer one while it is looked for is followed to the newer one', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    timed(parent, state, 5)
    let raced = false
    const files = { ...cacheFiles, read(file: string, limit: number) {
      if (!raced) { raced = true; unlimited(parent, state) }
      return cacheFiles.read(file, limit)
    } }
    expect(timed(parent, state, Infinity, { files }).stats).toMatchObject({ hit: true, start: statSync(parent).size })
  })
})

describe('positions that change while they are looked for', () => {
  // A call that was killed before it cleaned up left a lower position. Each time the reader is about to open the
  // newest one, another call saves further on and removes it, but has not removed the lower one yet.
  it.each([[1, 'newest'], [2, 'newest'], [3, 'lower']])('with a lower position left behind and %i replaced while they are looked for, starts at the %s', (races, expected) => {
    const { parent, state } = sandbox()
    writeFileSync(parent, toolResult(4200))
    const lower = unlimited(parent, state).stats.committedEnd
    const [left] = readdirSync(state)
    const busy = { ...cacheFiles, remove: (file: string) => { if (!file.endsWith(left!)) cacheFiles.remove(file) } }
    const advanceOther = () => { appendFileSync(parent, toolResult(4200)); timed(parent, state, Infinity, { files: busy }) }
    advanceOther()
    expect(readdirSync(state)).toHaveLength(2)
    let raced = 0
    const files = { ...busy, read(file: string, limit: number) {
      if (raced < races) { raced++; advanceOther() }
      return cacheFiles.read(file, limit)
    } }
    const { stats } = timed(parent, state, Infinity, { files })
    expect(raced).toBe(races)
    expect(stats).toMatchObject({ hit: true, start: expected === 'newest' ? statSync(parent).size : lower })
  })
})

describe('the number of saved positions', () => {
  it('stays at one per transcript, however often the transcript grows and however often a call is cut', () => {
    const { parent, state } = sandbox()
    writeFileSync(parent, '')
    let saved = 0
    // A cut call: the two windows that validate the position, then one chunk of the 580 KB added.
    for (let call = 0; call < 30; call++) {
      appendFileSync(parent, Array.from({ length: 200 }, () => toolResult(2900)).join(''))
      if (timed(parent, state, call % 3 ? Infinity : 3).stats.written) saved++
      expect(readdirSync(state), `call ${call}`).toHaveLength(1)
    }
    expect(saved).toBe(30)
  })

  it('returns to one after calls that saved late', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    // Four calls that each read a little further all save after a complete one.
    const late = (reads: number): Files => ({ ...cacheFiles, writeAtomic(file, text) {
      if (reads < 5) timed(parent, state, reads + 1, { files: late(reads + 1) })
      else unlimited(parent, state)
      cacheFiles.writeAtomic(file, text)
    } })
    timed(parent, state, 2, { files: late(2) })
    expect(readdirSync(state).length).toBeLessThanOrEqual(5)
    appendFileSync(parent, toolResult(100))
    unlimited(parent, state)
    expect(readdirSync(state)).toHaveLength(1)
  })

  it('drops the positions of other transcripts after 14 days', () => {
    const { root, parent, state } = sandbox()
    writeFileSync(parent, toolResult(100))
    unlimited(parent, state)
    const [old] = readdirSync(state)
    const other = join(root, 'other.jsonl')
    writeFileSync(other, toolResult(100))
    timed(other, state, Infinity, { now: () => 1_797_120_000_000 + 15 * 24 * 60 * 60 * 1000 })
    expect(readdirSync(state)).toHaveLength(1)
    expect(readdirSync(state)).not.toContain(old)
  })
})

describe('the time limit of one call', () => {
  it('holds when nothing can be saved', () => {
    const { parent, root } = sandbox()
    parentOf(parent)
    const state = join(root, 'not-a-directory')
    writeFileSync(state, '')
    for (let call = 0; call < 2; call++) {
      const run = timed(parent, state, 4)
      expect(run.stats).toMatchObject({ start: 0, complete: false, timedOut: true, written: false })
      expect(run.bytes).toBe(4 * CHUNK)
    }
  })

  it('holds when a read fails and the plain scan answers', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    let failed = false
    const run = timed(parent, state, 4, { onRead: () => { if (!failed) { failed = true; throw new Error('EIO') } } })
    expect(run.stats).toMatchObject({ readError: true, complete: false, timedOut: true, written: false })
    expect(run.bytes).toBe(4 * CHUNK)
  })
})

it('a malformed record costs that record, never the saved position', () => {
  const { parent, state } = sandbox()
  const bad = [[null], { find: 1 }, [null, { type: 'fallback' }]].map((content, i) => text({ type: 'assistant', note: 'fallback', message: { id: `bad${i}`, model: from, content } })).join('')
  writeFileSync(parent, toolResult(10) + bad + structured(1))
  const run = unlimited(parent, state)
  expect(run.stats).toMatchObject({ complete: true, written: true, start: 0 })
  expect(requestIds(run.result)).toEqual(['req-1'])
  expect(unlimited(parent, state)).toMatchObject({ bytes: Math.min(WINDOWS, 2 * statSync(parent).size), stats: { hit: true, written: false } })
})
