import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { privateJournal as journalFixture } from './helpers/private-journal.js'

let current: ReturnType<typeof journalFixture>
const api = new Proxy({} as ReturnType<typeof journalFixture>['api'], { get: (_target, key) => current.api[key] })
const commands = new Proxy({} as ReturnType<typeof journalFixture>['commands'], { get: (_target, key) => current.commands[key] })
// The fixture owns the real filesystem adapter and every application path passed to it.
const files = new Proxy({} as ReturnType<typeof journalFixture>['files'], { get: (_target, key) => Reflect.get(current.files, key) })
const fixtures: ReturnType<typeof journalFixture>[] = []
afterEach(() => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) f.cleanup() })
function fixture() { const f = journalFixture(); current = f; fixtures.push(f); return f }
function ctx(f: ReturnType<typeof fixture>) { return api.resolveJournal({}, f.env) }
function taskFile(f: ReturnType<typeof fixture>, text = '# Work\n\n## 2026-05-01\nCompleted the initial change\n') {
  files.mkdirSync(join(f.project, '.claude'), { recursive: true })
  const file = join(f.project, '.claude', 'progress.md')
  files.writeFileSync(file, text)
  return file
}

it('leaves stdin, status and both output streams untouched on an in-process import', () => {
  const f = fixture()
  const read = vi.spyOn(f.io, 'read')
  f.runtime.load(join(import.meta.dirname, '../../../../plugin/bin/wt-work-journal.mjs'))
  expect(f.runtime.output).toEqual({ status: 0, stdout: '', stderr: '' })
  expect(read).not.toHaveBeenCalled()
})

describe('work journal CLI and retirement', () => {
  it('can import the CLI without consuming stdin or printing a usage message', () => {
    const f = fixture()
    f.runtime.load(join(import.meta.dirname, '../../../../plugin/bin/wt-work-journal.mjs'))
    const result = f.runtime.output
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })
  it('refuses every command outside a Claude Code process', () => {
    const f = fixture()
    expect(f.cli(['digest'], '', { CLAUDECODE: '' }).status).toBe(2)
  })
  it('stores full unsynced detail before the index line, lists it, and resolves by hash', () => {
    const f = fixture()
    expect(f.cli(['unsynced', 'Board unavailable'], 'Full task narrative\n').status).toBe(0)
    const lines = api.verifyJournal(ctx(f)).lines
    expect(lines).toHaveLength(1)
    expect(lines[0].kind).toBe('unsynced')
    expect(f.cli(['unsynced', '--list']).stdout).toContain('Full task narrative')
    expect(f.cli(['resolve', lines[0].hash]).status).toBe(0)
    expect(f.cli(['unsynced', '--list']).stdout).not.toContain('Full task narrative')
  })
  it('refuses an empty unsynced detail without creating a line', () => {
    const f = fixture()
    expect(f.cli(['unsynced', 'Missing detail'], '').status).toBe(1)
    expect(api.verifyJournal(ctx(f)).lines).toHaveLength(0)
  })
})

describe('work journal retirement archives', () => {
  it('archives before onboarding without a board and never empties in archive-only mode', () => {
    const f = fixture(); const file = taskFile(f); const original = files.readFileSync(file, 'utf8')
    expect(f.cli(['retire-progress', '--archive-only']).status).toBe(0)
    expect(files.readFileSync(file, 'utf8')).toBe(original)
    const retired = join(ctx(f).archive, 'retired')
    expect(files.readFileSync(join(retired, files.readdirSync(retired)[0]!), 'utf8')).toBe(original)
    expect(api.verifyJournal(ctx(f)).lines.map((line: { kind: string }) => line.kind)).toEqual(['history', 'retired-progress'])
  })
  it('requires a parsed board pointer, not mere file existence', () => {
    const f = fixture(); const file = taskFile(f)
    files.writeFileSync(join(f.project, '.claude', 'planka.json'), '{}')
    expect(f.cli(['retire-progress']).status).toBe(1)
    expect(files.readFileSync(file, 'utf8')).toContain('Completed')
  })
  it('empties only after verified archive and chained retirement, idempotently by sha', () => {
    const f = fixture(); const file = taskFile(f); f.board()
    expect(f.cli(['retire-progress', '--archive-only']).status).toBe(0)
    expect(f.cli(['retire-progress']).status).toBe(0)
    expect(files.readFileSync(file, 'utf8')).toBe('')
    expect(api.verifyJournal(ctx(f)).lines).toHaveLength(2)
    expect(f.cli(['retire-progress']).status).toBe(0)
    expect(api.verifyJournal(ctx(f)).lines).toHaveLength(2)
  })
})

describe('work journal retirement failures', () => {
  it('refuses an archive copy that no longer hashes to the original', () => {
    const f = fixture(); const file = taskFile(f); f.board()
    f.cli(['retire-progress', '--archive-only'])
    const retired = join(ctx(f).archive, 'retired')
    files.writeFileSync(join(retired, files.readdirSync(retired)[0]!), 'Corrupted')
    expect(f.cli(['retire-progress']).status).toBe(1)
    expect(files.readFileSync(file, 'utf8')).toContain('Completed')
  })
  it('never empties when history could only go to pending', () => {
    const f = fixture(); const file = taskFile(f); f.board()
    files.mkdirSync(join(ctx(f).store, 'lock'), { recursive: true })
    expect(f.cli(['retire-progress']).status).toBe(1)
    expect(files.readFileSync(file, 'utf8')).toContain('Completed')
  })
})

describe('work journal retirement races and board setup', () => {
  it('sha-checks the atomically renamed source and preserves a concurrent edit', () => {
    const f = fixture(); const file = taskFile(f); f.board()
    expect(() => commands.retireProgress(ctx(f), { beforeSwap: () => files.writeFileSync(file, 'Concurrent edit') })).toThrow(/changed/)
    expect(files.readFileSync(file, 'utf8')).toBe('Concurrent edit')
  })
  it('keeps both originals if a writer recreates the task file during the swap', () => {
    const f = fixture(); const file = taskFile(f); f.board()
    expect(() => commands.retireProgress(ctx(f), { afterSwap: () => files.writeFileSync(file, 'Writer recreation') })).toThrow(/both paths/)
    expect(files.readFileSync(file, 'utf8')).toBe('Writer recreation')
    expect(files.readdirSync(join(f.project, '.claude')).some((name) => name.includes('.retiring-'))).toBe(true)
  })
  it('resolves the Done list with an injected board client, outside hooks', async () => {
    const f = fixture(); f.board()
    await commands.setupBoard(ctx(f), { listIdOf: async (name: string) => name === 'Done' ? 'done-id' : null })
    expect(JSON.parse(files.readFileSync(join(ctx(f).store, 'board.json'), 'utf8')).doneId).toBe('done-id')
  })
})

describe('work journal closed-day exports', () => {
  it('exports only closed days, refuses live corruption and refuses an inside-repo destination', () => {
    const f = fixture()
    expect(f.cli(['unsynced', 'Earlier'], 'detail', { WT_WORK_JOURNAL_NOW: '2026-06-01T12:00:00Z' }).status).toBe(0)
    expect(f.cli(['unsynced', 'Today'], 'detail today').status).toBe(0)
    const destination = join(f.root, 'snapshot')
    expect(f.cli(['export-closed', '--to', destination]).status).toBe(0)
    expect(files.readdirSync(destination)).toEqual(['2026-06-01.ndjson'])
    expect(f.cli(['export-closed', '--to', join(f.project, 'snapshot')]).status).toBe(1)
    expect(files.existsSync(join(f.project, 'snapshot'))).toBe(false)
    const quiet = fixture()
    expect(quiet.cli(['unsynced', 'Yesterday'], 'full detail', { WT_WORK_JOURNAL_NOW: '2026-06-01T12:00:00Z' }).status).toBe(0)
    const closedDay = join(ctx(quiet).store, 'days', '2026-06-01.ndjson')
    const before = files.readFileSync(closedDay, 'utf8')
    expect(quiet.cli(['export-closed', '--to', join(quiet.root, 'snapshot')]).status).toBe(0)
    expect(quiet.cli(['unsynced', 'Clock moved back'], 'later detail', { WT_WORK_JOURNAL_NOW: '2026-06-01T13:00:00Z' }).status).toBe(0)
    expect(files.readFileSync(closedDay, 'utf8')).toBe(before)
  })
})
