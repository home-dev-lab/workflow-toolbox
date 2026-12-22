import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { sealedSecondOpinionSdk } from './helpers/sealed-second-opinion-provider.js'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { admittingImportPolicy, admissionTestPlatform, containmentLoader, platformRefusal, policyCause, refusingImportPolicy } from './helpers/admission-platform.js'
import { fileEvent } from './helpers/file-event.js'
// @ts-expect-error -- runtime .mjs module intentionally has no declaration file.
import { boundedAdmission } from '../../../../plugin/bin/lib/host/admission.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CLI = process.env.WT_SECOND_OPINION_TEST_CLI ?? join(ROOT, 'plugin/bin/wt-second-opinion.mjs')
// The containment ceiling allows slow startup but still fails a refusal that hangs.
const CONTAINMENT_CEILING_MS = 30_000
// Only a red-proof CLI copy may use a reduced ceiling; normal runs always get 30 s.
const containmentCeiling = process.env.WT_SECOND_OPINION_TEST_CLI
  ? Number(process.env.WT_SECOND_OPINION_TEST_CONTAINMENT_CEILING_MS ?? CONTAINMENT_CEILING_MS)
  : CONTAINMENT_CEILING_MS
if (!Number.isInteger(containmentCeiling) || containmentCeiling < 1 || containmentCeiling > CONTAINMENT_CEILING_MS) {
  throw new Error('red-proof containment ceiling must be a positive integer no greater than 30000 ms')
}
const roots: string[] = []

it.each(['', './policy.mjs'])('rejects module spelling %j before the Windows containment gate', async path => {
  let hostRead = false
  const refusal = await boundedAdmission({ repo: '/fixture', request: '/fixture/request.md' }, {}, {
    moduleVariable: 'WT_SECOND_OPINION_ADMISSION', timeoutVariable: 'WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS',
    admission: { path }, host: { get platform() { hostRead = true; return 'win32' } },
  })
  expect(refusal).toBe('WT_SECOND_OPINION_ADMISSION: must name an absolute ES module path')
  expect(hostRead).toBe(false)
})

// These cases require policy execution or an admitted model; unsupported hosts
// refuse before import and cannot reach their signal/snapshot assertions.
const policyIt = it.skipIf(admissionTestPlatform !== 'linux')
function executionEnvironment(repo: string, env: Record<string, string>) {
  const scratch = join(dirname(repo), 'runtime')
  return { ...env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }
}

it('publishes a named snapshot bound refusal with a terminal nonzero exit', () => {
  const f = fixture()
  const loader = readFileSync(f.loader, 'utf8').replace('export async function load', 'async function originalLoad')
  writeFileSync(f.loader, loader + `
    export async function load(url, context, next) {
      if (url.endsWith('/host/admission-snapshot-budget.mjs')) return {
        format: 'module', shortCircuit: true,
        source: 'import { snapshotBudget as original } from ' + JSON.stringify(url + '?bounded-test') +
          '; export function snapshotBudget(options) { return original({ ...options, limits: { maxBytes: 1 } }) }'
      };
      return originalLoad(url, context, next);
    }`)
  expectRefusal(f, f.module, 'SNAPSHOT_BYTE_LIMIT: 1 bytes', 5000, false)
  expect(readFileSync(f.out, 'utf8')).not.toContain('PENDING:')
})
afterEach(() => {
  for (const root of roots.splice(0)) {
    restoreFixtureScratch(root)
    rmSync(root, { recursive: true, force: true })
  }
})

it('publishes a named Git refusal before policy or model launch', () => {
  const f = fixture()
  writeFileSync(join(f.repo, '.git'), 'gitdir: missing-worktree')
  expectRefusal(f, f.module, 'SNAPSHOT_GIT_FAILED:', 5000, false)
  expect(readFileSync(f.out, 'utf8')).not.toContain('SNAPSHOT_FALLBACK:')
})

it.each(['empty', 'missing'] as const)('publishes a terminal %s snapshot refusal before policy or model launch', mode => {
  const f = fixture('throw new Error("policy must not run")')
  const selection = mode === 'empty' ? [] : [['request.md']]
  if (mode === 'missing') {
    writeFileSync(join(f.repo, 'untracked.md'), 'omitted input')
    writeFileSync(f.request, `Review ${join(f.repo, 'untracked.md')}`)
  }
  const loader = readFileSync(f.loader, 'utf8').replace('export async function load', 'async function originalLoad')
  writeFileSync(f.loader, loader + `
    export async function load(url, context, next) {
      if (url.endsWith('/host/admission-snapshot-git.mjs')) return {
        format: 'module', shortCircuit: true,
        source: ${JSON.stringify(`export async function trackedSnapshotPaths() { return ${JSON.stringify(selection)} }`)}
      };
      return originalLoad(url, context, next);
    }`)
  expectRefusal(f, f.module, mode === 'empty' ? 'SNAPSHOT_EMPTY:' : 'SNAPSHOT_REQUEST_PATH:', 5000, false)
})

it('documents Git tracked-only snapshots and the non-Git fallback in help', () => {
  const f = fixture()
  const result = launch(f, undefined, false, false, ['--help'])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('--repo must be a Git work tree for tracked-only admission snapshots')
  expect(result.stdout).toContain('In Git work trees, only tracked files travel')
  expect(result.stdout).toContain('Only non-Git directories use a named bounded filesystem fallback')
  expect(result.stdout).toContain('copying regular files, directories and internal symlinks while excluding .git at every level')
})

function restoreFixtureScratch(file: string) {
  if (!existsSync(file)) return
  const stat = lstatSync(file)
  if (stat.isSymbolicLink()) return
  // Deliberate SIGKILL tests can leave a frozen snapshot inside this fixture's temp directory.
  chmodSync(file, stat.isDirectory() ? 0o700 : 0o600)
  if (stat.isDirectory()) for (const name of readdirSync(file)) restoreFixtureScratch(join(file, name))
}

function fixture(source = 'export default () => null', temporaryRoot = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(temporaryRoot, 'admission-test-')))
  roots.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo)
  mkdirSync(join(root, 'temp'))
  mkdirSync(join(root, 'config'))
  const request = join(repo, 'request.md')
  writeFileSync(request, 'Review this repository.')
  const module = join(root, 'policy # space.mjs')
  writeFileSync(module, source)
  const marker = join(root, 'launch.json')
  const out = join(root, 'out.log')
  const loader = join(root, 'stub-loader.mjs')
  const stub = `import { writeFileSync } from 'node:fs';
    export const createSecondOpinionDependencies = () => ({});
    export function runSecondOpinion(options, dependencies, env = process.env) {
      writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ repo: options.repo, request: options.request, env }));
      writeFileSync(options.out, 'STUB LAUNCH\\nEXIT=0\\n'); return 0;
    }`
  writeFileSync(loader, `export async function load(url, context, next) {
    if (url.endsWith('/lib/second-opinion-core.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(stub)} };
    return next(url, context);
  }`)
  return { root, repo, request, module, marker, out, loader, platform: process.env.WT_ADMISSION_TEST_PLATFORM }
}

// Only deadline tests use 100 ms: normal admission includes worker startup,
// module import and callback drain, which are slower on cold or busy CI hosts.
function launch(f: ReturnType<typeof fixture>, admission: string | undefined, relative = false, omitRepo = false, extra: string[] = [], timeout = 10_000, admissionTimeout = 5000) {
  const env = sealedPluginCliEnv(f.root)
  Object.assign(env, { CLAUDE_CONFIG_DIR: join(f.root, 'config'), TMPDIR: join(f.root, 'temp'), TMP: join(f.root, 'temp'), TEMP: join(f.root, 'temp') })
  env.WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS = String(admissionTimeout)
  delete env.WT_SECOND_OPINION_ADMISSION
  if (admission !== undefined) env.WT_SECOND_OPINION_ADMISSION = admission
  const args = ['--request', relative ? './request.md' : f.request, '--out', f.out]
  if (!omitRepo) args.push('--repo', relative ? '.' : f.repo)
  return spawnSync(process.execPath, ['--loader', pathToFileURL(f.loader).href, ...containmentLoader(f.root, f.platform), CLI, ...args, ...extra], {
    cwd: f.repo, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  })
}

function expectRefusal(f: ReturnType<typeof fixture>, admission: string, cause: string, admissionTimeout = 5000, executesPolicy = true, ceiling = 10_000) {
  const result = launch(f, admission, false, false, [], ceiling, admissionTimeout)
  expect((result.error as NodeJS.ErrnoException | undefined)?.code,
    `containment ceiling exceeded (${ceiling} ms): refusal CLI did not return\n${result.stderr}`).not.toBe('ETIMEDOUT')
  expect(result.status).toBe(3)
  expect(existsSync(f.marker)).toBe(false)
  expect(result.stderr).toContain('WT_SECOND_OPINION_ADMISSION')
  const expectedCause = executesPolicy ? policyCause(cause) : cause
  expect(result.stderr).toContain(expectedCause)
  const output = readFileSync(f.out, 'utf8')
  expect(output).toContain('REFUSED: WT_SECOND_OPINION_ADMISSION')
  expect(output).toContain(expectedCause)
  expect(output.endsWith('\nEXIT=3\n')).toBe(true)
}

async function interruptAfterPolicyEntry(f: ReturnType<typeof fixture>) {
  const env = sealedPluginCliEnv(f.root)
  Object.assign(env, { CLAUDE_CONFIG_DIR: join(f.root, 'config'), TMPDIR: join(f.root, 'temp'), TMP: join(f.root, 'temp'), TEMP: join(f.root, 'temp'),
    WT_SECOND_OPINION_ADMISSION: f.module, WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS: '5000' })
  const child = spawn(process.execPath, ['--loader', pathToFileURL(f.loader).href, ...containmentLoader(f.root, f.platform), CLI,
    '--request', f.request, '--out', f.out, '--repo', f.repo], { cwd: f.repo, env, stdio: 'ignore' })
  const closed = once(child, 'close')
  try {
    // Interrupt only after the policy actually observes publication, not after a
    // startup-speed sample. The child's close event detects a missing policy entry.
    const entered = fileEvent(f.root, () => existsSync(join(f.root, 'pending-seen')))
    try { await Promise.race([entered.promise, closed.then(() => { throw new Error('policy exited before entry') })]) }
    finally { entered.close() }
    expect(readFileSync(join(f.root, 'pending-seen'), 'utf8')).toContain('PENDING: WT_SECOND_OPINION_ADMISSION')
  } finally {
    child.kill('SIGKILL')
    await closed
  }
  return child
}

function useRealCore(f: ReturnType<typeof fixture>) {
  const binary = join(f.root, 'sealed-provider.mjs')
  writeFileSync(binary, `import fs from 'node:fs';
    const request = process.argv[process.argv.indexOf('--prompt') + 1];
    const repo = process.cwd();
    fs.writeFileSync(process.env.TMPDIR + '/provider-scratch', 'writable');
    fs.writeFileSync(${JSON.stringify(f.marker)}, JSON.stringify({ repo, request, env: process.env }));
    process.stdout.write('SEALED ANSWER');`)
  writeFileSync(f.loader, `export async function load(url, context, next) {
    if (url.endsWith('/lib/sdk-resolution.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(sealedSecondOpinionSdk(binary))} };
    return next(url, context);
  }`)
}

describe('second-opinion fixture canonicalization', () => {
  policyIt('canonicalizes fixture paths beneath a symlinked temporary directory', () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'admission-parent-')))
    roots.push(parent)
    const target = join(parent, 'target')
    const alias = join(parent, 'alias')
    mkdirSync(target)
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const f = fixture(undefined, alias)
    expect(f.root).toBe(realpathSync(f.root))
    expect(launch(f, undefined).status).toBe(0)
    const baseline = JSON.parse(readFileSync(f.marker, 'utf8'))
    expect(launch(f, f.module).status).toBe(0)
    const admitted = JSON.parse(readFileSync(f.marker, 'utf8'))
    expect(admitted.env).toEqual(executionEnvironment(admitted.repo, { ...baseline.env, WT_SECOND_OPINION_ADMISSION: f.module }))
    expect(admitted.repo).not.toBe(baseline.repo)
    expect(admitted.request).not.toBe(baseline.request)
  })
})

const snapshotExecutionScratchLock = () => {
  const f = fixture(`import { writeFileSync } from 'node:fs';
      export default () => { writeFileSync(new URL('./called', import.meta.url), 'called'); return null }`)
  useRealCore(f)
  writeFileSync(f.request, `Read ${f.repo}/request.md`)
  const unsetResult = launch(f, undefined, false, false, ['--route', 'opus'])
  expect(unsetResult.status, unsetResult.stderr).toBe(0)
  const baseline = JSON.parse(readFileSync(f.marker, 'utf8'))
  const admittedResult = launch(f, f.module, false, false, ['--route', 'opus'])
  expect(admittedResult.status, admittedResult.stderr).toBe(0)
  expect(readFileSync(join(f.root, 'called'), 'utf8')).toBe('called')
  const admitted = JSON.parse(readFileSync(f.marker, 'utf8'))
  expect(admitted.repo).not.toBe(baseline.repo)
  expect(admitted.request).not.toBe(baseline.request)
  expect(admitted.request).toContain(`${admitted.repo}/request.md`)
  expect(admitted.request).not.toContain(f.repo)
  expect(existsSync(join(dirname(admitted.repo), 'runtime'))).toBe(false)
  expect(admitted.env).toEqual(executionEnvironment(admitted.repo, { ...baseline.env, WT_SECOND_OPINION_ADMISSION: f.module }))
}

describe('second-opinion CLI admission', () => {
  policyIt('admits a valid policy with delayed import rather than testing worker startup speed', () => {
    const f = fixture('await new Promise(resolve => setTimeout(resolve, 250)); export default () => null')
    const result = launch(f, f.module)
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(f.marker)).toBe(true)
  })

  it('refuses before the unconditional model-launch stub can run', () => {
    const f = fixture('export default () => "policy refuses this repository"')
    expectRefusal(f, f.module, 'policy refuses this repository')
  })

  policyIt('admits with snapshot paths and separate execution scratch', snapshotExecutionScratchLock)

  policyIt.each([false, true])('passes launch paths and env for relative args (omit repo=%s)', (omitRepo) => {
    const f = fixture(`import { writeFileSync } from 'node:fs';
      export default async (input) => { writeFileSync(new URL('./input.json', import.meta.url), JSON.stringify(input)); return null }`)
    const result = launch(f, f.module, true, omitRepo)
    expect(result.status, result.stderr).toBe(0)
    const input = JSON.parse(readFileSync(join(f.root, 'input.json'), 'utf8'))
    const launched = JSON.parse(readFileSync(f.marker, 'utf8'))
    expect({ ...input, env: executionEnvironment(input.repo, input.env) }).toEqual(launched)
    expect(input.repo).not.toBe(f.repo)
    expect(input.request).not.toBe(f.request)
  })

})

function registerWindowsPublicationTests() {
  it('replaces read-only stale success when Windows refuses the first rename', () => {
    const f = fixture('export default () => "policy refuses"')
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    windowsOutputSeam(f)
    expectRefusal(f, f.module, 'policy refuses')
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('restores read-only permissions and cleans its temporary when the Windows retry fails', () => {
    const f = fixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    const mode = statSync(f.out).mode
    windowsOutputSeam(f, true)
    const result = launch(f, f.module)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(statSync(f.out).mode).toBe(mode)
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(existsSync(f.marker)).toBe(false)
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('does not change writable output permissions on a Windows rename denial', () => {
    const f = fixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const mode = statSync(f.out).mode
    windowsOutputSeam(f, true, 'EPERM')
    const result = launch(f, f.module)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(statSync(f.out).mode).toBe(mode)
    expect(existsSync(f.marker)).toBe(false)
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })
}

function windowsOutputSeam(f: ReturnType<typeof fixture>, failRetry = false, denialCode = 'EACCES', failRollback = false) {
  const source = `import * as fs from 'node:fs';
    export * from 'node:fs';
    export function chmodSync(file, mode) {
      if (${failRollback} && !(mode & 0o200)) throw new Error('rollback denied');
      return fs.chmodSync(file, mode);
    }
    export function writeFileSync(file, ...args) {
      if (file === ${JSON.stringify(f.out)}) throw Object.assign(new Error('read-only output'), { code: 'EPERM' });
      return fs.writeFileSync(file, ...args);
    }
    export function renameSync(from, to) {
      if (to === ${JSON.stringify(f.out)}) {
        if (!(fs.statSync(to).mode & 0o200)) throw Object.assign(new Error('read-only rename'), { code: 'EPERM' });
        if (${failRetry}) throw Object.assign(new Error('retry denied'), { code: ${JSON.stringify(denialCode)} });
      }
      return fs.renameSync(from, to);
    }`
  filesystemSeam(f, source, 'win32')
}

describe('second-opinion Windows replacement inode safety', () => {
  it.each(['hard link', 'symlink'])('preserves read-only inode permissions for a %s output', (kind) => {
    const f = fixture()
    const target = join(f.root, 'surviving-output')
    writeFileSync(target, 'OLD\nEXIT=0\n')
    if (kind === 'hard link') linkSync(target, f.out)
    else symlinkSync(target, f.out, 'file')
    chmodSync(target, 0o444)
    const mode = statSync(target).mode
    windowsOutputSeam(f)
    const result = launch(f, f.module)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('read-only rename')
    expect(statSync(target).mode).toBe(mode)
    expect(readFileSync(target, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(lstatSync(f.out).isSymbolicLink()).toBe(kind === 'symlink')
    expect(existsSync(f.marker)).toBe(false)
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('preserves the retry error when restoring read-only permissions also fails', () => {
    const f = fixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    windowsOutputSeam(f, true, 'EACCES', true)
    const result = launch(f, f.module)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(result.stderr).not.toContain('rollback denied')
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(existsSync(f.marker)).toBe(false)
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })
})

function filesystemSeam(f: ReturnType<typeof fixture>, source: string, platform?: string) {
  const loader = readFileSync(f.loader, 'utf8').replace('export async function load', 'async function load')
  writeFileSync(f.loader, loader + `
    export async function windowsLoad(url, context, next) {
      if (url.endsWith('/lib/host/second-opinion-filesystem.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      if (${Boolean(platform)} && url.endsWith('/lib/host/adapter.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(`export const hostAdapter = { platform: ${JSON.stringify(platform)} }`)} };
      return load(url, context, next);
    }
    export { windowsLoad as load };
  `)
}

function forceTemporaryCollision(f: ReturnType<typeof fixture>) {
  const wrapper = `\nfunction writeFileSync(file, text, options) {
    if (file === ${JSON.stringify(f.out)}) throw new Error('forced direct write failure');
    if (options?.flag === 'wx') return collide(file);
    return nativeWriteFileSync(file, text, options);
  }
  function openSync(file, flags, mode) {
    if (flags === 'wx') return collide(file);
    return nativeOpenSync(file, flags, mode);
  }
  function collide(file) {
      nativeWriteFileSync(file, 'FOREIGN REQUEST');
      nativeWriteFileSync(${JSON.stringify(join(f.root, 'collision-path'))}, file);
      throw Object.assign(new Error('collision'), { code: 'EEXIST' });
  }`
  writeFileSync(f.loader, readFileSync(f.loader, 'utf8') + `
    import { readFileSync, openSync as nativeOpenSync } from 'node:fs';
    const originalLoad = load;
    export { collisionLoad as load };
    async function collisionLoad(url, context, next) {
      if (url === ${JSON.stringify(pathToFileURL(CLI).href)}) {
        const source = readFileSync(new URL(url), 'utf8').replace('writeFileSync }', 'writeFileSync as nativeWriteFileSync }').replace('openSync,', '');
        return { format: 'module', shortCircuit: true, source: source + ${JSON.stringify(wrapper)} };
      }
      return originalLoad(url, context, next);
    }
  `)
  writeFileSync(f.loader, readFileSync(f.loader, 'utf8').replace('export async function load', 'async function load'))
}

describe('second-opinion admission round 3 publication', () => {
  it('never unlinks a colliding temporary file it did not create', () => {
    const f = fixture('export default () => "policy refuses"')
    forceTemporaryCollision(f)
    expect(launch(f, f.module).status).toBe(3)
    const collision = readFileSync(join(f.root, 'collision-path'), 'utf8')
    expect(existsSync(collision)).toBe(true)
    expect(readFileSync(collision, 'utf8')).toBe('FOREIGN REQUEST')
    expect(existsSync(f.marker)).toBe(false)
  })

  policyIt.each(['module import', 'policy call'])('publishes pending before a synchronous hang in %s', async (kind) => {
    // Published by rename: the parent wakes on the file's creation and must never read it half written.
    const witness = `writeFileSync(new URL('./pending-copy', import.meta.url), readFileSync(new URL('./out.log', import.meta.url), 'utf8')); renameSync(new URL('./pending-copy', import.meta.url), new URL('./pending-seen', import.meta.url)); while (true) {}`
    const source = kind === 'module import' ? `${witness}; export default () => null` : `export default () => { ${witness} }`
    const f = fixture(`import { readFileSync, renameSync, writeFileSync } from 'node:fs'; ${source}`)
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const result = await interruptAfterPolicyEntry(f)
    expect(result.signalCode).toBe('SIGKILL')
    expect(readFileSync(f.out, 'utf8')).toContain('PENDING: WT_SECOND_OPINION_ADMISSION')
    expect(readFileSync(f.out, 'utf8').includes('EXIT=')).toBe(false)
    expect(existsSync(f.marker)).toBe(false)
  })

  it('refuses a synchronous null result after the deadline', () => {
    const f = fixture('export default () => { const end = Date.now() + 300; while (Date.now() < end) {} return null }')
    expectRefusal(f, f.module, 'timed out', 100)
  })
})

describe('second-opinion pending policy failures', () => {
  it.each([
    ['uncaught exception', 'setTimeout(() => { throw new Error("callback failed") }, 5)'],
    ['unhandled rejection', 'setTimeout(() => { Promise.reject(new Error("callback failed")) }, 5)'],
  ])('publishes refusal for a pending policy %s', (_kind, callback) => {
    const f = fixture(`export default () => { ${callback}; return new Promise(() => {}) }`)
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    expectRefusal(f, f.module, 'callback failed')
  })

  it('refuses before importing when pending publication is impossible', () => {
    const f = fixture(`process.stderr.write('POLICY IMPORTED'); export default () => null`)
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    // Directory chmod does not deny writes on Windows. Inject the actual
    // publication failure while the read-only replacement test uses native fs.
    filesystemSeam(f, `export * from 'node:fs';
      export function writeFileSync() { throw new Error('publication denied') }
      export function openSync() { throw new Error('publication denied') }`)
    const result = launch(f, f.module)
    expect(result.stderr.includes('POLICY IMPORTED')).toBe(false)
    expect(result.stderr).toContain('publication denied')
    expect(result.status).toBe(3)
    expect(existsSync(f.marker)).toBe(false)
  })
})

describe('second-opinion validation preserves request aliases', () => {
  it.each(['same path', 'symlink', 'hard link'])('preserves %s on invalid route', (kind) => {
    const f = fixture()
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    expect(launch(f, f.module, false, false, ['--route', 'invalid']).status).toBe(3)
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(existsSync(f.marker)).toBe(false)
  })
})

describe('second-opinion admission fail-closed module results', () => {
  it.each([
    ['no default export', 'export const admit = () => null', 'default export must be a function'],
    ['non-function default', 'export default null', 'default export must be a function'],
    ['import error', 'throw new Error("import exploded")', 'import exploded'],
    ['syntax error', 'export default ???', 'failed'],
    ['throw', 'export default () => { throw new Error("policy threw") }', 'policy threw'],
    ['rejection', 'export default async () => { throw new Error("policy rejected") }', 'policy rejected'],
    ['undefined', 'export default () => undefined', 'return null or a non-empty string'],
    ['empty string', 'export default () => ""', 'return null or a non-empty string'],
    ['whitespace string', 'export default () => "   "', 'return null or a non-empty string'],
    ['boolean', 'export default () => false', 'return null or a non-empty string'],
    ['number', 'export default () => 0', 'return null or a non-empty string'],
    ['object', 'export default () => ({})', 'return null or a non-empty string'],
  ])('fails closed: %s', (_name, source, cause) => {
    const f = fixture(source)
    expectRefusal(f, f.module, cause)
  })

})

describe('second-opinion admission configuration', () => {
  it.each([
    ['empty', '', 'absolute ES module path'],
    ['relative', './policy.mjs', 'absolute ES module path'],
    ['missing', 'missing.mjs', 'failed'],
  ])('fails closed for a %s module path', (name, value, cause) => {
    const f = fixture()
    expectRefusal(f, name === 'missing' ? join(f.root, value) : value, cause, 5000, name === 'missing')
  })

  it('does not import an unconfigured throwing module', () => {
    const f = fixture(`import { writeFileSync } from 'node:fs';
      writeFileSync(new URL('./touched', import.meta.url), 'imported'); throw new Error('must not import')`)
    expect(launch(f, undefined).status).toBe(0)
    expect(existsSync(join(f.root, 'touched'))).toBe(false)
    expect(readFileSync(f.out, 'utf8')).toBe('STUB LAUNCH\nEXIT=0\n')
    rmSync(f.marker)
    expectRefusal(f, f.module, 'must not import')
    if (admissionTestPlatform === 'linux') expect(readFileSync(join(f.root, 'touched'), 'utf8')).toBe('imported')
    else expect(existsSync(join(f.root, 'touched'))).toBe(false)
  })
})

describe('second-opinion admission completion and identity', () => {
  it.each([
    ['promise', 'export default () => new Promise(() => {})'],
    ['top-level await', 'await new Promise(() => {}); export default () => null'],
  ])('bounds a never-settling %s and replaces stale success', (_name, source) => {
    const f = fixture(source)
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    expectRefusal(f, f.module, 'timed out', 100)
  })

  it('replaces read-only stale success on refusal', () => {
    const f = fixture('export default () => "policy refuses"')
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    expectRefusal(f, f.module, 'policy refuses')
  })

  registerWindowsPublicationTests()

  it('formats unprintable throws and replaces stale success', () => {
    const f = fixture('export default () => { throw Object.create(null) }')
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    expectRefusal(f, f.module, 'unprintable thrown value')
  })

})

describe('second-opinion admission file identity', () => {
  it.each(['same path', 'symlink', 'hard link'])('preserves request when out is %s', (kind) => {
    const f = fixture(`import { writeFileSync } from 'node:fs';
      export default () => { writeFileSync(new URL('./called', import.meta.url), 'called'); return 'refuse' }`)
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    const result = launch(f, f.module)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('--out and --request name the same file')
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(existsSync(join(f.root, 'called'))).toBe(false)
    expect(existsSync(f.marker)).toBe(false)
  })

  policyIt('passes identical canonical repo and request paths to admission and dispatch', () => {
    const f = fixture(`import { writeFileSync } from 'node:fs';
      export default (input) => { writeFileSync(new URL('./input.json', import.meta.url), JSON.stringify(input)); return null }`)
    const canonicalRepo = f.repo
    const canonicalRequest = f.request
    symlinkSync(f.repo, join(f.root, 'repo-link'))
    symlinkSync(f.request, join(f.root, 'request-link'))
    f.repo = join(f.root, 'repo-link')
    f.request = join(f.root, 'request-link')
    expect(launch(f, f.module).status).toBe(0)
    const input = JSON.parse(readFileSync(join(f.root, 'input.json'), 'utf8'))
    expect({ ...input, env: executionEnvironment(input.repo, input.env) }).toEqual(JSON.parse(readFileSync(f.marker, 'utf8')))
    expect(input.repo).not.toBe(canonicalRepo)
    expect(input.request).not.toBe(canonicalRequest)
  })
})

it.each(['native', 'darwin', 'win32'])('platform containment contract: %s', platform => {
  const f = fixture(refusingImportPolicy)
  f.platform = platform
  const host = platform === 'native' ? process.platform : platform
  const result = launch(f, f.module)
  const cause = host === 'linux' ? 'policy refuses' : platformRefusal(host)
  expect(result.status, result.stderr).toBe(3)
  expect(result.stderr).toContain(`wt-second-opinion: WT_SECOND_OPINION_ADMISSION: ${cause}\n`)
  expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: WT_SECOND_OPINION_ADMISSION: ${cause}\nEXIT=3\n`)
  expect(existsSync(f.marker)).toBe(false)
  expect(existsSync(join(f.root, 'policy-imported'))).toBe(host === 'linux')
})

it.each(['darwin', 'win32'])('platform containment contract: %s refuses even an admitting policy before import', platform => {
  const f = fixture(admittingImportPolicy)
  f.platform = platform
  const result = launch(f, f.module)
  const refusal = `WT_SECOND_OPINION_ADMISSION: ${platformRefusal(platform)}`
  expect(result.status, result.stderr).toBe(3)
  expect(result.stderr).toContain(`wt-second-opinion: ${refusal}\n`)
  expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
  expect(existsSync(f.marker)).toBe(false)
  expect(existsSync(join(f.root, 'policy-imported'))).toBe(false)
})

it.each(['darwin', 'win32'])('unit containment gate refuses %s without starting its host', async platform => {
  const refusal = await boundedAdmission({ repo: '/fixture', request: '/fixture/request.md' }, {}, {
    moduleVariable: 'WT_SECOND_OPINION_ADMISSION', timeoutVariable: 'WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS',
    admission: { path: '/fixture/policy.mjs' }, host: { platform },
  })
  expect(refusal).toBe(`WT_SECOND_OPINION_ADMISSION: ${platformRefusal(platform)}`)
})

it.each(['absolute', 'dot-relative', 'relative'] as const)('validates an omitted %s input before injected Windows containment', spelling => {
  const f = fixture(refusingImportPolicy)
  f.platform = 'win32'
  writeFileSync(join(f.repo, 'untracked.md'), 'omitted input')
  const named = spelling === 'absolute' ? join(f.repo, 'untracked.md') : `${spelling === 'dot-relative' ? './' : ''}untracked.md`
  writeFileSync(f.request, `Review \`${named}\`.`)
  const loader = readFileSync(f.loader, 'utf8').replace('export async function load', 'async function originalLoad')
  writeFileSync(f.loader, loader + `
    export async function load(url, context, next) {
      if (url.endsWith('/host/admission-snapshot-git.mjs')) return {
        format: 'module', shortCircuit: true,
        source: 'export async function trackedSnapshotPaths() { return [["request.md"]] }'
      };
      return originalLoad(url, context, next);
    }`)
  expectRefusal(f, f.module, 'SNAPSHOT_REQUEST_PATH:', 5000, false)
  expect(readFileSync(f.out, 'utf8')).not.toContain('containment unknown')
  expect(existsSync(join(f.root, 'policy-imported'))).toBe(false)
})

describe('second-opinion worker containment', () => {
  it.each([
    ['detached rejection plus null', 'export default () => { Promise.reject(new Error("detached failed")); return null }', 'detached failed'],
    ['import detached rejection plus null', 'Promise.reject(new Error("import detached failed")); export default () => null', 'import detached failed'],
    ['late callback exception plus null', 'export default () => { setTimeout(() => { throw new Error("late failed") }, 20); return null }', 'late failed'],
    ['clean worker exit without verdict', 'export default () => { process.exit(0) }', 'without a verdict'],
    ['worker crash', 'export default () => { process.exit(7) }', 'admission worker exited with code 7'],
    ['synchronous infinite loop', 'export default () => { while (true) {} }', 'timed out after 100 ms'],
  ])('contains %s before dispatch', (_kind, source, cause) => {
    const f = fixture(source)
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    // Bound the spawned CLI independently of the runner; keep the policy's own
    // 100 ms loop deadline and the refusal/cause/no-dispatch contract as well.
    expectRefusal(f, f.module, cause, cause.startsWith('timed out') ? 100 : 5000, true, containmentCeiling)
  }, CONTAINMENT_CEILING_MS + 5000)
})

function forceCreatedWriteFailure(f: ReturnType<typeof fixture>) {
  const wrapper = `
    import { openSync as nativeOpenSync, appendFileSync as record } from 'node:fs';
    function openSync(file, flags, mode) {
      const fd = nativeOpenSync(file, flags, mode);
      if (flags === 'wx') record(${JSON.stringify(join(f.root, 'created-paths'))}, file + '\\n');
      return fd;
    }
    function writeFileSync(file, text, options) {
      if (file === ${JSON.stringify(f.out)}) throw new Error('direct write failed');
      if (options?.flag === 'wx') {
        nativeWriteFileSync(file, '', options);
        record(${JSON.stringify(join(f.root, 'created-paths'))}, file + '\\n');
      }
      throw new Error('created then write failed');
    }`
  const loader = readFileSync(f.loader, 'utf8').replace('export async function load', 'async function load')
  writeFileSync(f.loader, loader + `
    import { readFileSync } from 'node:fs';
    export async function failureLoad(url, context, next) {
      if (url !== ${JSON.stringify(pathToFileURL(CLI).href)}) return load(url, context, next);
      const source = readFileSync(new URL(url), 'utf8').replace('writeFileSync }', 'writeFileSync as nativeWriteFileSync }').replace('openSync,', '');
      return { format: 'module', shortCircuit: true, source: source + ${JSON.stringify(wrapper)} };
    }
    export { failureLoad as load };
  `)
}

describe('second-opinion round 4 filesystem refusals', () => {
  it('removes owned temporary files when writing after creation fails', () => {
    const f = fixture()
    forceCreatedWriteFailure(f)
    expect(launch(f, f.module).status).toBe(3)
    const created = readFileSync(join(f.root, 'created-paths'), 'utf8').trim().split('\n')
    expect(created.length > 0).toBe(true)
    for (const file of created) expect(existsSync(file)).toBe(false)
    expect(existsSync(f.marker)).toBe(false)
  })

  it.each(['same path', 'symlink', 'hard link'])('preserves %s when parse error precedes request', (kind) => {
    const f = fixture()
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    const env = { ...process.env, WT_SECOND_OPINION_ADMISSION: f.module }
    const result = spawnSync(process.execPath, ['--loader', pathToFileURL(f.loader).href, CLI,
      '--out', f.out, '--bogus', '--request', f.request, '--repo', f.repo], { env, encoding: 'utf8', timeout: 30_000 })
    expect(result.status).toBe(3)
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(existsSync(f.marker)).toBe(false)
  })
})
