// Integration: real detached processes, /proc and nested real Vitest runs are the subject; the reaper must kill real orphans.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { linuxStartTime, listTaggedPids, reapTagged } from '../../../test-support/orphan-reaper.mjs'

const TOOLKIT = fileURLToPath(new URL('../../..', import.meta.url))
const GLOBAL_SETUP = join(TOOLKIT, 'test-support/orphan-reaper.global-setup.mjs')
const SETUP_FILE = join(TOOLKIT, 'test-support/orphan-reaper.setup.ts')
const VITEST = join(TOOLKIT, 'node_modules/vitest/vitest.mjs')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wt-orphan-reaper-'))
  roots.push(root)
  return root
}

function alive(pid: number) {
  try { process.kill(pid, 0) } catch { return false }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) return false
    } catch { return false }
  }
  return true
}

function killIfAlive(pid?: number) {
  if (pid && alive(pid)) {
    try { process.kill(pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

function readPid(file: string) {
  try {
    const value = readFileSync(file, 'utf8')
    return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
  } catch { return undefined }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, description: string) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function nestedRun(root: string, hang: boolean) {
  const pidFile = join(root, 'keepalive.pid')
  return runNestedFixture(root, pidFile, `test('leaks a detached child', async () => {
    const { spawn } = await import('node:child_process')
     const { writeFileSync, renameSync } = await import('node:fs')
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
    child.unref()
     writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(child.pid))
     renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)})
    ${hang ? 'await new Promise(() => {})' : ''}
  }, 120000)
`)
}

function runNestedFixture(root: string, pidFile: string, source: string, env: NodeJS.ProcessEnv = {}) {
  writeFileSync(join(root, 'fixture.test.js'), source)
  const config = join(root, 'vitest.config.mjs')
  writeFileSync(config, `export default { test: { root: ${JSON.stringify(root)}, globals: true, include: ['fixture.test.js'], globalSetup: [${JSON.stringify(GLOBAL_SETUP)}], setupFiles: [${JSON.stringify(SETUP_FILE)}], pool: 'forks', testTimeout: 120000, maxWorkers: 1 } }\n`)
  const child = spawn(process.execPath, [VITEST, 'run', '--config', config], {
    cwd: TOOLKIT,
    env: { ...process.env, HOME: root, WT_SUITE_LOCK: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout!.on('data', (chunk) => { output += String(chunk) })
  child.stderr!.on('data', (chunk) => { output += String(chunk) })
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve)
    child.once('error', reject)
  })
  return { child, pidFile, exited, output: () => output }
}

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('kills only the child with the target tag', async () => {
    const tag = randomUUID()
    // A separate launcher sets tag T explicitly, so this test does not depend on the worker's own run tag.
    const launcher = spawnSync(process.execPath, ['-e', `const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { WT_TEST_RUN_TAG: process.argv[1] }),
      }); child.unref(); process.stdout.write(String(child.pid))`, tag], { encoding: 'utf8' })
    expect(launcher.status, launcher.stderr).toBe(0)
    const taggedPid = Number(launcher.stdout)
    const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
    const otherPid = other.pid!
    other.unref()
    try {
      await waitFor(() => listTaggedPids(tag).pids.includes(taggedPid), 5000, 'tagged process')
      expect(reapTagged(tag).killed).toContain(taggedPid)
      await waitFor(() => !alive(taggedPid), 5000, 'tagged process to exit')
      expect(alive(otherPid)).toBe(true)
    } finally {
      killIfAlive(taggedPid)
      killIfAlive(other.pid)
    }
  })
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('reaps a detached keepalive when the Vitest main process is SIGKILLed', async () => {
    const { child, pidFile, exited, output } = nestedRun(tempRoot(), true)
    let keepalive: number | undefined
    try {
      await waitFor(() => {
         keepalive = readPid(pidFile); return keepalive !== undefined
      }, 20000, `nested fixture pid file; output: ${output()}`)
       expect(alive(keepalive!)).toBe(true)
       killIfAlive(child.pid)
      await exited
      await waitFor(() => !alive(keepalive!), 15000, `watchdog reap of ${keepalive}; output: ${output()}`)
      expect(alive(keepalive!)).toBe(false)
    } finally {
      killIfAlive(keepalive)
      killIfAlive(child.pid)
    }
  }, 60000)
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('reaps a leaked keepalive on normal Vitest completion', async () => {
    const root = tempRoot()
    const pidFile = join(root, 'keepalive.pid')
    const release = join(root, 'release')
    const { child, exited, output } = runNestedFixture(root, pidFile, `test('leaks a detached child', async () => {
      const { spawn } = await import('node:child_process')
      const { writeFileSync, renameSync, existsSync } = await import('node:fs')
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
      child.unref()
      writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(child.pid))
      renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)})
      while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 50))
    })`, { WT_TEST_ORPHAN_REAPER_WATCHDOG: '0' })
    let keepalive: number | undefined
    try {
      await waitFor(() => {
         keepalive = readPid(pidFile); return keepalive !== undefined
       }, 20000, `nested fixture pid file; output: ${output()}`)
       expect(alive(keepalive!)).toBe(true)
       writeFileSync(release, '')
       await waitFor(() => child.exitCode !== null, 20000, `nested Vitest exit; output: ${output()}`)
      expect(await exited, output()).toBe(0)
      await waitFor(() => !alive(keepalive!), 5000, `normal teardown reap of ${keepalive}; output: ${output()}`)
      expect(alive(keepalive!)).toBe(false)
    } finally {
      killIfAlive(keepalive)
      killIfAlive(child.pid)
    }
  }, 60000)
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it.skipIf(process.platform === 'darwin')('reaps a blocked Vitest worker after the main process is SIGKILLed (Linux-only worker cleanup)', async () => {
    const root = tempRoot()
    const pidFile = join(root, 'worker.pid')
    const { child, exited, output } = runNestedFixture(root, pidFile, `import { writeFileSync, renameSync } from 'node:fs'
    test('blocks the worker', () => {
       writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(process.pid))
       renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)})
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    }, 120000)
`)
    let worker: number | undefined
    try {
      await waitFor(() => {
         worker = readPid(pidFile); return worker !== undefined
      }, 20000, `nested worker pid file; output: ${output()}`)
       expect(worker).not.toBe(child.pid)
       expect(alive(worker!)).toBe(true)
       killIfAlive(child.pid)
      await exited
      await waitFor(() => !alive(worker!), 15000, `watchdog reap of worker ${worker}; output: ${output()}`)
      expect(alive(worker!)).toBe(false)
    } finally {
      killIfAlive(worker)
      killIfAlive(child.pid)
    }
  }, 60000)
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it.skipIf(process.platform !== 'linux')('reads the real start time of live processes, whose command name holds spaces and parentheses', async () => {
    const first = spawn(process.execPath, ['-e', 'process.title = "a) b (c"; setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    let second: ReturnType<typeof spawn> | undefined
    try {
      await waitFor(() => { try { return readFileSync(`/proc/${first.pid}/comm`, 'utf8').includes(')') } catch { return false } }, 5000, 'renamed first child')
      second = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      await waitFor(() => linuxStartTime(second!.pid) !== undefined, 5000, 'second child stat')
      const a = linuxStartTime(first.pid)
      const b = linuxStartTime(second.pid)
      expect(a).toMatch(/^\d+$/)
      expect(b).toMatch(/^\d+$/)
      expect(Number(b)).toBeGreaterThan(Number(a))
      const ticks = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim())
      const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
      expect(Math.abs(Number(a) / ticks - uptime)).toBeLessThan(60)
    } finally {
      killIfAlive(first.pid)
      killIfAlive(second?.pid)
    }
  })
})

// The watchdog outlives the Vitest run by design. Started with NODE_V8_COVERAGE it writes its own V8 coverage when it
// exits, after the coverage provider removed the child-coverage directory, and Node recreates that directory to do so.
// Node forwards the parent's NODE_V8_COVERAGE to a child whose env lacks the key, so a real spawn is exercised. It
// runs in a plain subprocess: test-support/child-process-coverage.setup.ts patches spawn in test workers to inject
// NODE_V8_COVERAGE into every env, which the global setup (main process) never goes through.
it('launches the watchdog so that it writes no V8 coverage, despite Node forwarding NODE_V8_COVERAGE to children', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'wt-watchdog-coverage-'))
  const probe = join(scratch, 'child-coverage-probe')
  const script = `import { spawn } from 'node:child_process'; import { once } from 'node:events'; import { existsSync } from 'node:fs'
    import { launchWatchdog } from ${JSON.stringify(pathToFileURL(GLOBAL_SETUP).href)}
    process.env.NODE_V8_COVERAGE = ${JSON.stringify(probe)}
    const keepAlive = setInterval(() => {}, 1000)
    let child
    launchWatchdog('tag', 'registry', { spawn: (command, args, options) => (child = spawn(process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.env.NODE_V8_COVERAGE ?? null))'],
      { ...options, detached: false, stdio: ['ignore', 'pipe', 'ignore'] })) })
    let seen = ''
    child.stdout.on('data', (chunk) => { seen += chunk })
    await once(child, 'close')
    clearInterval(keepAlive)
    console.log(JSON.stringify({ seen, recreated: existsSync(${JSON.stringify(probe)}) }))`
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ seen: '""', recreated: false })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
