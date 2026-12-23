// Unit: execute lifecycle decisions with a virtual clock/process table and case-owned files.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { launchEvidenceUnit, lifecycleUnit, type LaunchFixture } from './helpers/second-opinion-lifecycle-unit.js'

const roots: string[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(): LaunchFixture {
  const root = mkdtempSync(join(tmpdir(), 'opinion-lifecycle-unit-'))
  roots.push(root)
  return { root, repo: root, out: join(root, 'answer.log'), env: { PATH: '/fixture/bin', PATHEXT: '.EXE' } }
}
function errno(code: string) { return Object.assign(new Error(`${code}: injected`), { code }) }
function linuxStat(readStat: (pid: number) => string) { return { platform: 'linux', probe: () => true, readStat } }
const skillPath = fileURLToPath(new URL('../../../../plugin/skills/second-opinion/SKILL.md', import.meta.url))

it('the sealed launch environment keeps both inputs of a bare command lookup', () => {
  const unit = launchEvidenceUnit(fixture().root)
  expect(unit.launchFixture().env).toMatchObject({ PATH: '/fixture/bin', PATHEXT: '.COM;.EXE' })
})

it('a launch that completed through its log carries that log when --out is wrong', () => {
  const f = fixture(), unit = launchEvidenceUnit(f.root)
  const refusal = 'REFUSED: Astra requires active GPT lane consent.\nEXIT=1\n'
  writeFileSync(`${f.out}.launch.log`, 'Error: wrong installation selected\n')
  expect(unit.outEvidence(f, { out: null, diagnostics: 'summary' }, refusal))
    .toContain('launch.log contents:\nError: wrong installation selected\n')
  expect(unit.outEvidence(f, { out: refusal, diagnostics: 'summary' }, refusal)).toBe('summary')
})

// Retained read-only contracts: these inspect only the committed published launch recipe.
it('the documented Windows block resolves exactly one node when PATH holds several', () => {
  const block = readFileSync(skillPath, 'utf8')
  expect(block).toMatch(/\$node = \(Get-Command node -CommandType Application -ErrorAction Stop \| Select-Object -First 1\)\.Source/)
  expect(block).not.toMatch(/\$node = \(Get-Command node[^|\n]*\)\.Source/)
})

it('the Windows form detaches with file-backed streams and records launch failures', () => {
  const text = readFileSync(skillPath, 'utf8')
  const block = text.match(/```powershell\r?\n([\s\S]*?)```/)?.[1]
  expect(block).toContain("openSync(log, 'a')")
  expect(block).toContain("openSync(out + '.launch.stdout.log', 'a')")
  expect(block).toContain("stdio: ['ignore', ...fds]")
  expect(block).toContain('detached: true')
  expect(block).toContain('child.unref()')
  expect(block).toContain('-ErrorAction Stop')
  expect(block).toContain('[IO.File]::AppendAllText("${out}.launch.log"')
})

it.each([
  ['C:\\work tree\\', '"C:\\work tree\\\\"'],
  ['C:\\work\\', '"C:\\work\\\\"'],
  ['C:\\work tree\\\\', '"C:\\work tree\\\\\\\\"'],
  ['C:\\work\\\\', '"C:\\work\\\\\\\\"'],
] as const)('Windows legacy argument quoting preserves trailing backslashes in %j', (repo, argument) => {
  const block = readFileSync(skillPath, 'utf8').match(/```powershell\r?\n([\s\S]*?)```/)?.[1]
  const escape = block?.match(/ForEach-Object \{ '"' \+ \(\$_ -replace '([^']+)', '([^']+)'\) \+ '"' \}/)
  expect(escape, 'Windows legacy arguments must double trailing backslashes before quoting').toBeTruthy()
  const [, pattern = '', replacement = ''] = escape ?? []
  expect(`"${repo.replace(new RegExp(pattern), replacement)}"`).toBe(argument)
  expect(block).toContain("(Get-Variable PSNativeCommandArgumentPassing -ValueOnly -ErrorAction SilentlyContinue) -notin @('Standard', 'Windows')")
})

it('failure evidence caps every log tail and distinguishes absent and unreadable files', () => {
  const f = fixture(), unit = lifecycleUnit()
  for (const suffix of ['launch.log', 'shell.stderr.log', 'shell.stdout.log', 'launch.stdout.log']) {
    writeFileSync(`${f.out}.${suffix}`, 'discarded prefix' + 'x'.repeat(4_000))
  }
  const message = unit.launchFailureDiagnostics(f)
  expect(message.match(/\[truncated; last 4000 characters\]\nx{4000}/g)).toHaveLength(4)
  expect(message).not.toContain('discarded prefix')
  rmSync(`${f.out}.launch.log`)
  rmSync(`${f.out}.shell.stderr.log`)
  mkdirSync(`${f.out}.shell.stderr.log`)
  const missing = unit.launchFailureDiagnostics(f)
  expect(missing).toContain('launch.log contents:\nabsent')
  expect(missing).toMatch(/shell.stderr.log contents:\nunreadable: (EISDIR|EACCES|EPERM)/)
})

it('the Windows failure probe is bounded, labelled, and uses the launch environment', () => {
  const f = fixture(), unit = lifecycleUnit()
  f.launchEnv = { ...f.env, DIAGNOSTIC_ENV: 'launch override' }
  const run = vi.fn((program: string, argv: string[]) => {
    expect(program).toBe('powershell.exe')
    expect(argv[3]).toContain('$PSVersionTable.PSVersion')
    expect(argv[3]).toContain('Get-Variable PSNativeCommandArgumentPassing')
    expect(argv[3]).toContain('(Get-Command node -ErrorAction Stop).Source')
    return { status: 0, stdout: 'PSVersionTable.PSVersion=5.1\nPSNativeCommandArgumentPassing=\nnode.Source=node.exe\n' }
  })
  const message = unit.launchFailureDiagnostics(f, { platform: 'win32', run })
  expect(run).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledWith('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expect.any(String)], {
    cwd: f.repo, env: f.launchEnv, encoding: 'utf8', timeout: 3_000, maxBuffer: 16_000, windowsHide: true,
  })
  expect(message).toContain('windowsProbe:\nstatus=0 signal=none error=none\nstdout:\nPSVersionTable.PSVersion=5.1')
  expect(message).toContain('PSNativeCommandArgumentPassing=\nnode.Source=node.exe')
})

it('a failed Windows probe remains diagnostic text and is never run on Linux', () => {
  const f = fixture(), unit = lifecycleUnit()
  const run = vi.fn(() => ({ status: null, error: { code: 'ETIMEDOUT' }, stdout: '', stderr: 'probe stderr' }))
  expect(unit.launchFailureDiagnostics(f, { platform: 'linux', run })).not.toContain('windowsProbe:')
  expect(run).not.toHaveBeenCalled()
  expect(unit.launchFailureDiagnostics(f, { platform: 'win32', run })).toContain('error=ETIMEDOUT\nstdout:\n\nstderr:\nprobe stderr')
  const throwing = () => { throw new Error('probe unavailable') }
  expect(unit.launchFailureDiagnostics(f, { platform: 'win32', run: throwing })).toContain('windowsProbe:\nfailed: probe unavailable')
})

it('successful completion polling does not collect failure evidence', async () => {
  const f = fixture(), unit = lifecycleUnit()
  writeFileSync(f.out, 'done\nEXIT=0\n')
  Object.defineProperty(f, 'launch', { configurable: true, get() { throw new Error('failure diagnostics were evaluated') } })
  expect(await unit.waitForLaunch(f, 100)).toBe('out')
  Object.defineProperty(f, 'launch', { value: undefined })
})

it('completion timeout includes the same labelled failure evidence', async () => {
  const f = fixture(), unit = lifecycleUnit()
  writeFileSync(`${f.out}.shell.stderr.log`, 'completion stderr marker\n')
  const assertion = expect(unit.waitForLaunch(f, 1)).rejects.toThrow('shell.stderr.log contents:\ncompletion stderr marker\n')
  await vi.runAllTimersAsync()
  await assertion
})

it('completion polling waits beyond the old five-second bound for a cold child', async () => {
  const f = fixture(), unit = lifecycleUnit()
  setTimeout(() => writeFileSync(f.out, 'delayed completion\nEXIT=0\n'), 5500)
  const waiting = unit.waitForLaunch(f, 10_000)
  await vi.advanceTimersByTimeAsync(5500)
  expect(await waiting).toBe('out')
  expect(readFileSync(f.out, 'utf8')).toBe('delayed completion\nEXIT=0\n')
})

it('a silent child times out with timing/file diagnostics and is killed before removal', async () => {
  const f = fixture(), unit = lifecycleUnit()
  const shell = unit.runShell(f, '/fixture/shell', [], { env: f.env, shellTimeoutMs: 10_000 })
  unit.children.get(4242)!.exitCode = 0
  unit.children.get(4242)!.emit('exit', 0, null)
  await shell
  writeFileSync(`${f.out}.child.pid`, '4343')
  unit.children.set(4343, Object.assign(new EventEmitter(), { pid: 4343, exitCode: null, signalCode: null }))
  writeFileSync(`${f.out}.launch.log`, '')
  const assertion = expect(unit.waitForLaunch(f, 100)).rejects.toThrow(
    /launch completion timed out; shell=.*shellExitMs=\d+ shellStatus=0.*out\(exists=false bytes=0\).*launchLog\(exists=true bytes=0\).*elapsedMs=\d+/,
  )
  await vi.runAllTimersAsync()
  await assertion
  expect(await unit.cleanupLaunch(f, { graceMs: 0 })).toEqual({ killed: 1 })
})

it('cleanup waits for an incomplete child even after its startup log is readable', async () => {
  const f = fixture(), unit = lifecycleUnit()
  writeFileSync(`${f.out}.child.pid`, '4242')
  writeFileSync(`${f.out}.launch.log`, 'REFUSED: startup marker\n')
  expect(await unit.waitForLaunch(f, 10_000)).toBe('log')
  expect(readFileSync(`${f.out}.launch.log`, 'utf8')).toContain('REFUSED: startup marker')
  let alive = true
  const cleaning = unit.cleanupLaunch(f, { alive: () => alive })
  let settled = false
  void cleaning.then(() => { settled = true })
  await vi.advanceTimersByTimeAsync(20)
  expect(settled).toBe(false)
  writeFileSync(`${f.out}.release`, 'release')
  writeFileSync(`${f.out}.finished`, 'done')
  alive = false
  await vi.runAllTimersAsync()
  expect(await cleaning).toEqual({ killed: 0 })
  expect(existsSync(`${f.out}.finished`)).toBe(true)
})

it('a shell timeout reports its own step and cleanup observes its termination', async () => {
  const f = fixture(), unit = lifecycleUnit()
  const pending = unit.runShell(f, '/fixture/shell', [], { env: f.env, shellTimeoutMs: 100 })
  await vi.advanceTimersByTimeAsync(100)
  expect((await pending).error).toBe('ETIMEDOUT')
  expect(await unit.cleanupLaunch(f, { graceMs: 0 })).toEqual({ killed: 1 })
})

it('a missing launch shell reports ENOENT without needing child cleanup', async () => {
  const f = fixture(), unit = lifecycleUnit()
  const pending = unit.runShell(f, '/fixture/missing', [], { env: f.env, shellTimeoutMs: 1000 })
  const child = unit.children.get(4242)!
  child.exitCode = 1
  child.emit('error', errno('ENOENT'))
  expect((await pending).error).toBe('ENOENT')
  expect(await unit.cleanupLaunch(f)).toEqual({ killed: 0 })
})

it('shell stdout and stderr are regular files rather than inherited pipes', async () => {
  const f = fixture(), unit = lifecycleUnit()
  const pending = unit.runShell(f, '/fixture/shell', [], { env: f.env, shellTimeoutMs: 10_000 })
  const options = unit.calls[0]![2] as { stdio: [string, number, number] }
  expect(options.stdio[0]).toBe('ignore')
  // The fake child writes through the actual supplied descriptors, never an inherited pipe.
  writeFileSync(options.stdio[1], 'stdout\n')
  writeFileSync(options.stdio[2], 'stderr\n')
  unit.children.get(4242)!.emit('exit', 0, null)
  expect((await pending).status).toBe(0)
  expect(readFileSync(`${f.out}.shell.stdout.log`, 'utf8')).toBe('stdout\n')
  expect(readFileSync(`${f.out}.shell.stderr.log`, 'utf8')).toBe('stderr\n')
})

it('cleanup reports a surviving child instead of removing its directory', async () => {
  const f = fixture(), unit = lifecycleUnit()
  writeFileSync(`${f.out}.child.pid`, '4242')
  const assertion = expect(unit.cleanupLaunch(f, { graceMs: 0, killWaitMs: 30, terminate: () => {}, alive: () => true }))
    .rejects.toThrow(/fixture children still alive/)
  await vi.runAllTimersAsync()
  await assertion
  expect(existsSync(f.root)).toBe(true)
})

it('Windows tree cleanup targets the recorded PID before its cold descendants can be orphaned', async () => {
  const f = fixture(), unit = lifecycleUnit(), pid = 4242
  const children = new Set([pid, 4343])
  writeFileSync(`${f.out}.child.pid`, String(pid))
  const run = vi.fn((_command: string, argv: string[]) => {
    children.delete(Number(argv[1]))
    if (argv.includes('/T')) children.delete(4343)
    return { status: 0 }
  })
  const cleaning = unit.cleanupLaunch(f, { graceMs: 40, killWaitMs: 40, alive: candidate => children.has(candidate),
    terminate: candidate => unit.terminatePid(candidate, { tree: true, run }) })
  await vi.runAllTimersAsync()
  expect(await cleaning).toEqual({ killed: 1 })
  expect(run).toHaveBeenCalledWith('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  })
  expect(children, 'cold descendants must release the fixture before removal').toEqual(new Set())
})

it('failed Windows tree termination retains the fixture with a named failure', () => {
  const f = fixture(), unit = lifecycleUnit()
  // A live table entry forces the taskkill failure branch without probing a host PID.
  unit.children.set(4242, Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }))
  expect(() => unit.terminatePid(4242, { tree: true, run: () => ({ status: 1, error: { code: 'ESPAWN' } }) }))
    .toThrow(/fixture process-tree termination failed:.*error=ESPAWN/)
  expect(existsSync(f.root)).toBe(true)
})

it('Windows tree cleanup accepts a PID that exits before taskkill finds it', () => {
  expect(() => lifecycleUnit().terminatePid(4242, { tree: true, run: () => ({ status: 128 }) })).not.toThrow()
})

it('partial output is not complete until its EXIT line arrives', async () => {
  const f = fixture(), unit = lifecycleUnit()
  writeFileSync(f.out, 'partial\n')
  expect(unit.completed(f.out)).toBeNull()
  const waiting = unit.waitForLaunch(f, 15_000)
  writeFileSync(f.out, 'done\nEXIT=0\n')
  await vi.runAllTimersAsync()
  expect(await waiting).toBe('out')
})

it('isAlive treats a pid that exits between the signal probe and the /proc read (ESRCH) as gone', () => {
  expect(lifecycleUnit().isAlive(4242, linuxStat(() => { throw errno('ESRCH') }))).toBe(false)
})
it('isAlive keeps ENOENT as gone and rethrows any other /proc read error', () => {
  const { isAlive } = lifecycleUnit()
  expect(isAlive(4242, linuxStat(() => { throw errno('ENOENT') }))).toBe(false)
  expect(() => isAlive(4242, linuxStat(() => { throw errno('EACCES') }))).toThrow(/EACCES/)
})
it('isAlive reads the state after the last parenthesis of /proc/<pid>/stat', () => {
  const { isAlive } = lifecycleUnit()
  expect(isAlive(4242, linuxStat(() => '4242 (node) Z 1 4242'))).toBe(false)
  expect(isAlive(4242, linuxStat(() => '4242 (no) de) S 1 4242'))).toBe(true)
})
it('isAlive returns false on a failed signal probe without reading /proc', () => {
  const readStat = vi.fn(() => '4242 (node) S 1 4242')
  expect(lifecycleUnit().isAlive(4242, { platform: 'linux', probe: () => { throw errno('ESRCH') }, readStat })).toBe(false)
  expect(readStat).not.toHaveBeenCalled()
})
it('isAlive reads a dead (X) state as gone', () => {
  expect(lifecycleUnit().isAlive(4242, linuxStat(() => '4242 (node) X 1 4242'))).toBe(false)
})
it('isAlive rethrows every /proc read error other than ENOENT and ESRCH', () => {
  for (const code of ['EPERM', 'EMFILE', 'EIO']) {
    expect(() => lifecycleUnit().isAlive(4242, linuxStat(() => { throw errno(code) })), code).toThrow(code)
  }
})
it('isAlive never reads /proc off Linux', () => {
  const readStat = vi.fn(() => '4242 (node) Z 1 4242')
  for (const platform of ['darwin', 'win32']) {
    expect(lifecycleUnit().isAlive(4242, { platform, probe: () => true, readStat })).toBe(true)
  }
  expect(readStat).not.toHaveBeenCalled()
})
