// Integration: concurrent processes prove the kernel's O_APPEND and rotation atomicity on a private filesystem.
// Every run stays within what the journal guarantees to keep, so a slow machine cannot fail it: past the rotation
// bound plus its slack, a writer drops its line (and warns) while another one holds the rotation.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SUITE_JOURNAL_ROTATE_BYTES } from '../../../../plugin/bin/lib/host/suite-lock-journal-append.mjs'

const appendUrl = new URL('../../../../plugin/bin/lib/host/suite-lock-journal-append.mjs', import.meta.url).href
const WRITERS = 6
const ARGV = 'x'.repeat(900)

function appendFrom(root: string, count: number): Promise<string> {
  const source = `import { appendSuiteLockJournal } from ${JSON.stringify(appendUrl)}; for(let i=0;i<${count};i++) appendSuiteLockJournal(${JSON.stringify(root)}, {event:'request',leaseId:process.pid+'-'+i,argv:'x'.repeat(900)});`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'ignore', 'pipe'] })
    let warnings = ''
    child.stderr.on('data', (data) => { warnings += data })
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve(warnings) : reject(new Error(`appender exit ${code}: ${warnings}`)))
  })
}

async function expectEveryLineKept(seedLines: number, perWriter: number, rotates: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'wt-journal-append-'))
  try {
    const seed = JSON.stringify({ event: 'request', leaseId: 'seed', argv: ARGV }) + '\n'
    writeFileSync(join(root, 'journal.jsonl'), seed.repeat(seedLines))
    const warnings = await Promise.all(Array.from({ length: WRITERS }, () => appendFrom(root, perWriter)))
    expect(warnings.join('')).toBe('')
    expect(existsSync(join(root, 'journal.1.jsonl'))).toBe(rotates)
    const names = rotates ? ['journal.1.jsonl', 'journal.jsonl'] : ['journal.jsonl']
    const lines = names.flatMap((name) => readFileSync(join(root, name), 'utf8').trim().split('\n'))
    const events = lines.map((line) => JSON.parse(line)).filter((event) => event.leaseId !== 'seed')
    expect(events).toHaveLength(WRITERS * perWriter)
    expect(new Set(events.map((event) => event.leaseId)).size).toBe(WRITERS * perWriter)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

it('concurrent appenders retain complete bounded JSON lines with O_APPEND', async () => {
  // 1800 lines of about 1 KB stay under the rotation bound.
  await expectEveryLineKept(0, 300, false)
})

it('concurrent appenders lose no line across a rotation', async () => {
  // Ten lines short of the bound, then 60 more: under the 64 KB slack whatever the holder of the rotation does.
  const seedLine = JSON.stringify({ event: 'request', leaseId: 'seed', argv: ARGV }).length + 1
  await expectEveryLineKept(Math.floor(SUITE_JOURNAL_ROTATE_BYTES / seedLine) - 10, 10, true)
})
