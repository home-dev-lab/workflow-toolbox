import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { privateJournal } from './helpers/private-journal.js'
// Every path below belongs to privateJournal's per-case mkdtemp; clocks and host inputs stay isolated.
let current: ReturnType<typeof privateJournal>
const journal = new Proxy({} as ReturnType<typeof privateJournal>['api'], { get: (_target, key) => current.api[key] })
const files = new Proxy({} as ReturnType<typeof privateJournal>['files'], { get: (_target, key) => Reflect.get(current.files, key) })
const io = new Proxy({} as ReturnType<typeof privateJournal>['io'], {
  get: (_target, key) => current.io[key],
  set: (_target, key, value) => { current.io[key] = value; return true },
  defineProperty: (_target, key, descriptor) => Reflect.defineProperty(current.io, key, descriptor),
  getOwnPropertyDescriptor: (_target, key) => ({ configurable: true, enumerable: true, writable: true, value: current.io[key] }),
})
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { parsePushCommand } from '../../../../plugin/bin/lib/git-push.mjs'
const roots: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) files.rmSync(root, { recursive: true, force: true }) })
function fixture(profile = 'profile') {
  const f = privateJournal(); current = f
  const { root, project, env } = f
  roots.push(root)
  env.CLAUDE_CONFIG_DIR = join(root, profile)
  return { root, project, env, runtime: f.runtime, ctx: journal.resolveJournal({}, env) }
}
function act(text = 'Committed the change', extra = {}) { return { kind: 'commit', subject: 'feature', text, link: 'repo@abc', src: 'call', rec: 'git', actor: 'main', ...extra } }
function day(ctx: { store: string }, date = '2026-06-02') { return join(ctx.store, 'days', `${date}.ndjson`) }
function lines(ctx: { store: string }, date = '2026-06-02') { return files.readFileSync(day(ctx, date), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) }

function registerPathTests() {
  it('does not interpret a push argument to another git subcommand as a push act', () => {
    const f = fixture()
    expect(parsePushCommand('git log push', f.project, () => null)).toEqual([])
    expect(parsePushCommand("git -C 'space\\folder' push origin feature", f.project, () => null)[0].repo).toBe(join(f.project, 'space\\folder'))
  })
  it('separates configuration profiles, including their genesis and reader', () => {
    const f = fixture()
    const other = journal.resolveJournal({}, { ...f.env, CLAUDE_CONFIG_DIR: join(f.root, 'other') })
    expect(other.store).not.toBe(f.ctx.store)
    expect(journal.appendJournal(f.ctx, act('First profile')).outcome).toBe('recorded')
    expect(journal.appendJournal(other, act('Other profile')).outcome).toBe('recorded')
    expect(lines(f.ctx)[0].prev).toBe('0'.repeat(64))
    expect(lines(other)[0].prev).toBe('0'.repeat(64))
    expect(JSON.stringify(journal.verifyJournal(f.ctx).lines)).not.toContain('Other profile')
  })
  it('uses the project root rather than a drifting cwd and ignores plugin data paths', () => {
    const f = fixture()
    expect(f.ctx.store).not.toBe(f.env.WT_WORK_JOURNAL_DIR)
    expect(journal.resolveJournal({ cwd: join(f.project, 'sub') }, { ...f.env, CLAUDE_PLUGIN_DATA: join(f.root, 'plugin') }).store).toBe(f.ctx.store)
  })
  it.each(['WT_WORK_JOURNAL_DIR', 'WT_WORK_JOURNAL_ARCHIVE_DIR'])('refuses %s inside a git work tree before writing', (key) => {
    const f = fixture()
    files.mkdirSync(join(f.project, '.git'))
    expect(() => journal.resolveJournal({}, { ...f.env, [key]: join(f.project, 'journal') })).toThrow(/inside a repository/)
    expect(files.existsSync(join(f.project, 'journal'))).toBe(false)
  })
  it('hashes prev plus canonical JSON, independent of property insertion order', () => {
    const value = { v: 1, prev: 'a'.repeat(64), text: 'one' }
    expect(journal.hashLine(value)).toBe('2b63a131010472198c34b6e1d239d2ee5eb29841d5c46635b7357dbc0882efcf')
    expect(journal.hashLine(value)).toBe(journal.hashLine({ text: 'one', prev: value.prev, v: 1 }))
  })
}
function registerDateTests() {
  it('links across day files and mirrors exact bytes', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    const tomorrow = journal.resolveJournal({}, { ...f.env, WT_WORK_JOURNAL_NOW: '2026-06-03T12:00:00Z' })
    journal.appendJournal(tomorrow, act('Next day'))
    expect(lines(tomorrow, '2026-06-03')[0].prev).toBe(lines(f.ctx)[0].hash)
    expect(files.readFileSync(join(f.ctx.archive, 'days', '2026-06-02.ndjson'), 'utf8')).toBe(files.readFileSync(day(f.ctx), 'utf8'))
    expect(journal.verifyJournal(tomorrow).ok).toBe(true)
  })
  it('appends late acts today and never grows a closed day after a clock rollback', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act('Late', { at: '2026-05-01T12:00:00Z' }))
    expect(files.existsSync(day(f.ctx, '2026-05-01'))).toBe(false)
    expect(lines(f.ctx)[0].at).toBe('2026-05-01T12:00:00Z')
    const before = files.readFileSync(day(f.ctx), 'utf8')
    const tomorrow = journal.resolveJournal({}, { ...f.env, WT_WORK_JOURNAL_NOW: '2026-06-03T12:00:00Z' })
    journal.appendJournal(tomorrow, act())
    journal.appendJournal(f.ctx, act('Clock rolled back'))
    expect(files.readFileSync(day(f.ctx), 'utf8')).toBe(before)
    expect(lines(tomorrow, '2026-06-03')).toHaveLength(2)
    expect(journal.digestJournal(f.ctx)).toContain('Clock rolled back')
  })
  it('uses the append date when midnight passes after resolving the context', () => {
    const f = fixture()
    f.runtime.setTime(Date.UTC(2026, 5, 2, 23, 59, 59))
    const ctx = journal.resolveJournal({}, { ...f.env, WT_WORK_JOURNAL_NOW: '' })
    f.runtime.setTime(Date.UTC(2026, 5, 3, 0, 0, 1))
    journal.appendJournal(ctx, act('After midnight'))
    expect(files.existsSync(day(ctx, '2026-06-03'))).toBe(true)
    expect(files.existsSync(day(ctx, '2026-06-02'))).toBe(false)
  })
}
function registerPendingTests() {
  it('queues a stable act while a live lock is held and never reclaims by age', () => {
    const f = fixture()
    files.mkdirSync(join(f.ctx.store, 'lock'), { recursive: true })
    files.writeFileSync(join(f.ctx.store, 'lock', 'owner.json'), JSON.stringify({ pid: 42, ts: '2000-01-01', nonce: 'held' }))
    const result = journal.appendJournal(f.ctx, act('Busy', { id: '1234567890abcdef' }), { waitMs: 0 })
    expect(result.outcome).toBe('failed:busy')
    expect(files.existsSync(day(f.ctx))).toBe(false)
    const pending = files.readdirSync(join(f.ctx.store, 'pending'))
    expect(pending).toHaveLength(1)
    expect(files.readFileSync(join(f.ctx.store, 'pending', pending[0]!), 'utf8')).toContain('1234567890abcdef')
    files.rmSync(join(f.ctx.store, 'lock'), { recursive: true })
    journal.appendJournal(f.ctx, act('After lock'))
    expect(lines(f.ctx).map((line) => line.text)).toEqual(['Busy', 'After lock'])
  })
  it('replays a crash-left pending id only once', () => {
    const f = fixture()
    const id = '1234567890abcdef'
    const value = act('Once', { id })
    journal.appendJournal(f.ctx, value)
    files.writeFileSync(join(f.ctx.store, 'pending', 'replay.json'), JSON.stringify({ ...value, queuedAt: 1780401600000 }))
    journal.appendJournal(f.ctx, act('Later'))
    expect(lines(f.ctx).filter((line) => line.id === id)).toHaveLength(1)
    expect(files.readdirSync(join(f.ctx.store, 'pending'))).toHaveLength(0)
  })
}
function registerCorruptionTests() {
  it.each(['edit', 'tail', 'head', 'archive-only', 'mirror'])('detects %s corruption', (damage) => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    journal.appendJournal(f.ctx, act('Second'))
    if (damage === 'edit') files.writeFileSync(day(f.ctx), files.readFileSync(day(f.ctx), 'utf8').replace('Second', 'Forged'))
    if (damage === 'tail') files.writeFileSync(day(f.ctx), `${JSON.stringify(lines(f.ctx)[0])}\n`)
    if (damage === 'head') files.writeFileSync(join(f.ctx.store, 'head.json'), '{}')
    if (damage === 'archive-only') files.rmSync(day(f.ctx))
    if (damage === 'mirror') files.writeFileSync(join(f.ctx.archive, 'days', '2026-06-02.ndjson'), '')
    expect(journal.verifyJournal(f.ctx).ok).toBe(false)
  })
  it('quarantines a torn newest tail and rebuilds a lagging head before replay', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    const firstHead = files.readFileSync(join(f.ctx.store, 'head.json'), 'utf8')
    journal.appendJournal(f.ctx, act('Second'))
    files.writeFileSync(join(f.ctx.store, 'head.json'), firstHead)
    files.appendFileSync(day(f.ctx), '{"torn":')
    expect(journal.appendJournal(f.ctx, act('Third')).outcome).toBe('recorded')
    expect(lines(f.ctx)).toHaveLength(3)
    expect(files.readdirSync(join(f.ctx.store, 'torn'))).toHaveLength(1)
    expect(journal.verifyJournal(f.ctx).ok).toBe(true)
  })
  it('blocks append when the head is ahead of the live ledger', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    journal.appendJournal(f.ctx, act('Second'))
    files.writeFileSync(day(f.ctx), `${JSON.stringify(lines(f.ctx)[0])}\n`)
    expect(journal.appendJournal(f.ctx, act('Must wait')).outcome).toMatch(/^failed:/)
    expect(lines(f.ctx)).toHaveLength(1)
  })
}
function registerRecoveryTests() {
  it('detects mirrored tail deletion even when inventories and surviving chains agree', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    journal.appendJournal(f.ctx, act('Second'))
    const surviving = `${JSON.stringify(lines(f.ctx)[0])}\n`
    files.writeFileSync(day(f.ctx), surviving)
    files.writeFileSync(join(f.ctx.archive, 'days', '2026-06-02.ndjson'), surviving)
    expect(journal.verifyJournal(f.ctx).ok).toBe(false)
  })
  it('requires mirror durability for a recorded acknowledgment', () => {
    const f = fixture()
    const append = io.append
    vi.spyOn(io, 'append').mockImplementation((file: string, data: string) => {
      if (file.startsWith(f.ctx.archive)) throw new Error('mirror unavailable')
      append(file, data)
    })
    expect(journal.appendJournal(f.ctx, act()).outcome).toBe('failed:mirror')
    expect(lines(f.ctx)).toHaveLength(1)
    expect(files.readdirSync(join(f.ctx.store, 'pending'))).toHaveLength(1)
  })
  it('restores a lost newest day from a verified archive and records the restoration', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    files.rmSync(day(f.ctx))
    journal.restoreJournal(f.ctx, '2026-06-02')
    expect(journal.verifyJournal(f.ctx).ok).toBe(true)
    expect(lines(f.ctx).map((line: { kind: string }) => line.kind)).toEqual(['commit', 'restored'])
  })
}
function registerDigestTests() {
  it('bounds a worked-day digest to twelve subjects without an empty yesterday', () => {
    const f = fixture()
    for (let i = 0; i < 23; i++) journal.appendJournal(f.ctx, act(`Change ${i}`, { subject: `topic-${i}` }))
    const digest = journal.digestJournal(f.ctx)
    expect(digest).not.toContain('Work journal 2026-06-01')
    expect(digest).toContain('2026-06-02')
    expect(digest).toContain('+11 more subjects — show --date 2026-06-02')
    expect(digest.split('\n').filter((line: string) => line.includes(' acts ('))).toHaveLength(12)
  })
  it('details the last worked day under its own date after quiet calendar days', () => {
    const f = fixture()
    journal.appendJournal(f.ctx, act())
    const later = journal.resolveJournal({}, { ...f.env, WT_WORK_JOURNAL_NOW: '2026-06-10T12:00:00Z' })
    const digest = journal.digestJournal(later)
    expect(digest).toContain('Work journal 2026-06-02\nfeature — 1 acts')
    expect(digest).not.toContain('Work journal 2026-06-09')
  })
}
describe('work journal durable chain', () => {
  registerPathTests()
  registerDateTests()
  registerPendingTests()
  registerCorruptionTests()
  registerRecoveryTests()
  registerDigestTests()
})

it.each([undefined, ''])('uses the advancing isolated clock when the time override is %s', (override) => {
  const f = fixture()
  const env = { ...f.env, WT_WORK_JOURNAL_NOW: override }
  const ctx = journal.resolveJournal({}, env)
  expect(ctx.now.toISOString()).toBe('2026-06-02T12:00:00.001Z')
  expect(ctx.now.toISOString()).toBe('2026-06-02T12:00:00.002Z')
})
