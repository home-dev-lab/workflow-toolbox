// Integration: native Windows cmd output and independent-process cache locking are the dependencies under test.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fileEvent } from './helpers/file-event.js'
import { FENCE_WORKER_RELEASE } from './helpers/fence-worker-release.js'
// @ts-expect-error runtime plugin module
import { spawnOpencode, verifyOpencodeSkillFence } from '../../../../plugin/bin/lib/opencode-skill-fence.mjs'

const FENCE_MODULE = new URL('../../../../plugin/bin/lib/opencode-skill-fence.mjs', import.meta.url).href
const roots: string[] = []
beforeEach(() => { vi.stubEnv('WT_LANE_SANDBOX', 'off') })
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function windowsShimFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'wt cmd argv ')); roots.push(root)
  const script = path.join(root, 'x.mjs'), bin = path.join(root, 'opencode.cmd'), record = path.join(root, 'argv.json')
  const expected = ['run', '--dir', path.join(root, 'lane %PATH% ^ caret'), '--model', 'provider/model']
  writeFileSync(script, `import { writeFileSync } from 'node:fs'\nconst args = process.argv.slice(2)\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify(args))\nprocess.stdout.write('shim stdout:' + JSON.stringify(args) + '\\n')\nprocess.exitCode = 3\n`)
  writeFileSync(bin, `@echo off\r\n@"${process.execPath}" "%~dp0x.mjs" %*\r\n@exit /b %errorlevel%\r\n`)
  return { root, bin, record, expected }
}

function spawnDetails(result: { status?: number | null; signal?: NodeJS.Signals | null; stdout?: unknown; stderr?: unknown }, elapsedMs: number) {
  return `status=${String(result.status)} signal=${String(result.signal)} stdout=${JSON.stringify(String(result.stdout ?? ''))} stderr=${JSON.stringify(String(result.stderr ?? ''))} elapsed=${elapsedMs}ms`
}

// Reason: cmd.exe quoting, piped stdout and exit /b propagation cannot be proven by a spawn double.
it.runIf(process.platform === 'win32')('passes stdout, argv, and exit /b 3 through spawnSync and a real Windows command shim', () => {
  const { bin, record, expected } = windowsShimFixture()
  const started = Date.now(), result = spawnOpencode(spawnSync, bin, expected, { encoding: 'utf8' }, 'win32')
  const details = spawnDetails(result, Date.now() - started)
  expect(result.status, details).toBe(3)
  expect(result.stdout, details).toContain(`shim stdout:${JSON.stringify(expected)}`)
  expect(existsSync(record), details).toBe(true)
  expect(JSON.parse(readFileSync(record, 'utf8')), details).toEqual(expected)
})

type Child = ReturnType<typeof spawn>
type Output = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
function childOutput(child: Child, started: number, read: () => { stdout: string; stderr: string }) {
  return new Promise<Output>((resolve, reject) => {
    const details = () => spawnDetails({ status: child.exitCode, signal: child.signalCode, ...read() }, Date.now() - started)
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(details())) }, 5_000)
    child.once('error', error => { clearTimeout(timer); reject(new Error(`${error.message}; ${details()}`)) })
    child.once('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, ...read() }) })
  })
}

// Reason: this deliberately reproduces Windows detached cmd's lost pipe, a kernel/runtime interaction.
it.runIf(process.platform === 'win32')('locks the Windows detached command-shim defect: exit survives but piped stdout is empty', async () => {
  const { bin, record, expected } = windowsShimFixture(), started = Date.now()
  const child = spawnOpencode(spawn, bin, expected, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }, 'win32')
  let stdout = '', stderr = ''
  child.stdout.on('data', (chunk: Buffer) => { stdout += String(chunk) }); child.stderr.on('data', (chunk: Buffer) => { stderr += String(chunk) })
  const result = await childOutput(child, started, () => ({ stdout, stderr }))
  const elapsedMs = Date.now() - started, details = spawnDetails(result, elapsedMs)
  expect(result.status, details).toBe(3); expect(result.stdout, details).toBe('')
  expect(existsSync(record), details).toBe(true); expect(JSON.parse(readFileSync(record, 'utf8')), details).toEqual(expected)
  expect(elapsedMs, details).toBeLessThan(5_000)
}, 10_000)

// Reason: inherited native file descriptors must carry the real command shim's output.
it.runIf(process.platform === 'win32')('passes output and exit code through the launcher file-descriptor spawn shape', async () => {
  const { root, bin, record, expected } = windowsShimFixture(), output = path.join(root, 'child.log')
  const fd = openSync(output, 'a'), started = Date.now()
  let child: Child
  try { child = spawnOpencode(spawn, bin, expected, { stdio: ['ignore', fd, fd] }, 'win32') } finally { closeSync(fd) }
  const result = await childOutput(child, started, () => { const text = readFileSync(output, 'utf8'); return { stdout: text, stderr: text } })
  const details = spawnDetails(result, Date.now() - started)
  expect(result.status, details).toBe(3); expect(result.stdout, details).toContain(`shim stdout:${JSON.stringify(expected)}`)
  expect(existsSync(record), details).toBe(true); expect(JSON.parse(readFileSync(record, 'utf8')), details).toEqual(expected)
}, 10_000)

function cacheFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'fence-process-')); roots.push(root)
  const bin = path.join(root, process.platform === 'win32' ? 'opencode.cmd' : 'opencode'), stateDir = path.join(root, 'state')
  const script = path.join(root, 'probe.mjs')
  writeFileSync(script, `console.log(process.argv[2] === '--version' ? '1.2.3' : '[{"name":"workflow-toolbox-allowed-sentinel"}]')`)
  writeFileSync(bin, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(bin, 0o755)
  return { root, bin, stateDir }
}

function pruneWorker(stateDir: string, events: string) {
  const source = `import fs from 'node:fs'; import path from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
    import { Worker } from 'node:worker_threads'; import { once } from 'node:events';
    const [stateDir, events] = process.argv.slice(1), shared = new SharedArrayBuffer(4);
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(${JSON.stringify(FENCE_WORKER_RELEASE)})), { workerData: [events + '.release', shared] });
    await once(worker, 'message'); const remove = fs.rmSync; let delayed = false;
    fs.rmSync = (file, options) => { if (!delayed && /^[a-f0-9]{64}\\.json$/.test(path.basename(String(file)))) {
      delayed = true; fs.appendFileSync(events, 'prune-start\\n'); Atomics.wait(new Int32Array(shared), 0, 0);
      const result = remove(file, options); fs.appendFileSync(events, 'prune-end\\n'); return result;
    } return remove(file, options) }; syncBuiltinESMExports();
    const { pruneOpencodeSkillFenceCache } = await import(${JSON.stringify(FENCE_MODULE)});
    pruneOpencodeSkillFenceCache({ stateDir, maxEntries: 64 }); await worker.terminate();`
  return spawn(process.execPath, ['--input-type=module', '-e', source, stateDir, events], { stdio: ['pipe', 'inherit', 'inherit', 'ipc'] })
}

function publishWorker(bin: string, stateDir: string, events: string) {
  const source = `import fs from 'node:fs'; import path from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
    const [bin, stateDir, events] = process.argv.slice(1), rename = fs.renameSync, mkdir = fs.mkdirSync;
    fs.mkdirSync = (file, options) => { if (path.basename(String(file)) === '.retention.lock') process.send('lock-attempt'); return mkdir(file, options) };
    fs.renameSync = (from, to) => { const result = rename(from, to); if (/^[a-f0-9]{64}\\.json$/.test(path.basename(String(to)))) fs.appendFileSync(events, 'publish\\n'); return result };
    syncBuiltinESMExports(); const { verifyOpencodeSkillFence } = await import(${JSON.stringify(FENCE_MODULE)});
    if (!verifyOpencodeSkillFence(bin, { stateDir }).ok) process.exitCode = 1;`
  return spawn(process.execPath, ['--input-type=module', '-e', source, bin, stateDir, events], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
}

function exited(child: Child) { return new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }) }
function lockAttempt(child: Child) {
  return new Promise<void>((resolve, reject) => {
    child.once('message', message => { try { expect(message).toBe('lock-attempt'); resolve() } catch (error) { reject(error) } })
    child.once('error', reject); child.once('exit', () => reject(new Error('publisher exited without attempting the retention lock')))
  })
}

// Reason: independent processes must observe the same real filesystem lock and serialize publication after pruning.
it('serializes cache-miss publication against pruning across processes', async () => {
  const f = cacheFixture(), events = path.join(f.root, 'events')
  expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: false })
  for (const name of readdirSync(f.stateDir)) if (/^[a-f0-9]{64}\.json$/.test(name)) rmSync(path.join(f.stateDir, name))
  for (let index = 0; index < 80; index++) writeFileSync(path.join(f.stateDir, `${index.toString(16).padStart(64, '0')}.json`), '{}')
  const pruner = pruneWorker(f.stateDir, events)
  const observed = fileEvent(f.root, () => existsSync(events) && readFileSync(events, 'utf8').includes('prune-start'), { child: pruner, description: `prune-start in ${events}` })
  try { await observed.promise } finally { observed.close() }
  const publisher = publishWorker(f.bin, f.stateDir, events), completed = Promise.all([exited(pruner), exited(publisher)])
  try { await lockAttempt(publisher) } finally { writeFileSync(events + '.release', 'release') }
  expect(await completed).toEqual([0, 0])
  expect(readFileSync(events, 'utf8').trim().split('\n')).toEqual(['prune-start', 'prune-end', 'publish'])
})
