// Integration: the cases below execute the published shell/Node bootstrap or observe real OS process lifecycle behavior.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileEvent } from './helpers/file-event.js'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error executable .mjs test companion
import { cleanupLaunch, documentedLaunch, launchFixture, outEvidence, pluginRoot, skillPath, windowsShortPath } from '../../../scripts/second-opinion-launch-e2e.mjs'
// @ts-expect-error executable .mjs test companion
import { completed, launchDiagnostics, runShell, waitForLaunch } from '../../../scripts/second-opinion-launch-lifecycle.mjs'

// Cover shell startup, cold-child completion, and the ready/release cleanup regression.
vi.setConfig({ testTimeout: process.platform === 'win32' ? 240_000 : 60_000,
  hookTimeout: process.platform === 'win32' ? 45_000 : 20_000 })

const REFUSAL = 'REFUSED: Astra requires active GPT lane consent.\nEXIT=1\n'
const fixtures: ReturnType<typeof launchFixture>[] = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await cleanupLaunch(f)
    rmSync(f.root, { recursive: true, force: true })
  }
})

function fixture() {
  const f = launchFixture()
  fixtures.push(f)
  return f
}

function stub(source: string) {
  const f = fixture()
  mkdirSync(join(f.plugin, 'bin'))
  writeFileSync(join(f.plugin, 'bin/wt-second-opinion.mjs'), source)
  return f
}

function shell(f: ReturnType<typeof fixture>, source: string, shellTimeoutMs = 10_000) {
  return runShell(f, process.execPath, ['--input-type=module', '-e', source], { env: f.env, shellTimeoutMs })
}

// Integration reason: execute a failing Bash block and retain the actual shell descriptors and command diagnostics.
it.skipIf(process.platform !== 'linux')('a failed documented shell includes labelled stderr contents and launch evidence', async () => {
  const f = fixture()
  const skill = join(f.root, 'failing-skill.md')
  const command = "printf '%s\\n' 'diagnostic stdout marker'\nprintf '%s\\n' 'diagnostic stderr marker' >&2\nexit 1\n"
  writeFileSync(skill, '```bash\n' + command + '```\n')
  writeFileSync(`${f.out}.launch.log`, 'launch failure marker\n')
  writeFileSync(`${f.out}.launch.stdout.log`, 'child stdout marker\n')
  const message = await documentedLaunch(f, { skill }).then(() => '', (error: Error) => error.message)
  expect(message).toContain('launch shell failed; shell=/bin/bash')
  expect(message).toContain('shell.stderr.log contents:\ndiagnostic stderr marker\n')
  expect(message).toContain('shell.stdout.log contents:\ndiagnostic stdout marker\n')
  expect(message).toContain('launch.log contents:\nlaunch failure marker\n')
  expect(message).toContain('launch.stdout.log contents:\nchild stdout marker\n')
  expect(message).toContain(`shellSpawn=${JSON.stringify({ program: '/bin/bash', argv: f.launch.args })}`)
  expect(message).toContain(`command:\n${command}\nprintf`)
  expect(message).toContain(`process.execPath=${JSON.stringify(process.execPath)} process.version=${process.version}`)
  expect(message).toContain('out(exists=false bytes=0) launchLog(exists=true bytes=22)')
  expect(message).not.toContain('windowsProbe:')
  if (process.env.WT_LAUNCH_DIAGNOSTIC_SAMPLE === '1') console.log(message)
})

// Integration reason: the published shell/bootstrap/CLI success path must avoid collecting failure-only evidence.
it('a successful documented launch never reads failure-only command evidence', async () => {
  const f = fixture()
  let evidenceReads = 0
  // Count the read and still answer it: a launch that really fails must keep its own diagnostics.
  Object.defineProperty(f, 'launch', { configurable: true, set(step: { command: string }) {
    const { command } = step
    Object.defineProperty(step, 'command', { get() { evidenceReads += 1; return command } })
    Object.defineProperty(f, 'launch', { configurable: true, writable: true, value: step })
  } })
  const result = await documentedLaunch(f, { env: { WT_PLUGIN_ROOT: pluginRoot } })
  expect(evidenceReads, 'failure evidence was read on success').toBe(0)
  expect(result.out, outEvidence(f, result, REFUSAL)).toBe(REFUSAL)
})

// Integration reason: Node's actual missing-entry startup error must survive detached shell launch.
it('the documented launch preserves a missing CLI startup error beside --out', async () => {
  const f = fixture()
  const result = await documentedLaunch(f)
  expect(result.out, result.diagnostics).toBeNull()
  expect(existsSync(`${f.out}.launch.log`), `documented launch must preserve startup diagnostics beside --out; ${result.diagnostics}`).toBe(true)
  expect(result.log, result.diagnostics).toMatch(/MODULE_NOT_FOUND|Cannot find module/)
})

// Integration reason per row: real ESM import resolution and syntax failures happen before the CLI can publish --out.
it.each([
  ['missing import', "import './missing-dependency.mjs'", /MODULE_NOT_FOUND|Cannot find module/],
  ['syntax error in an import', "import './bad.mjs'", /SyntaxError/],
] as const)('the documented launch preserves a %s before --out can be written', async (_name, source, error) => {
  const f = stub(source)
  writeFileSync(join(f.plugin, 'bin/bad.mjs'), 'export const = broken')
  const result = await documentedLaunch(f)
  expect(result.out, result.diagnostics).toBeNull()
  expect(result.log, result.diagnostics).toMatch(error)
})

// Integration reason: the published recipe must invoke the real CLI and enforce the isolated profile's consent refusal.
it('the documented launch runs the real CLI with a sealed no-consent profile', async () => {
  const f = fixture()
  const result = await documentedLaunch(f, { env: { WT_PLUGIN_ROOT: pluginRoot } })
  expect(result.out, outEvidence(f, result, REFUSAL)).toBe(REFUSAL)
})

// Integration reason: native PATH lookup by nohup must report the absence of the Node executable.
it.skipIf(process.platform !== 'linux')('the documented launch captures a missing node executable', async () => {
  const f = fixture()
  const bin = join(f.root, 'bin')
  mkdirSync(bin)
  for (const tool of ['setsid', 'nohup']) symlinkSync(`/usr/bin/${tool}`, join(bin, tool))
  const result = await documentedLaunch(f, { env: { PATH: bin } })
  expect(result.out, result.diagnostics).toBeNull()
  expect(result.log, result.diagnostics).toMatch(/node/)
  expect(result.log, result.diagnostics).toMatch(/No such file|not found/)
})

// Integration reason: actual child stdout/stderr must survive the platform's detached file-backed launch.
it('the documented launch captures stdout as well as stderr before the CLI writes --out', async () => {
  const f = stub("console.log('startup stdout'); console.error('REFUSED: startup stderr')")
  const result = await documentedLaunch(f)
  expect(result.out, result.diagnostics).toBeNull()
  if (process.platform === 'win32') {
    expect(readFileSync(`${f.out}.launch.stdout.log`, 'utf8'), result.diagnostics).toContain('startup stdout')
  } else expect(result.log, result.diagnostics).toContain('startup stdout')
  expect(result.log, result.diagnostics).toContain('REFUSED: startup stderr')
})

function registry(f: ReturnType<typeof fixture>, entries: unknown[]) {
  mkdirSync(join(f.config, 'plugins'), { recursive: true })
  writeFileSync(join(f.config, 'plugins/installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'workflow-toolbox@test': entries },
  }))
}

// Integration reason: executing previously loaded skill text must resolve a changed on-disk installation registry.
it('loaded skill text resolves an updated registry after its old plugin root is removed', async () => {
  const f = fixture()
  const loaded = join(f.root, 'loaded-skill.md')
  writeFileSync(loaded, readFileSync(skillPath, 'utf8'))
  registry(f, [{ scope: 'user', installPath: f.plugin }])
  rmSync(f.plugin, { recursive: true })
  registry(f, [{ scope: 'user', installPath: pluginRoot }])
  const result = await documentedLaunch(f, { skill: loaded, env: { WT_PLUGIN_ROOT: undefined } })
  expect(result.out, outEvidence(f, result, REFUSAL)).toBe(REFUSAL)
})

// Integration reason per scope: the published bootstrap must select the right real installation before invoking Node.
it.each(['project', 'local'])('the current %s installation ranks above user and unrelated project entries', async (scope) => {
  const f = fixture()
  registry(f, [
    { scope, projectPath: f.config, installPath: f.plugin },
    { scope: 'user', installPath: f.plugin },
    { scope, projectPath: f.root, installPath: pluginRoot },
  ])
  const result = await documentedLaunch(f, { env: { WT_PLUGIN_ROOT: undefined } })
  expect(result.out, outEvidence(f, result, REFUSAL)).toBe(REFUSAL)
})

// Integration reason: Windows' actual 8.3 filesystem alias must match PowerShell's long-spelled child cwd.
it.skipIf(process.platform !== 'win32')('a project entry spelled with 8.3 short names applies to its long-named working directory', async (ctx) => {
  // PowerShell starts a child in the long spelling of its cwd; a registry or a runner TEMP can hold the 8.3 one.
  const f = fixture()
  const short = windowsShortPath(f.root)
  if (short === f.root) ctx.skip('this volume generates no 8.3 short names')
  registry(f, [
    { scope: 'user', installPath: f.plugin },
    { scope: 'project', projectPath: short, installPath: pluginRoot },
  ])
  const result = await documentedLaunch(f, { env: { WT_PLUGIN_ROOT: undefined } })
  expect(result.out, outEvidence(f, result, REFUSAL)).toBe(REFUSAL)
})

// Integration reason: a selected missing real CLI must fail at startup rather than execute another installation.
it('a broken selected installation refuses with diagnostics rather than falling back', async () => {
  const f = fixture()
  registry(f, [{ scope: 'user', installPath: pluginRoot }])
  const result = await documentedLaunch(f)
  expect(result.out, result.diagnostics).toBeNull()
  expect(result.log, result.diagnostics).toContain('wt-second-opinion.mjs')
  expect(result.log, result.diagnostics).toMatch(/MODULE_NOT_FOUND|Cannot find module/)
})

// Integration reason: execute the published macOS nohup recipe and observe Node's real startup failure.
it.skipIf(process.platform === 'win32')('the stock macOS nohup launch form also captures a missing CLI', async () => {
  const result = await documentedLaunch(fixture(), { platform: 'darwin' })
  expect(result.out, result.diagnostics).toBeNull()
  expect(result.log, result.diagnostics).toMatch(/MODULE_NOT_FOUND|Cannot find module/)
})

// Integration reason: an unreaped kernel zombie is the subject; a fake state is separately covered by unit tests.
it.skipIf(process.platform !== 'linux')('cleanup treats a real unreaped zombie as exited', async () => {
  const f = fixture()
  const launching = shell(f, '')
  // Keep the event loop paused so libuv cannot reap the exact zombie state under test.
  const deadline = performance.now() + 15_000
  let zombie = false
  while (!zombie && performance.now() < deadline) {
    zombie = /^ Z /.test(readFileSync(`/proc/${f.shellChild.pid}/stat`, 'utf8').split(')').at(-1) ?? '')
    if (!zombie) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  expect(zombie).toBe(true)
  expect(await cleanupLaunch(f, { graceMs: 0, killWaitMs: 0 })).toEqual({ killed: 0 })
  await launching
})

// Integration reason: run the published Node detacher and prove real descriptor ownership lets its parent exit.
it('the Windows detacher exits while its file-backed child remains alive', async () => {
  const f = fixture()
  const text = readFileSync(skillPath, 'utf8')
  const source = text.match(/\$detach = @'\r?\n([\s\S]*?)\r?\n'@/)?.[1]
  expect(source).toBeTruthy()
  const bootstrap = `${f.out}.launch.mjs`
  writeFileSync(bootstrap, `import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
writeFileSync(${JSON.stringify(`${f.out}.child.pid`)}, String(process.pid))
writeFileSync(${JSON.stringify(`${f.out}.ready`)}, 'ready')
while (!existsSync(${JSON.stringify(`${f.out}.release`)})) await setTimeout(10)
console.log('startup stdout'); console.error('startup stderr')
writeFileSync(${JSON.stringify(f.out)}, 'done\\nEXIT=0\\n')`)
  const result = await runShell(f, process.execPath, ['--input-type=module', '-e', source, '--', bootstrap, '--out', f.out], {
    env: f.env, shellTimeoutMs: process.platform === 'win32' ? 60_000 : 10_000,
  })
  expect(result.status, launchDiagnostics(f)).toBe(0)
  const ready = fileEvent(f.root, () => existsSync(`${f.out}.ready`))
  try { await ready.promise } finally { ready.close() }
  expect(existsSync(`${f.out}.ready`), launchDiagnostics(f)).toBe(true)
  expect(completed(f.out), launchDiagnostics(f)).toBeNull()
  writeFileSync(`${f.out}.release`, 'release')
  await waitForLaunch(f, 15_000)
  await cleanupLaunch(f)
  expect(readFileSync(`${f.out}.launch.stdout.log`, 'utf8')).toBe('startup stdout\n')
  expect(readFileSync(`${f.out}.launch.log`, 'utf8')).toBe('startup stderr\n')
})

// Integration reason: PowerShell's native argument passing must preserve a trailing repository separator.
it.skipIf(process.platform !== 'win32')('the documented Windows launch preserves a repository trailing separator', async () => {
  const f = stub(`import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
writeFileSync(args[args.indexOf('--out') + 1], JSON.stringify(args) + '\\nEXIT=0\\n')`)
  f.repo += '\\'
  const result = await documentedLaunch(f)
  expect(JSON.parse(result.out!.split('\n')[0]!), result.diagnostics).toEqual([
    '--request', f.request, '--out', f.out, '--effort', 'low', '--route', 'astra', '--repo', f.repo,
  ])
})

// Integration reason: a real detached child must not hold the parent open after the PID-record write fails.
it('the Windows detacher returns while its child runs when the PID record cannot be written', async () => {
  const f = fixture()
  const source = readFileSync(skillPath, 'utf8').match(/\$detach = @'\r?\n([\s\S]*?)\r?\n'@/)?.[1]
  expect(source).toBeTruthy()
  const bootstrap = `${f.out}.launch.mjs`
  writeFileSync(bootstrap, `import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
writeFileSync(${JSON.stringify(`${f.out}.child.pid`)}, String(process.pid))
writeFileSync(${JSON.stringify(`${f.out}.ready`)}, 'ready')
while (!existsSync(${JSON.stringify(`${f.out}.release`)})) await setTimeout(10)`)
  mkdirSync(`${f.out}.launch.pid`)
  const shellTimeoutMs = process.platform === 'win32' ? 60_000 : 10_000
  try {
    const started = performance.now()
    const result = await runShell(f, process.execPath, ['--input-type=module', '-e', source, '--', bootstrap, '--out', f.out], {
      env: f.env, shellTimeoutMs,
    })
    const elapsedMs = performance.now() - started
    expect(result.error, launchDiagnostics(f)).toBeNull()
    expect(result.status, launchDiagnostics(f)).toBe(1)
    expect(elapsedMs, launchDiagnostics(f)).toBeLessThan(shellTimeoutMs)
    const ready = fileEvent(f.root, () => existsSync(`${f.out}.ready`))
    try { await ready.promise } finally { ready.close() }
    expect(existsSync(`${f.out}.ready`), launchDiagnostics(f)).toBe(true)
    const pid = Number(readFileSync(`${f.out}.child.pid`, 'utf8'))
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(existsSync(`${f.out}.release`)).toBe(false)
    const log = readFileSync(`${f.out}.launch.log`, 'utf8')
    expect(log).toMatch(/EISDIR|EACCES|EPERM/)
    expect(log).toContain('.launch.pid')
  } finally {
    rmSync(`${f.out}.launch.pid`, { recursive: true, force: true })
    writeFileSync(`${f.out}.release`, 'release')
  }
})
