// Integration: verify real process-group creation and CPU accounting for a spinning kernel-scheduled child.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { fixtureEnvironment } from './helpers/ts-watch-fixture.js'

const plugin = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const moduleUrl = (name: string) => pathToFileURL(join(plugin, `bin/lib/host/${name}.mjs`)).href
const { monitorTsserverCpu } = await import(moduleUrl('ts-cpu-watchdog'))

it('automatically starts CPU supervision in the existing TLS spawn path', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-tsls-cpu-wiring-'))
  try {
    const cli = join(root, 'cli.mjs')
    writeFileSync(cli, 'process.stdin.resume()')
    const code = `import { spawnTsProcess } from ${JSON.stringify(moduleUrl('ts-process'))}; import { createTsCpuReader } from ${JSON.stringify(moduleUrl('ts-cpu-sample'))}; const child = spawnTsProcess(process.execPath, [${JSON.stringify(cli)}], { stdio: ['pipe', 'ignore', 'ignore'] }); child.once('spawn', async () => { const sample = await createTsCpuReader()(child.pid); if (process.platform === 'linux' && sample.status !== 'measured') process.exitCode = 8; if (sample.status === 'measured' && sample.parent.pgid !== child.pid) process.exitCode = 7; child.stdin.end(); });`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000, env: fixtureEnvironment(root) })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('wt-tsls: CPU watchdog: budget 100% per tsserver for 120000ms, sample 5000ms')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function processState(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2)[0]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'gone'
    throw error
  }
}

it.skipIf(process.platform !== 'linux')('warns about a real synchronous spinning child without stopping its event loop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-tsls-cpu-spin-'))
  const cli = join(root, 'cli.mjs'), server = join(root, 'tsserver.js')
  writeFileSync(server, 'while (true) {}')
  writeFileSync(cli, `import { spawn } from 'node:child_process'; const child = spawn(process.execPath, [${JSON.stringify(server)}], { stdio: 'ignore' }); console.log(child.pid); setInterval(() => {}, 1000);`)
  const child = spawn(process.execPath, [cli], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnvironment(root) })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let serverPid: number | undefined
  const write = vi.fn()
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(15_000) })
    serverPid = Number(line)
    expect(Number.isSafeInteger(serverPid) && serverPid > 0).toBe(true)
    monitorTsserverCpu(child, { write }, { intervalMs: 50, windowMs: 200, budgetPct: 1 })
    await vi.waitFor(() => expect(write.mock.calls.flat().join('')).toContain('CPU budget exceeded:'), { timeout: 15_000 })
    expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull()
    expect(['S', 'R']).toContain(processState(serverPid!))
    expect(write.mock.calls.flat().join('')).toContain('stop is disabled in this version; sampling continues')
  } finally {
    lines.close()
    try { process.kill(-child.pid!, 'SIGKILL') } catch { /* Already dead. */ }
    await closed
    rmSync(root, { recursive: true, force: true })
  }
}, 40_000)
