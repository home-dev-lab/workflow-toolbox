// Integration: proves real helper SIGKILL delivery and wt-tsls/backend protocol wiring across processes.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fixtureEnvironment, frame } from './helpers/ts-watch-fixture.js'

const plugin = process.env.WT_TSLS_CPU_TEST_ROOT ?? fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const cpu = await import(pathToFileURL(join(plugin, 'bin/lib/host/ts-cpu-sample.mjs')).href)

it('keeps the event loop responsive and kills a helper that ignores SIGTERM', async () => {
  let responsive = false
  const timer = setImmediate(() => { responsive = true })
  try {
    const result = await cpu.runTsCpuCommand(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 1200); setInterval(() => {}, 100)'], { timeout: 200 })
    expect(responsive).toBe(true)
    expect(result.error?.signal).toBe('SIGKILL')
  } finally { clearImmediate(timer) }
})

function launchFixture(spinning: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'wt-tsls-cpu-launch-'))
  cpSync(join(plugin, 'bin'), join(root, 'plugin/bin'), { recursive: true })
  installCpuSamples(root, spinning)
  const lib = join(root, 'bin/node_modules/typescript-language-server/lib')
  mkdirSync(lib, { recursive: true })
  const ts = join(root, 'node_modules/typescript')
  mkdirSync(join(ts, 'lib'), { recursive: true })
  writeFileSync(join(ts, 'package.json'), JSON.stringify({ name: 'typescript', version: '6.0.0' }))
  const script = join(ts, 'lib/tsserver.js')
  writeFileSync(script, 'process.on("message", () => process.send({ idle: true }))')
  const cli = join(lib, 'cli.mjs')
  const reply = frame({ id: 1, result: { capabilities: {} } }).toString()
  writeFileSync(cli, `import { spawn } from 'node:child_process'; const child = spawn(process.execPath, [${JSON.stringify(script)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); child.on('message', () => process.stderr.write('IDLE_OBSERVED\\n')); process.stderr.write('BACKEND_PID=' + process.pid + '\\nSERVER_PID=' + child.pid + '\\n'); process.stdout.write(${JSON.stringify(reply)}); let input = ''; process.stdin.on('data', chunk => { input += chunk; if (input.includes('fixture/probe')) { input = ''; child.send('probe') } }); process.stdin.on('end', () => process.exit(0));`)
  symlinkSync(cli, join(root, 'bin/typescript-language-server'))
  const child = spawn(process.execPath, [join(root, 'plugin/bin/wt-tsls.mjs')], { cwd: root, detached: true, env: { ...fixtureEnvironment(root), PATH: join(root, 'bin') } })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  child.stdout.resume()
  child.stdin.write(frame({ id: 1, method: 'initialize', params: { rootUri: pathToFileURL(root).href } }))
  return { root, child, stderr: () => stderr }
}

const CPU_SAMPLE_ANCHOR = 'export function monitorTsserverCpu(child, stderr, options = {}) {'
function installCpuSamples(root: string, spinning: boolean) {
  const file = join(root, 'plugin/bin/lib/host/ts-cpu-watchdog.mjs')
  const seam = `let at = 0; const parent = { identity: 'fixture-backend' };
    options = { ...options, now: () => at,
      readIdentity: () => ({ status: 'measured', process: parent }),
      readFamily: () => { at += 5000; if (at === 130000) stderr.write('SAMPLE_WINDOW_OBSERVED\\n'); return { status: 'measured', parent,
        servers: [{ pid: child.pid, identity: 'fixture-server', cpuMs: at * ${spinning ? 1.5 : 0} }] } } };
    const setInterval = (check) => { const timer = { stopped: false, unref() {} };
      const tick = async () => { if (timer.stopped) return; await check(); setImmediate(tick) };
      setImmediate(tick); return timer };
    const clearInterval = timer => { if (timer) timer.stopped = true };`
  const source = readFileSync(file, 'utf8')
  if (!source.includes(CPU_SAMPLE_ANCHOR)) throw new Error(`installCpuSamples: anchor not found in ${file}: ${CPU_SAMPLE_ANCHOR}`)
  writeFileSync(file, source.replace(CPU_SAMPLE_ANCHOR, `${CPU_SAMPLE_ANCHOR}\n${seam}`))
}

function diagnostic(run: ReturnType<typeof launchFixture>, text: RegExp) {
  if (text.test(run.stderr())) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => { run.child.stderr.off('data', receive); run.child.off('close', ended) }
    const receive = () => { if (text.test(run.stderr())) { cleanup(); resolve() } }
    const ended = () => { cleanup(); reject(new Error(`backend closed before ${text}: ${run.stderr()}`)) }
    run.child.stderr.on('data', receive); run.child.once('close', ended)
  })
}

it.skipIf(process.platform !== 'linux').each([true, false])('real wt-tsls launch warns on injected spin samples and preserves idle (spin=%s)', async spinning => {
  const run = launchFixture(spinning)
  const closed = once(run.child, 'close')
  let pid = 0, backend = 0
  try {
    await diagnostic(run, /SERVER_PID=\d+/)
    pid = Number(/SERVER_PID=(\d+)/.exec(run.stderr())![1])
    backend = Number(/BACKEND_PID=(\d+)/.exec(run.stderr())![1])
    if (spinning) {
      await diagnostic(run, /SAMPLE_WINDOW_OBSERVED/)
      expect(run.stderr()).toContain('CPU budget exceeded:')
      expect(run.stderr()).toContain('stop is disabled in this version; sampling continues')
      expect(run.child.exitCode).toBeNull(); expect(run.child.signalCode).toBeNull()
      expect(run.stderr().match(/CPU budget exceeded:/g)).toHaveLength(1)
      console.log('real wt-tsls synchronous spin: CPU breach warned; backend and offender alive; stop disabled')
    } else {
      await diagnostic(run, /SAMPLE_WINDOW_OBSERVED/)
      expect(run.child.exitCode).toBeNull(); expect(run.child.signalCode).toBeNull()
      expect(run.stderr()).not.toContain('CPU budget exceeded:')
      console.log('real wt-tsls idle: injected full budget window; no CPU breach warning; no watchdog stop')
    }
    // The server itself acknowledges liveness after the verdict, rather than a one-shot state sample.
    run.child.stdin.write(frame({ method: 'fixture/probe', params: {} }))
    await diagnostic(run, /IDLE_OBSERVED/)
    const ended = once(run.child.stdout, 'end')
    run.child.stdin.end()
    expect(await closed).toEqual([0, null])
    await ended
    console.log(`real wt-tsls backend exit (spin=${spinning}): exit 0; client EOF observed`)
  } finally {
    for (const target of [backend ? -backend : 0, -run.child.pid!, pid]) if (target) try { process.kill(target, 'SIGKILL') } catch { /* Already dead. */ }
    await closed.catch(() => {})
    rmSync(run.root, { recursive: true, force: true })
  }
}, 45_000)
