// Integration: real Node signal exit outcomes, V8 child coverage and canonical URLs require OS processes.
import { strict as assert } from 'node:assert'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, it } from 'vitest'
import coverageModule, { disableChildProcessCoverage, enableChildProcessCoverage } from '../child-process-coverage-provider.mjs'

const roots: string[] = []
const instruments: ReturnType<typeof enableChildProcessCoverage>[] = []
const children = new Set<ChildProcess>()
afterEach(async () => {
  for (const child of children) {
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  children.clear()
  for (const instrument of instruments.splice(0)) disableChildProcessCoverage(instrument)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'wt-coverage-integration-'))
  roots.push(root)
  mkdirSync(join(root, '.lane'))
  return root
}

async function owner(root: string, ending = 'setInterval(() => {}, 1000)', before = '') {
  const module = new URL('../child-process-coverage-lifecycle.mjs', import.meta.url).href
  const source = `import { enableChildProcessCoverage } from ${JSON.stringify(module)};
    ${before}; const instrument = enableChildProcessCoverage(${JSON.stringify(root)});
    ${ending}; console.log(instrument.directory)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: root,
    env: { HOME: root, USERPROFILE: root, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: root, NPM_CONFIG_PREFIX: root, NODE_V8_COVERAGE: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.add(child)
  const exited = once(child, 'exit')
  child.once('exit', () => children.delete(child))
  const directory = await new Promise<string>((resolve, reject) => {
    let output = ''
    child.once('error', reject)
    child.once('exit', (code, signal) => reject(new Error(`coverage owner exited before ready: ${code}/${signal}`)))
    child.stdout.on('data', (chunk) => {
      output += String(chunk)
      if (output.includes('\n')) resolve(output.trim().split('\n')[0]!)
    })
  })
  return { child, directory, exited }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
  it.skipIf(process.platform === 'win32')(`cleans on ${signal} while retaining the ${signal} exit outcome`, async () => {
    const { child, directory, exited } = await owner(scratch())
    child.kill(signal)
    assert.deepEqual(await exited, [null, signal])
    assert.equal(existsSync(directory), false, `${signal} owner must remove its coverage directory`)
  })
}

it('cleans on normal exit without changing a nonzero exit code', async () => {
  const { directory, exited } = await owner(scratch(), 'process.exitCode = 7')
  assert.deepEqual(await exited, [7, null])
  assert.equal(existsSync(directory), false, 'normal exit must remove its coverage directory')
})

it.skipIf(process.platform === 'win32')('preserves a pre-existing one-shot signal handler and its exit code', async () => {
  const { child, directory, exited } = await owner(scratch(), 'setInterval(() => {}, 1000)', "process.once('SIGTERM', () => process.exit(17))")
  child.kill('SIGTERM')
  assert.deepEqual(await exited, [17, null])
  assert.equal(existsSync(directory), false, 'handled signal must still clean coverage')
})

it.skipIf(process.platform === 'win32')('keeps coverage available when an application handles a signal and continues', async () => {
  const { child, directory, exited } = await owner(scratch(),
    "process.stdin.resume(); process.stdin.once('data', () => process.exit(0))",
    "process.on('SIGTERM', () => console.log('handled'))")
  const handled = once(child.stdout!, 'data')
  child.kill('SIGTERM')
  assert.equal(String((await handled)[0]).trim(), 'handled')
  assert.equal(existsSync(directory), true, 'a handled signal must not destroy an ongoing coverage run')
  child.stdin!.end('finish\n')
  assert.deepEqual(await exited, [0, null])
  assert.equal(existsSync(directory), false)
})

const deferringLibrary = `process.on('SIGTERM', function library() {
  if (process.listenerCount('SIGTERM') !== 1) return
  process.removeListener('SIGTERM', library); process.kill(process.pid, 'SIGTERM') })`

for (const order of ['before', 'after'] as const) {
  it.skipIf(process.platform === 'win32')(`a sole-listener re-raising library registered ${order} coverage still dies of SIGTERM`, async () => {
    const keepAlive = 'setInterval(() => {}, 1000)'
    const { child, directory, exited } = order === 'before'
      ? await owner(scratch(), keepAlive, deferringLibrary)
      : await owner(scratch(), `${deferringLibrary}; ${keepAlive}`)
    child.kill('SIGTERM')
    assert.deepEqual(await exited, [null, 'SIGTERM'], 'SIGTERM must not be swallowed by mutual deferral')
    assert.equal(existsSync(directory), false, 'the SIGTERM run must remove its coverage directory')
  }, 5_000)
}

it('cleans on normal exit even when an earlier exit listener ends the process', async () => {
  const { directory, exited } = await owner(scratch(), 'process.exitCode = 7', "process.on('exit', () => process.exit(7))")
  assert.deepEqual(await exited, [7, null])
  assert.equal(existsSync(directory), false, 'an earlier exit listener must not skip coverage cleanup')
})

it('still captures real child V8 output, with metadata outside the JSON population', () => {
  const root = scratch()
  const instrument = enableChildProcessCoverage(root)
  instruments.push(instrument)
  const result = spawnSync(process.execPath, ['-e', 'console.log(6 * 7)'], { env: process.env, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), '42')
  const entries = readdirSync(instrument.directory).filter((file) => file.endsWith('.json'))
  assert.ok(entries.length > 0)
  for (const entry of entries) assert.ok(Array.isArray(JSON.parse(readFileSync(join(instrument.directory, entry), 'utf8')).result))
  assert.equal(entries.includes('.owner'), false)
})

it.each([false, true])('merges real child-only script coverage and never parses the owner record as V8 output (symlinked root: %s)', async (linked) => {
  const target = scratch()
  const root = linked ? join(scratch(), 'linked-root') : target
  if (linked) symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir')
  const executable = join(root, 'child-only.mjs')
  writeFileSync(executable, 'console.log(21 * 2)')
  // Node resolves ESM entrypoint symlinks, including macOS temporary-directory aliases.
  const canonicalExecutable = realpathSync(executable)
  const instrument = enableChildProcessCoverage(root)
  instruments.push(instrument)
  assert.equal(spawnSync(process.execPath, [executable], { env: process.env }).status, 0)
  writeFileSync(join(instrument.directory, '.owner'), 'deliberately not JSON')
  const provider = await coverageModule.getProvider()
  const base = Object.getPrototypeOf(Object.getPrototypeOf(provider))
  const original = base.generateCoverage
  const merged: unknown[] = []
  const included: string[] = []
  const map = { merge: (value: unknown) => merged.push(value) }
  base.generateCoverage = async () => map
  Object.assign(provider, {
    childInstrument: instrument,
    ctx: { logger: { warn: () => assert.fail('owner metadata must not be parsed as coverage') } },
    isIncluded: (file: string) => { included.push(file); return file === canonicalExecutable },
    convertCoverage: async (value: unknown) => value,
  })
  try {
    assert.equal(await provider.generateCoverage({}), map)
    assert.deepEqual(included, [canonicalExecutable], 'V8 must report the canonical child script path')
    assert.equal(merged.length, 1, 'the included child script must be merged')
    const result = (merged[0] as { result: { url: string, functions: { ranges: { count: number }[] }[] }[] }).result
    assert.equal(result[0]!.url, pathToFileURL(canonicalExecutable).href)
    assert.ok(result[0]!.functions.some((fn) => fn.ranges.some((range) => range.count > 0)))
    assert.equal(existsSync(instrument.directory), false)
  } finally {
    if (original === undefined) delete base.generateCoverage
    else base.generateCoverage = original
  }
})
