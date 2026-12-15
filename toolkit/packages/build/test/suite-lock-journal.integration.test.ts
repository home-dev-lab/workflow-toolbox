// Integration: concurrent processes prove the kernel's O_APPEND and rotation atomicity on a private filesystem.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const appendUrl = new URL('../../../../plugin/bin/lib/host/suite-lock-journal-append.mjs', import.meta.url).href

it('concurrent appenders retain complete bounded JSON lines with O_APPEND', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-journal-append-'))
  try {
    const seed = JSON.stringify({ event: 'request', leaseId: 'seed', argv: 'x'.repeat(900) }) + '\n'
    writeFileSync(join(root, 'journal.jsonl'), seed.repeat(3300))
    const source = `import { appendSuiteLockJournal } from ${JSON.stringify(appendUrl)}; for(let i=0;i<300;i++) appendSuiteLockJournal(${JSON.stringify(root)}, {event:'request',leaseId:process.pid+'-'+i,argv:'x'.repeat(900)});`
    await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'pipe' })
      child.once('error', reject)
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`appender exit ${code}`)))
    })))
    const lines = ['journal.1.jsonl', 'journal.jsonl'].flatMap((name) => readFileSync(join(root, name), 'utf8').trim().split('\n'))
    const events = lines.map((line) => JSON.parse(line)).filter((event) => event.leaseId !== 'seed')
    expect(events).toHaveLength(1800)
    expect(new Set(events.map((event) => event.leaseId)).size).toBe(1800)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
