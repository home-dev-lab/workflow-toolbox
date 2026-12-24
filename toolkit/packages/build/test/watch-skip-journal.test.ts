import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})
class Clock extends Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static now() { return 1_797_120_000_000 }
}
const home = mkdtempSync(join(tmpdir(), 'watch-skips-home-'))
const environment = { WT_WATCH_SKIP_JOURNAL_DIR: home }
const journal = moduleSandbox({ 'node:fs': fs, 'node:os': { homedir: () => home } }, {
  Date: Clock, Object, process: { env: environment, cwd: () => home, stderr: { write: () => true } },
}).load(fileURLToPath(new URL('../../../../plugin/bin/lib/watch-skip-journal.mjs', import.meta.url)))
const { recordSkippedWake, skipJournalPath } = journal as {
  recordSkippedWake: (options: unknown) => boolean
  skipJournalPath: (options: unknown) => string
}

const roots: string[] = []
afterAll(() => rmSync(home, { recursive: true, force: true }))
it('does not rotate a journal one byte below the size threshold', () => {
  const f = fixture()
  writeFileSync(f.path, 'x'.repeat(1024 * 1024 - 1))
  expect(recordSkippedWake(f)).toBe(true)
  expect(fs.existsSync(`${f.path}.1`)).toBe(false)
  expect(readFileSync(f.path, 'utf8').endsWith('"line":"STALE: exact text"}\n')).toBe(true)
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'watch-skips-'))
  roots.push(dir)
  const path = join(dir, '---a-b.arc.jsonl')
  expect(skipJournalPath({ env: { WT_WATCH_SKIP_JOURNAL_DIR: dir }, sessionId: '../a/b', watcher: 'arc' })).toBe(path)
  return { dir, path, watcher: 'arc', reason: 'observer-transcript', line: 'STALE: exact text', nowMs: 0 }
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('skipped-wake journal', () => {
  it('appends readable exact lines and protects the base fields from extra', () => {
    const f = fixture()
    expect(f.path.startsWith(f.dir)).toBe(true)
    expect(skipJournalPath({ env: { WT_WATCH_SKIP_JOURNAL_DIR: f.dir }, sessionId: '', watcher: 'arc' })).toBe(join(f.dir, 'no-session.arc.jsonl'))
    expect(recordSkippedWake({ ...f, extra: { elapsedMs: 42, line: 'forged', at: 'forged' } })).toBe(true)
    expect(recordSkippedWake(f)).toBe(true)
    const rows = readFileSync(f.path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(rows).toEqual([
      { at: '1970-01-01T00:00:00.000Z', watcher: 'arc', reason: f.reason, line: f.line, elapsedMs: 42 },
      { at: '1970-01-01T00:00:00.000Z', watcher: 'arc', reason: f.reason, line: f.line },
    ])
  })
  it('rotates only when the pre-append file exceeds 1 MiB, replacing the previous rotation', () => {
    const f = fixture()
    writeFileSync(f.path, 'x'.repeat(1024 * 1024))
    expect(recordSkippedWake(f)).toBe(true)
    writeFileSync(`${f.path}.1`, 'previous')
    expect(recordSkippedWake(f)).toBe(true)
    expect(readFileSync(`${f.path}.1`, 'utf8')).toBe('x'.repeat(1024 * 1024) + '\n' + JSON.stringify({ at: '1970-01-01T00:00:00.000Z', watcher: 'arc', reason: f.reason, line: f.line }) + '\n')
    expect(JSON.parse(readFileSync(f.path, 'utf8')).line).toBe(f.line)
  })
  it('never throws and returns false when a parent is a file', () => {
    const f = fixture()
    writeFileSync(join(f.dir, 'blocked'), '')
    expect(recordSkippedWake({ ...f, path: join(f.dir, 'blocked', 'wake.jsonl') })).toBe(false)
    expect(recordSkippedWake({ ...f, nowMs: NaN })).toBe(false)
    expect(recordSkippedWake(null)).toBe(false)
  })
})

describe('journal defaults stay inside the private host', () => {
  it('uses the host environment when env is omitted', () => {
    expect(skipJournalPath({ sessionId: 'session', watcher: 'arc' })).toBe(join(home, 'session.arc.jsonl'))
  })

  it.each([{}, { WT_WATCH_SKIP_JOURNAL_DIR: '' }])('falls back for an unset or empty override: %j', (env) => {
    expect(skipJournalPath({ env, sessionId: 'session', watcher: 'arc' }))
      .toBe(join(home, '.local', 'state', 'wt-watch-skips', 'watch-skips', 'session.arc.jsonl'))
  })
})

describe('skipped-wake journal files', () => {
  it('gives each watcher its own session journal and preserves both rotations', () => {
    const f = fixture()
    const quotaPath = skipJournalPath({ env: { WT_WATCH_SKIP_JOURNAL_DIR: f.dir }, sessionId: '../a/b', watcher: 'quota' })
    expect(f.path).toBe(join(f.dir, '---a-b.arc.jsonl'))
    expect(quotaPath).toBe(join(f.dir, '---a-b.quota.jsonl'))
    expect(quotaPath).not.toBe(f.path)
    const arcPrevious = 'a'.repeat(1024 * 1024 + 1), quotaPrevious = 'q'.repeat(1024 * 1024 + 1)
    writeFileSync(f.path, arcPrevious)
    writeFileSync(quotaPath, quotaPrevious)
    expect(recordSkippedWake(f)).toBe(true)
    expect(recordSkippedWake({ ...f, path: quotaPath, watcher: 'quota' })).toBe(true)
    expect(readFileSync(`${f.path}.1`, 'utf8')).toBe(arcPrevious)
    expect(readFileSync(`${quotaPath}.1`, 'utf8')).toBe(quotaPrevious)
    expect(JSON.parse(readFileSync(f.path, 'utf8')).watcher).toBe('arc')
    expect(JSON.parse(readFileSync(quotaPath, 'utf8')).watcher).toBe('quota')
  })
  it('keeps a good append readable after a partial last line', () => {
    const f = fixture()
    writeFileSync(f.path, '{"partial":')
    expect(recordSkippedWake(f)).toBe(true)
    const rows = readFileSync(f.path, 'utf8').split('\n').flatMap((line) => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
    expect(rows).toEqual([{ at: '1970-01-01T00:00:00.000Z', watcher: 'arc', reason: f.reason, line: f.line }])
  })
})

describe('line-boundary read contract', () => {
  it('reads exactly one byte at the final offset and closes the real descriptor', () => {
    const f = fixture()
    writeFileSync(f.path, 'é-tail')
    const calls: unknown[][] = []
    const adapter = { ...fs,
      readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        calls.push(['read', offset, length, position]); return fs.readSync(fd, buffer, offset, length, position)
      },
      closeSync: (fd: number) => { calls.push(['close']); fs.closeSync(fd) },
    }
    const module = moduleSandbox({ 'node:fs': adapter }, {}).load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/watch-skip-journal.mjs', import.meta.url))) as {
      lineBoundary: (file: string) => string
    }
    expect(module.lineBoundary(f.path)).toBe('\n')
    expect(calls).toEqual([['read', 0, 1, 6], ['close']])
  })
  it('uses the clock default when nowMs is omitted', () => {
    const f = fixture()
    expect(recordSkippedWake({ path: f.path, watcher: 'arc', reason: 'default-clock', line: 'exact' })).toBe(true)
    expect(JSON.parse(readFileSync(f.path, 'utf8'))).toEqual({
      at: '2026-12-13T00:00:00.000Z', watcher: 'arc', reason: 'default-clock', line: 'exact',
    })
  })
})
