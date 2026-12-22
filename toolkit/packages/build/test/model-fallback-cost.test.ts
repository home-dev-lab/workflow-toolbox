// What one hook call costs on a large transcript, as counts: bytes read, bytes copied, lines parsed. Never a duration.
import { privateRuntime, runPrivateCli, type FilesystemDecorator } from './helpers/private-fs-cli.js'
// Namespace import: each private root is visibly an mkdtemp directory under os.tmpdir(), registered with the private runtime.
import * as privateFs from './helpers/private-fs-cli.js'
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const MIB = 1024 * 1024
const CHUNK = 256 * 1024
const WINDOWS = 2 * 4096
const from = 'claude-opus-5-5'
const to = 'claude-opus-4-8'

type Read = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number
type Io = { open: (file: string) => number; read: Read }
type Stats = { hit: boolean; start: number; end: number; committedEnd: number; complete: boolean; written: boolean }
type Result = { runs: object[]; fallbacks: { requestId: string }[]; unknown: boolean }
type Options = { stateDir: string; env: object; io?: Io; maxBytes?: number; onStats?: (stats: Stats) => void }
type Cache = { cachedTargets: (file: string, options: Options) => Result; entryPathFor: (dir: string, file: string) => string }
type Core = { analyseTranscript: (file: string, options?: object) => Result; createModelTracker: () => { observe: (record: unknown) => void; result: () => Result } }

const home = privateFs.mkdtempSync(join(tmpdir(), 'wt-fallback-cost-runtime-'))
const runtime = privateRuntime(home)
const load = (name: string) => runtime.load(fileURLToPath(new URL(`../../../../plugin/bin/lib/${name}.mjs`, import.meta.url)))
const { cachedTargets, entryPathFor } = load('model-fallback-cache') as Cache
const { analyseTranscript, createModelTracker } = load('model-fallback-core') as Core
const { transcriptIo } = load('host/model-fallback-cache-files') as { transcriptIo: Io }
const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-model-fallback-hook.mjs', import.meta.url))
const scratch: string[] = []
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
  return { stdout: run.stdout, parentBytes: bytes.get(parent) ?? 0, agentBytes: bytes.get(agent) ?? 0 }
}

function countingIo(onRead: (total: number) => void = () => {}) {
  const counts = { bytes: 0 }
  const io: Io = { ...transcriptIo, read(...args) { const count = transcriptIo.read(...args); counts.bytes += count; onRead(counts.bytes); return count } }
  return { io, counts }
}

function bounded(file: string, stateDir: string, maxBytes: number, onRead?: (total: number) => void) {
  const { io, counts } = countingIo(onRead)
  let stats: Stats | undefined
  const result = cachedTargets(file, { stateDir, env: {}, io, maxBytes, onStats: (value) => { stats = value } })
  return { result, stats: stats!, bytes: counts.bytes }
}

function converge(file: string, stateDir: string, maxBytes: number) {
  for (let calls = 1; calls <= 100; calls++) {
    const run = bounded(file, stateDir, maxBytes)
    if (run.stats.complete) return { ...run, calls }
  }
  throw new Error('100 bounded calls did not reach the end of the transcript')
}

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
    const { result } = bounded(parent, state, Infinity)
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
    expect(statSync(entryPathFor(box.state, box.parent)).size).toBeLessThan(MIB)
  })
})

describe('a stop of an agent that already stopped', () => {
  it('reads only the lines added since, and warns as a full read does', () => {
    const box = sandbox()
    writeLines(box.agent, 9000, (i) => i % 9 ? toolResult(1100) : assistant(`m${i}`, from))
    writeFileSync(box.parent, structured(1))
    stop(box)
    const before = statSync(box.agent).size
    appendFileSync(box.agent, assistant('late', to))
    const added = statSync(box.agent).size - before
    const again = stop(box)
    expect(again.stdout).toContain(`model changed ${from} -> ${to}`)
    expect(again.agentBytes).toBe(added + WINDOWS)
    rmSync(box.state, { recursive: true })
    expect(stop(box).stdout).toBe(again.stdout)
  })

  it('leaves no entry for a small agent transcript', () => {
    const box = sandbox()
    writeFileSync(box.agent, assistant('m1', to))
    writeFileSync(box.parent, structured(1))
    stop(box)
    expect(readdirSync(box.state)).toHaveLength(1)
  })
})

const parentOf = (file: string) => writeLines(file, 4000, (i) => i % 400 === 399 ? structured(i) : toolResult(1000))

describe('a parent larger than one call may read', () => {
  it('two calls at once with an empty cache each read one share, and the next calls continue to the full answer', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    let nested: ReturnType<typeof bounded> | undefined
    const first = bounded(parent, state, MIB, () => { if (!nested) { nested = {} as never; nested = bounded(parent, state, MIB) } })
    for (const run of [first, nested!]) {
      expect(run.bytes).toBeLessThanOrEqual(MIB + CHUNK)
      expect(run.stats).toMatchObject({ start: 0, complete: false })
    }
    const last = converge(parent, state, MIB)
    expect(last.stats.start).toBeGreaterThan(0)
    expect(last.calls).toBeLessThanOrEqual(4)
    expect(requestIds(last.result)).toEqual(oracle(parent))
  })

  it('a call that ends late does not take back the progress of the others', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    let started = false
    const late = bounded(parent, state, MIB, () => { if (!started) { started = true; converge(parent, state, MIB) } })
    expect(late.stats).toMatchObject({ complete: false, written: false })
    expect(bounded(parent, state, MIB).stats).toMatchObject({ hit: true, complete: true, start: statSync(parent).size })
  })

  it('a partial answer holds the first fallbacks of the full one, never another', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    const partial = requestIds(bounded(parent, state, MIB).result)
    expect(partial.length).toBeGreaterThan(0)
    expect(partial).toEqual(oracle(parent).slice(0, partial.length))
    expect(partial.length).toBeLessThan(oracle(parent).length)
  })
})

describe('the share of one call', () => {
  it('lets a call get past a line longer than it', () => {
    const { parent, state } = sandbox()
    writeFileSync(parent, toolResult(3 * MIB) + structured(1) + toolResult(2 * MIB) + structured(2))
    const last = converge(parent, state, MIB)
    expect(requestIds(last.result)).toEqual(['req-1', 'req-2'])
  })

  it('holds when nothing can be stored', () => {
    const { parent, root } = sandbox()
    parentOf(parent)
    const state = join(root, 'not-a-directory')
    writeFileSync(state, '')
    for (let call = 0; call < 2; call++) expect(bounded(parent, state, MIB).bytes).toBeLessThanOrEqual(MIB + CHUNK)
  })

  it('holds when a read fails and the plain scan answers', () => {
    const { parent, state } = sandbox()
    parentOf(parent)
    let failed = false
    const run = bounded(parent, state, MIB, () => { if (!failed) { failed = true; throw new Error('EIO') } })
    expect(run.stats).toMatchObject({ readError: true, written: false })
    expect(run.bytes).toBeLessThanOrEqual(MIB + 2 * CHUNK)
    expect(run.result.unknown).toBe(false)
  })
})
