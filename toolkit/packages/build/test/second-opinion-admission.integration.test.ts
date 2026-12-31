// Integration: these cases exercise real worker failure/drain and OS signal containment.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { containmentLoader, admissionTestPlatform, policyCause } from './helpers/admission-platform.js'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { fileEvent } from './helpers/file-event.js'

const CLI = process.env.WT_SECOND_OPINION_TEST_CLI ?? fileURLToPath(new URL('../../../../plugin/bin/wt-second-opinion.mjs', import.meta.url))
const roots: string[] = []
const policyIt = it.skipIf(admissionTestPlatform !== 'linux')
const ceiling = process.env.WT_SECOND_OPINION_TEST_CLI ? Number(process.env.WT_SECOND_OPINION_TEST_CONTAINMENT_CEILING_MS ?? 30_000) : 30_000
if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling > 30_000) throw new Error('red-proof containment ceiling must be a positive integer no greater than 30000 ms')
afterEach(() => { for (const root of roots.splice(0)) { restore(root); rmSync(root, { recursive: true, force: true }) } })

function restore(file: string) {
  if (!existsSync(file)) return
  const stat = lstatSync(file)
  if (stat.isSymbolicLink()) return
  chmodSync(file, stat.isDirectory() ? 0o700 : 0o600)
  if (stat.isDirectory()) for (const name of readdirSync(file)) restore(join(file, name))
}

function fixture(source: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'admission-containment-')))
  roots.push(root)
  const repo = join(root, 'repo'), request = join(repo, 'request.md'), out = join(root, 'out.log')
  mkdirSync(repo); mkdirSync(join(root, 'temp')); mkdirSync(join(root, 'config'))
  writeFileSync(request, 'Review this repository.'); writeFileSync(out, 'OLD\nEXIT=0\n')
  const module = join(root, 'policy # space.mjs'), marker = join(root, 'launch.json'), loader = join(root, 'loader.mjs')
  writeFileSync(module, source)
  const stub = `import { writeFileSync } from 'node:fs'; export const createSecondOpinionDependencies = () => ({});
    export function runSecondOpinion(options) { writeFileSync(${JSON.stringify(marker)}, 'launched'); writeFileSync(options.out, 'STUB LAUNCH\\nEXIT=0\\n'); return 0 }`
  writeFileSync(loader, `export async function load(url, context, next) {
    if (url.endsWith('/lib/second-opinion-core.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(stub)} };
    return next(url, context);
  }`)
  const env = { ...sealedPluginCliEnv(root), CLAUDE_CONFIG_DIR: join(root, 'config'), TMPDIR: join(root, 'temp'), TMP: join(root, 'temp'), TEMP: join(root, 'temp'),
    WT_SECOND_OPINION_ADMISSION: module, WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS: '5000' }
  const args = ['--loader', pathToFileURL(loader).href, ...containmentLoader(root), CLI, '--request', request, '--out', out, '--repo', repo]
  return { root, repo, request, out, module, marker, args, env }
}

// Real detached failures must be observed during Node's drain, after a provisional null verdict.
// Real clean/crashing exits and a blocked worker must be contained before dispatch.
it.each([
  ['detached rejection plus null', 'export default () => { Promise.reject(new Error("detached failed")); return null }', 'detached failed'],
  ['import detached rejection plus null', 'Promise.reject(new Error("import detached failed")); export default () => null', 'import detached failed'],
  ['late callback exception plus null', 'export default () => { setTimeout(() => { throw new Error("late failed") }, 20); return null }', 'late failed'],
  ['clean worker exit without verdict', 'export default () => { process.exit(0) }', 'without a verdict'],
  ['worker crash', 'export default () => { process.exit(7) }', 'admission worker exited with code 7'],
  ['synchronous infinite loop', 'export default () => { while (true) {} }', 'timed out after 100 ms'],
])('contains %s before dispatch', (_kind, source, cause) => {
  const f = fixture(source)
  f.env.WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS = cause.startsWith('timed out') ? '100' : '5000'
  const result = spawnSync(process.execPath, f.args, { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: ceiling, killSignal: 'SIGKILL' })
  expect((result.error as NodeJS.ErrnoException | undefined)?.code, `containment ceiling exceeded (${ceiling} ms): refusal CLI did not return\n${result.stderr}`).not.toBe('ETIMEDOUT')
  expect(result.status).toBe(3)
  expect(existsSync(f.marker)).toBe(false)
  expect(result.stderr).toContain('WT_SECOND_OPINION_ADMISSION')
  expect(result.stderr).toContain(policyCause(cause))
  const output = readFileSync(f.out, 'utf8')
  expect(output).toContain('REFUSED: WT_SECOND_OPINION_ADMISSION')
  expect(output).toContain(policyCause(cause))
  expect(output.endsWith('\nEXIT=3\n')).toBe(true)
}, 35_000)

// Real module evaluation and a pending callback are different worker liveness
// states. Keep both end-to-end assertions beside the synthetic deadline locks.
it.each([
  ['promise', 'export default () => new Promise(() => {})'],
  ['top-level await', 'await new Promise(() => {}); export default () => null'],
])('contains a never-settling %s before dispatch', (_kind, source) => {
  const f = fixture(source)
  f.env.WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS = '100'
  const result = spawnSync(process.execPath, f.args, { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: ceiling, killSignal: 'SIGKILL' })
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT')
  expect(result.status).toBe(3)
  expect(existsSync(f.marker)).toBe(false)
  expect(result.stderr).toContain(policyCause('timed out'))
  expect(readFileSync(f.out, 'utf8')).toContain('REFUSED: WT_SECOND_OPINION_ADMISSION')
  expect(readFileSync(f.out, 'utf8')).toContain(policyCause('timed out'))
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
}, 35_000)

// These complement the doubled worker-error publication cases: Node must actually
// surface each detached failure while the policy promise is still pending.
it.each([
  ['uncaught exception', 'setTimeout(() => { throw new Error("callback failed") }, 5)'],
  ['unhandled rejection', 'setTimeout(() => { Promise.reject(new Error("callback failed")) }, 5)'],
])('drains a pending policy %s into a terminal refusal', (_kind, callback) => {
  const f = fixture(`export default () => { ${callback}; return new Promise(() => {}) }`)
  const result = spawnSync(process.execPath, f.args, { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: ceiling, killSignal: 'SIGKILL' })
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT')
  expect(result.status).toBe(3)
  expect(existsSync(f.marker)).toBe(false)
  expect(result.stderr).toContain('WT_SECOND_OPINION_ADMISSION')
  expect(result.stderr).toContain(policyCause('callback failed'))
  expect(readFileSync(f.out, 'utf8')).toContain('REFUSED: WT_SECOND_OPINION_ADMISSION')
  expect(readFileSync(f.out, 'utf8')).toContain(policyCause('callback failed'))
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
}, 35_000)

// SIGKILL cannot be doubled here: the invariant is the durable pending file after caller death.
policyIt.each(['module import', 'policy call'])('publishes pending before a synchronous hang in %s', async kind => {
  const witness = `writeFileSync(new URL('./pending-copy', import.meta.url), readFileSync(new URL('./out.log', import.meta.url), 'utf8')); renameSync(new URL('./pending-copy', import.meta.url), new URL('./pending-seen', import.meta.url)); while (true) {}`
  const source = kind === 'module import' ? `${witness}; export default () => null` : `export default () => { ${witness} }`
  const f = fixture(`import { readFileSync, renameSync, writeFileSync } from 'node:fs'; ${source}`)
  const child = spawn(process.execPath, f.args, { cwd: f.repo, env: f.env, stdio: 'ignore' })
  const closed = once(child, 'close')
  const entered = fileEvent(f.root, () => existsSync(join(f.root, 'pending-seen')), { child, description: 'pending-seen' })
  try {
    await Promise.race([entered.promise, closed.then(() => { throw new Error('policy exited before entry') })])
    expect(readFileSync(join(f.root, 'pending-seen'), 'utf8')).toContain('PENDING: WT_SECOND_OPINION_ADMISSION')
  } finally { entered.close(); child.kill('SIGKILL'); await closed }
  expect(child.signalCode).toBe('SIGKILL')
  expect(readFileSync(f.out, 'utf8')).toContain('PENDING: WT_SECOND_OPINION_ADMISSION')
  expect(readFileSync(f.out, 'utf8').includes('EXIT=')).toBe(false)
  expect(existsSync(f.marker)).toBe(false)
})
