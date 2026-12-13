// Real SQLite WAL visibility and SQL filtering, rather than a scripted reader response, are the point of these cases.
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error ESM runtime module
import { spawnOpencode } from '../../../../plugin/bin/lib/opencode-skill-fence.mjs'
const fake = vi.hoisted(() => ({ sandbox: {} as Record<string, unknown> }))
vi.mock('../../../../plugin/bin/lib/host/lane-sandbox.mjs', async original => ({ ...await original<object>(), resolveLaneSandbox: () => fake.sandbox }))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const schema = 'CREATE TABLE session(id TEXT,directory TEXT,model TEXT,tokens_input INTEGER,tokens_output INTEGER,tokens_reasoning INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER,time_created INTEGER,time_updated INTEGER)'
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'usage-sqlite-'))); roots.push(root)
  const data = join(root, 'private'); mkdirSync(data)
  const receipt = join(root, 'run.log.usage.json'), child = new EventEmitter()
  fake.sandbox = { kind: 'bwrap', line: 'lane sandbox: bwrap', opencodeDataDir: data, wrap: (bin: string, args: string[]) => [bin, args], dispose: () => rmSync(data, { recursive: true }) }
  const start = (usageReader: (bin: string, args: string[]) => string) => spawnOpencode(() => child, 'opencode', ['run', '--dir', root], { env: {}, cwd: root, usageReceipt: receipt, usageReader })
  return { root, data, child, start, read: () => JSON.parse(readFileSync(receipt, 'utf8')) }
}
it('reads actual sqlite rows including committed WAL before removing the store', async ctx => {
  let sqlite: typeof import('node:sqlite')
  try { sqlite = await import('node:sqlite') } catch { ctx.skip('node:sqlite unavailable'); return }
  const f = fixture(), db = join(f.data, 'opencode.db'), writer = new sqlite.DatabaseSync(db)
  writer.exec(`PRAGMA journal_mode=WAL; ${schema}`)
  writer.prepare('INSERT INTO session VALUES(?,?,?,3,7,11,5,0,?,?)').run('real', f.root, '{"providerID":"openai","id":"gpt"}', 1000, 1000)
  f.start((_bin, args) => {
    expect(existsSync(`${db}-wal`)).toBe(true)
    const reader = new sqlite.DatabaseSync(args[3]!, { readOnly: true })
    try { return JSON.stringify(reader.prepare(args[4]!).all()) } finally { reader.close(); writer.close() }
  })
  try {
    f.child.emit('close')
    expect(f.read()).toMatchObject({ status: 'ok', sessions: [{ id: 'real', tokens_input: 3, tokens_cache_read: 5, tokens_output: 7 }] })
    expect(existsSync(f.data)).toBe(false)
  } finally { try { writer.close() } catch {} }
})
it('A4 captures every private-store session including subdirectories and pre-start rows', async ctx => {
  let sqlite: typeof import('node:sqlite')
  try { sqlite = await import('node:sqlite') } catch { ctx.skip('node:sqlite unavailable'); return }
  const f = fixture(), db = new sqlite.DatabaseSync(join(f.data, 'opencode.db'))
  db.exec(schema)
  const insert = db.prepare('INSERT INTO session VALUES(?,?,NULL,3,7,0,5,0,?,?)')
  insert.run('main', f.root, 1000, 2000); insert.run('sub', join(f.root, 'sub'), 1000, 2000); insert.run('early', f.root, 1, 2000)
  db.close()
  f.start((_bin, args) => {
    const reader = new sqlite.DatabaseSync(args[3]!, { readOnly: true })
    try { return JSON.stringify(reader.prepare(args[4]!).all()) } finally { reader.close() }
  })
  f.child.emit('close')
  expect(f.read()).toMatchObject({ status: 'ok' })
  expect(f.read().sessions.map((row: { id: string }) => row.id).sort()).toEqual(['early', 'main', 'sub'])
})
