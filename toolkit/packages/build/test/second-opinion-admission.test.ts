import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, openSync as fsOpen, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { platformRefusal } from './helpers/admission-platform.js'
import { secondOpinionCli, secondOpinionFixture, windowsPublication, type Fixture } from './helpers/second-opinion-admission-cli.js'
import { secondOpinionBounded, secondOpinionDeadline, secondOpinionWorker } from './helpers/second-opinion-admission-worker.js'
import { admissionWorkerUnit } from './helpers/admission-worker-unit.mjs'
import { secondOpinionSnapshot } from './helpers/second-opinion-admission-snapshot.js'
// @ts-expect-error -- runtime .mjs module intentionally has no declaration file.
import { boundedAdmission } from '../../../../plugin/bin/lib/host/admission.mjs'

const roots: string[] = []

function unitFixture() {
  const f = secondOpinionFixture()
  roots.push(f.root)
  return f
}

async function unitRefusal(f: Fixture, filesystem?: object, platform = 'linux') {
  const result = await secondOpinionCli(f, { filesystem, platform,
    admission: async () => 'WT_SECOND_OPINION_ADMISSION: policy refuses' })
  expect(result.status).toBe(3)
  expect(result.launches).toEqual([])
  expect(result.stderr).toContain('WT_SECOND_OPINION_ADMISSION: policy refuses')
  expect(readFileSync(f.out, 'utf8')).toBe('REFUSED: WT_SECOND_OPINION_ADMISSION: policy refuses\nEXIT=3\n')
  expect(result.listeners).toEqual([])
  return result
}

it.each(['', './policy.mjs'])('rejects module spelling %j before the Windows containment gate', async path => {
  let hostRead = false
  const refusal = await boundedAdmission({ repo: '/fixture', request: '/fixture/request.md' }, {}, {
    moduleVariable: 'WT_SECOND_OPINION_ADMISSION', timeoutVariable: 'WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS',
    admission: { path }, host: { get platform() { hostRead = true; return 'win32' } },
  })
  expect(refusal).toBe('WT_SECOND_OPINION_ADMISSION: must name an absolute ES module path')
  expect(hostRead).toBe(false)
})

function executionEnvironment(repo: string, env: Record<string, string>) {
  const scratch = join(dirname(repo), 'runtime')
  return { ...env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }
}

it('publishes a named snapshot bound refusal with a terminal nonzero exit', async () => {
  const f = unitFixture()
  const result = await secondOpinionCli(f, { snapshot: secondOpinionSnapshot(f, { maxBytes: 1 }) })
  expect(result.status).toBe(3)
  expect(result.admissions).toEqual([])
  expect(result.launches).toEqual([])
  expect(result.stderr).toContain('SNAPSHOT_BYTE_LIMIT: 1 bytes')
  expect(readFileSync(f.out, 'utf8')).toContain('REFUSED: WT_SECOND_OPINION_ADMISSION')
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_BYTE_LIMIT: 1 bytes')
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
  expect(readFileSync(f.out, 'utf8')).not.toContain('PENDING:')
})
afterEach(() => {
  for (const root of roots.splice(0)) {
    restoreFixtureScratch(root)
    rmSync(root, { recursive: true, force: true })
  }
})

it('publishes a named Git refusal before policy or model launch', async () => {
  const f = unitFixture()
  writeFileSync(join(f.repo, '.git'), 'gitdir: missing-worktree')
  const result = await secondOpinionCli(f, { snapshot: secondOpinionSnapshot(f, { gitFailure: true }) })
  expect(result.status).toBe(3)
  expect(result.admissions).toEqual([])
  expect(result.launches).toEqual([])
  expect(result.stderr).toContain('SNAPSHOT_GIT_FAILED:')
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_GIT_FAILED:')
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
  expect(readFileSync(f.out, 'utf8')).not.toContain('SNAPSHOT_FALLBACK:')
})

it.each(['empty', 'missing'] as const)('publishes a terminal %s snapshot refusal before policy or model launch', async mode => {
  const f = unitFixture()
  const selection = mode === 'empty' ? [] : [['request.md']]
  if (mode === 'missing') {
    writeFileSync(join(f.repo, 'untracked.md'), 'omitted input')
    writeFileSync(f.request, `Review ${join(f.repo, 'untracked.md')}`)
  }
  const result = await secondOpinionCli(f, { snapshot: secondOpinionSnapshot(f, { selection }) })
  expect(result.status).toBe(3)
  expect(result.admissions).toEqual([])
  expect(result.launches).toEqual([])
  const cause = mode === 'empty' ? 'SNAPSHOT_EMPTY:' : 'SNAPSHOT_REQUEST_PATH:'
  expect(result.stderr).toContain(cause)
  expect(readFileSync(f.out, 'utf8')).toContain(cause)
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
})

it('documents Git tracked-only snapshots and the non-Git fallback in help', async () => {
  const f = unitFixture()
  const result = await secondOpinionCli(f, { args: ['--help'] })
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

describe('second-opinion fixture canonicalization', () => {
  it('canonicalizes fixture paths beneath a symlinked temporary directory', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'admission-parent-')))
    roots.push(parent)
    const target = join(parent, 'target')
    const alias = join(parent, 'alias')
    mkdirSync(target)
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const f = unitFixture()
    f.repo = join(alias, 'repo')
    symlinkSync(dirname(f.request), join(target, 'repo'), 'dir')
    f.request = join(f.repo, 'request.md')
    const baseline = await secondOpinionCli(f, { env: {} })
    const admitted = await secondOpinionCli(f, { snapshot: secondOpinionSnapshot(f) })
    expect(baseline.status).toBe(0)
    expect(admitted.status).toBe(0)
    expect(realpathSync(f.root)).toBe(f.root)
    expect(admitted.launches[0]!.env).toEqual(executionEnvironment(admitted.launches[0]!.options.repo, { WT_SECOND_OPINION_ADMISSION: f.module }))
    expect(admitted.launches[0]!.options.repo).not.toBe(baseline.launches[0]!.options.repo)
    expect(admitted.launches[0]!.options.request).not.toBe(baseline.launches[0]!.options.request)
  })
})

const snapshotExecutionScratchLock = async () => {
  const f = unitFixture()
  writeFileSync(f.request, `Read ${f.repo}/request.md`)
  const args = ['--request', f.request, '--out', f.out, '--repo', f.repo, '--route', 'opus']
  const unsetResult = await secondOpinionCli(f, { args, env: {} })
  expect(unsetResult.status, unsetResult.stderr).toBe(0)
  const baseline = unsetResult.launches[0]!.options
  let called = false
  const admittedResult = await secondOpinionCli(f, { args, snapshot: secondOpinionSnapshot(f), admission: async () => { called = true; return null } })
  expect(admittedResult.status, admittedResult.stderr).toBe(0)
  expect(called).toBe(true)
  const admitted = admittedResult.launches[0]!.options
  expect(admitted.repo).not.toBe(baseline.repo)
  expect(admitted.request).not.toBe(baseline.request)
  expect(admitted.requestText).toContain(`${admitted.repo}/request.md`)
  expect(admitted.requestText).not.toContain(f.repo)
  expect(existsSync(join(dirname(admitted.repo), 'runtime'))).toBe(false)
  expect(admittedResult.launches[0]!.env).toEqual(executionEnvironment(admitted.repo, { WT_SECOND_OPINION_ADMISSION: f.module }))
}

describe('second-opinion CLI admission', () => {
  it('admits a valid policy with delayed import rather than testing worker startup speed', async () => {
    const f = unitFixture()
    let release!: (value: string | null) => void
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const verdict = new Promise<string | null>(resolve => { release = resolve })
    const pending = secondOpinionCli(f, { admission: () => { entered(); return verdict } })
    await ready
    expect(readFileSync(f.out, 'utf8')).toBe('PENDING: WT_SECOND_OPINION_ADMISSION\n')
    const worker = await secondOpinionWorker(`export default input => {
      if (JSON.stringify(input) !== JSON.stringify({ repo: '/fixture/repo', request: '/fixture/request', env: {} })) throw new Error('wrong policy input');
      return null;
    }`)
    expect(worker.value).toBeNull()
    release(worker.value as null)
    const result = await pending
    expect(result.status, result.stderr).toBe(0)
    expect(result.launches).toHaveLength(1)
  })

  it('refuses before the unconditional model-launch stub can run', async () => {
    const f = unitFixture()
    const worker = await secondOpinionWorker('export default () => "policy refuses this repository"')
    const result = await secondOpinionCli(f, { admission: async () => String(worker.value) })
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
    expect(result.stderr).toContain(String(worker.value))
    expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${worker.value}\nEXIT=3\n`)
  })
})

describe('second-opinion snapshot dispatch', () => {
  it('admits with snapshot paths and separate execution scratch', snapshotExecutionScratchLock)

  it.each([false, true])('passes launch paths and env for relative args (omit repo=%s)', async (omitRepo) => {
    const f = unitFixture()
    const args = ['--request', './request.md', '--out', f.out, ...(omitRepo ? [] : ['--repo', '.'])]
    const result = await secondOpinionCli(f, { args, snapshot: secondOpinionSnapshot(f) })
    expect(result.status, result.stderr).toBe(0)
    const input = result.admissions[0]!
    const launched = result.launches[0]!
    expect(launched.options).toMatchObject({ repo: input.repo, request: input.request })
    expect(result.admissionEnvs).toEqual([{ WT_SECOND_OPINION_ADMISSION: f.module }])
    expect(launched.env).toEqual({ WT_SECOND_OPINION_ADMISSION: f.module, TMPDIR: input.snapshot!.writable, TMP: input.snapshot!.writable, TEMP: input.snapshot!.writable })
    expect(input.repo).not.toBe(f.repo)
    expect(input.request).not.toBe(f.request)
  })

})

function registerWindowsPublicationTests() {
  it('replaces read-only stale success when Windows refuses the first rename', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    await unitRefusal(f, windowsPublication(f), 'win32')
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('restores read-only permissions and cleans its temporary when the Windows retry fails', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    const mode = statSync(f.out).mode
    const result = await secondOpinionCli(f, { filesystem: windowsPublication(f, true), platform: 'win32' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(statSync(f.out).mode).toBe(mode)
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(result.launches).toEqual([])
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('does not change writable output permissions on a Windows rename denial', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const mode = statSync(f.out).mode
    const result = await secondOpinionCli(f, { filesystem: windowsPublication(f, true, 'EPERM'), platform: 'win32' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(statSync(f.out).mode).toBe(mode)
    expect(result.launches).toEqual([])
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })
}

describe('second-opinion Windows replacement inode safety', () => {
  it.each(['hard link', 'symlink'])('preserves read-only inode permissions for a %s output', async (kind) => {
    const f = unitFixture()
    const target = join(f.root, 'surviving-output')
    writeFileSync(target, 'OLD\nEXIT=0\n')
    if (kind === 'hard link') linkSync(target, f.out)
    else symlinkSync(target, f.out, 'file')
    chmodSync(target, 0o444)
    const mode = statSync(target).mode
    const filesystem = windowsPublication(f)
    const result = await secondOpinionCli(f, { filesystem, platform: 'win32' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('read-only rename')
    expect(statSync(target).mode).toBe(mode)
    expect(readFileSync(target, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(lstatSync(f.out).isSymbolicLink()).toBe(kind === 'symlink')
    expect(result.launches).toEqual([])
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })

  it('preserves the retry error when restoring read-only permissions also fails', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    const result = await secondOpinionCli(f, { filesystem: windowsPublication(f, true, 'EACCES', true), platform: 'win32' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('retry denied')
    expect(result.stderr).not.toContain('rollback denied')
    expect(readFileSync(f.out, 'utf8')).toBe('OLD\nEXIT=0\n')
    expect(result.launches).toEqual([])
    expect(readdirSync(f.root).filter(name => name.includes('.refusal-'))).toEqual([])
  })
})

describe('second-opinion admission round 3 publication', () => {
  it('never unlinks a colliding temporary file it did not create', async () => {
    const f = unitFixture()
    let collision = ''
    const result = await secondOpinionCli(f, { filesystem: {
      writeFileSync() { throw new Error('forced direct write failure') },
      openSync(file: string) {
        collision = file
        writeFileSync(file, 'FOREIGN REQUEST')
        throw Object.assign(new Error('collision'), { code: 'EEXIST' })
      },
    } })
    expect(result.status).toBe(3)
    expect(existsSync(collision)).toBe(true)
    expect(readFileSync(collision, 'utf8')).toBe('FOREIGN REQUEST')
    expect(result.launches).toEqual([])
    expect(result.admissions).toEqual([])
  })

  it('refuses a synchronous null result after the deadline', async () => {
    const result = await secondOpinionDeadline()
    expect(result.value).toBe('WT_FIXTURE_ADMISSION: timed out after 100 ms')
    expect(result.terminate).toBe(1)
  })
})

describe('second-opinion pending policy failures', () => {
  it.each(['uncaught exception', 'unhandled rejection'])('publishes refusal for a pending policy %s', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const worker = await admissionWorkerUnit({ error: 'callback failed' })
    const result = await secondOpinionCli(f, { admission: async () => String(worker.value).replace('WT_FIXTURE_ADMISSION', 'WT_SECOND_OPINION_ADMISSION') })
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
    expect(result.stderr).toContain('callback failed')
    expect(readFileSync(f.out, 'utf8')).toBe('REFUSED: WT_SECOND_OPINION_ADMISSION: admission worker failed: callback failed\nEXIT=3\n')
  })

  it('refuses before importing when pending publication is impossible', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    // Directory chmod does not deny writes on Windows. Inject the actual
    // publication failure while the read-only replacement test uses native fs.
    const denied = () => { throw new Error('publication denied') }
    const result = await secondOpinionCli(f, { filesystem: { writeFileSync: denied, openSync: denied } })
    expect(result.admissions).toEqual([])
    expect(result.stderr).toContain('publication denied')
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
  })
})

describe('second-opinion validation preserves request aliases', () => {
  it.each(['same path', 'symlink', 'hard link'])('preserves %s on invalid route', async (kind) => {
    const f = unitFixture()
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    const result = await secondOpinionCli(f, { args: ['--request', f.request, '--out', f.out, '--repo', f.repo, '--route', 'invalid'] })
    expect(result.status).toBe(3)
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(result.launches).toEqual([])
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
  ])('fails closed: %s', async (_name, source, cause) => {
    const result = await secondOpinionWorker(source)
    expect(result.value).toContain('WT_SECOND_OPINION_ADMISSION:')
    expect(result.value).toContain(cause)
    expect(result.messages).toHaveLength(1)
    expect(result.calls).toEqual(['keepalive', '/fixture/policy # space.mjs', 'clear', 'close'])
    const f = unitFixture()
    const cli = await secondOpinionCli(f, { admission: async () => String(result.value) })
    expect(cli.status).toBe(3)
    expect(cli.launches).toEqual([])
    expect(cli.stderr).toContain(String(result.value))
    expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${result.value}\nEXIT=3\n`)
  })

})

describe('second-opinion admission configuration', () => {
  it.each([
    ['empty', '', 'absolute ES module path'],
    ['relative', './policy.mjs', 'absolute ES module path'],
    ['missing', 'missing.mjs', 'failed'],
  ])('fails closed for a %s module path', async (name, value, cause) => {
    const f = unitFixture()
    const refusal = name === 'missing' ? (await secondOpinionWorker('', true)).value : (await secondOpinionBounded('win32', value)).value
    const result = await secondOpinionCli(f, { admission: async () => String(refusal) })
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
    expect(result.stderr).toContain(cause)
    expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
  })

  it('does not import an unconfigured throwing module', async () => {
    const f = unitFixture()
    let imported = false
    const admission = async () => { imported = true; return String((await secondOpinionWorker('throw new Error("must not import")')).value) }
    const unconfigured = await secondOpinionCli(f, { env: {}, admission })
    expect(unconfigured.status).toBe(0)
    expect(imported).toBe(false)
    expect(readFileSync(f.out, 'utf8')).toBe('STUB LAUNCH\nEXIT=0\n')
    const configured = await secondOpinionCli(f, { admission })
    expect(configured.status).toBe(3)
    expect(configured.launches).toEqual([])
    expect(configured.stderr).toContain('must not import')
    expect(readFileSync(f.out, 'utf8')).toContain('must not import')
    expect(imported).toBe(true)
  })
})

describe('second-opinion admission completion and identity', () => {
  it.each(['promise', 'top-level await'])('bounds a never-settling %s and replaces stale success', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const worker = await admissionWorkerUnit({ timeout: true })
    const refusal = String(worker.value).replace('WT_FIXTURE_ADMISSION', 'WT_SECOND_OPINION_ADMISSION')
    const result = await secondOpinionCli(f, { admission: async () => refusal })
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
    expect(result.stderr).toContain('timed out after 100 ms')
    expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
  })

  it('replaces read-only stale success on refusal', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    chmodSync(f.out, 0o444)
    await unitRefusal(f, { writeFileSync(file: string | number, text: string) {
      if (file === f.out) throw Object.assign(new Error('read-only output'), { code: 'EACCES' })
      writeFileSync(file, text)
    } }, process.platform === 'win32' ? 'win32' : 'linux') // The rename over a read-only file is the real host's.
  })

  registerWindowsPublicationTests()
})

describe('second-opinion unprintable verdict publication', () => {
  it('formats unprintable throws and replaces stale success', async () => {
    const f = unitFixture()
    writeFileSync(f.out, 'OLD\nEXIT=0\n')
    const worker = await secondOpinionWorker('export default () => { throw Object.create(null) }')
    expect(worker.value).toBe('WT_SECOND_OPINION_ADMISSION: admission module failed: unprintable thrown value')
    const result = await secondOpinionCli(f, { admission: async () => String(worker.value) })
    expect(result.status).toBe(3)
    expect(result.launches).toEqual([])
    expect(result.stderr).toContain(String(worker.value))
    expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${worker.value}\nEXIT=3\n`)
  })

})

describe('second-opinion file ids', () => {
  // Windows file ids are 64 bits: two different files can round to one double.
  it.each([
    { ids: 'differ only beyond 2^53', request: 2n ** 53n, out: 2n ** 53n + 1n },
    { ids: 'are both reported as 0', request: 0n, out: 0n },
  ])('accepts two different files whose ids $ids', async (ids) => {
    const f = unitFixture()
    writeFileSync(f.out, '')
    const statIds = (file: string, options?: { bigint?: boolean }) => {
      const ino = file === f.out ? ids.out : ids.request
      return Object.assign(statSync(file, options) as object, { dev: options?.bigint ? 1n : 1, ino: options?.bigint ? ino : Number(ino) })
    }
    const result = await secondOpinionCli(f, { filesystem: { statSync: statIds } })
    expect(result.stderr).not.toContain('--out and --request name the same file')
    expect(result.status).toBe(0)
    expect(result.launches).toHaveLength(1)
  })
})

describe('second-opinion admission file identity', () => {
  it.each(['same path', 'symlink', 'hard link'])('preserves request when out is %s', async (kind) => {
    const f = unitFixture()
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    const result = await secondOpinionCli(f)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('--out and --request name the same file')
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(result.admissions).toEqual([])
    expect(result.launches).toEqual([])
  })

  it('passes identical canonical repo and request paths to admission and dispatch', async () => {
    const f = unitFixture()
    const canonicalRepo = f.repo
    const canonicalRequest = f.request
    symlinkSync(f.repo, join(f.root, 'repo-link'))
    symlinkSync(f.request, join(f.root, 'request-link'))
    f.repo = join(f.root, 'repo-link')
    f.request = join(f.root, 'request-link')
    const result = await secondOpinionCli(f, { snapshot: secondOpinionSnapshot(f) })
    expect(result.status).toBe(0)
    const input = result.admissions[0]!
    expect(result.launches[0]!.options).toMatchObject({ repo: input.repo, request: input.request })
    expect(result.admissionEnvs).toEqual([{ WT_SECOND_OPINION_ADMISSION: f.module }])
    expect(result.launches[0]!.env).toEqual(executionEnvironment(input.repo, { WT_SECOND_OPINION_ADMISSION: f.module }))
    expect(input.repo).not.toBe(canonicalRepo)
    expect(input.request).not.toBe(canonicalRequest)
  })
})

it.each(['native', 'darwin', 'win32'])('platform containment contract: %s', async platform => {
  const f = unitFixture()
  const host = platform === 'native' ? 'linux' : platform
  let imported = false
  const admitted = await secondOpinionBounded(host, f.module, async () => {
    imported = true
    return String((await secondOpinionWorker('export default () => "policy refuses"')).value)
  })
  const result = await secondOpinionCli(f, { admission: async () => admitted.value })
  const cause = host === 'linux' ? 'policy refuses' : platformRefusal(host)
  expect(result.status, result.stderr).toBe(3)
  expect(result.stderr).toContain(`wt-second-opinion: WT_SECOND_OPINION_ADMISSION: ${cause}\n`)
  expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: WT_SECOND_OPINION_ADMISSION: ${cause}\nEXIT=3\n`)
  expect(result.launches).toEqual([])
  expect(admitted.started).toBe(host === 'linux')
  expect(imported).toBe(host === 'linux')
})

it.each(['darwin', 'win32'])('platform containment contract: %s refuses even an admitting policy before import', async platform => {
  const f = unitFixture()
  let imported = false
  const admitted = await secondOpinionBounded(platform, f.module, async () => { imported = true; return null })
  const result = await secondOpinionCli(f, { admission: async () => admitted.value })
  const refusal = `WT_SECOND_OPINION_ADMISSION: ${platformRefusal(platform)}`
  expect(result.status, result.stderr).toBe(3)
  expect(result.stderr).toContain(`wt-second-opinion: ${refusal}\n`)
  expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
  expect(result.launches).toEqual([])
  expect(admitted.started).toBe(false)
  expect(imported).toBe(false)
})

it.each(['darwin', 'win32'])('unit containment gate refuses %s without starting its host', async platform => {
  const refusal = await boundedAdmission({ repo: '/fixture', request: '/fixture/request.md' }, {}, {
    moduleVariable: 'WT_SECOND_OPINION_ADMISSION', timeoutVariable: 'WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS',
    admission: { path: '/fixture/policy.mjs' }, host: { platform },
  })
  expect(refusal).toBe(`WT_SECOND_OPINION_ADMISSION: ${platformRefusal(platform)}`)
})

it.each(['absolute', 'dot-relative', 'relative'] as const)('validates an omitted %s input before injected Windows containment', async spelling => {
  const f = unitFixture()
  writeFileSync(join(f.repo, 'untracked.md'), 'omitted input')
  const named = spelling === 'absolute' ? join(f.repo, 'untracked.md') : `${spelling === 'dot-relative' ? './' : ''}untracked.md`
  writeFileSync(f.request, `Review \`${named}\`.`)
  const result = await secondOpinionCli(f, { platform: 'win32', snapshot: secondOpinionSnapshot(f),
    admission: async () => (await secondOpinionBounded('win32', f.module)).value })
  expect(result.status).toBe(3)
  expect(result.admissions).toEqual([])
  expect(result.launches).toEqual([])
  expect(result.stderr).toContain('SNAPSHOT_REQUEST_PATH:')
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_REQUEST_PATH:')
  expect(readFileSync(f.out, 'utf8').endsWith('\nEXIT=3\n')).toBe(true)
  expect(readFileSync(f.out, 'utf8')).not.toContain('containment unknown')
})

describe('second-opinion round 4 filesystem refusals', () => {
  it('removes owned temporary files when writing after creation fails', async () => {
    const f = unitFixture(), created: string[] = []
    const result = await secondOpinionCli(f, { filesystem: {
      openSync(file: string, flags: string, mode: number) {
        const descriptor = fsOpen(file, flags, mode)
        created.push(file)
        return descriptor
      },
      writeFileSync() { throw new Error('created then write failed') },
    } })
    expect(result.status).toBe(3)
    expect(created.length > 0).toBe(true)
    for (const file of created) expect(existsSync(file)).toBe(false)
    expect(result.launches).toEqual([])
  })

  it.each(['same path', 'symlink', 'hard link'])('preserves %s when parse error precedes request', async (kind) => {
    const f = unitFixture()
    if (kind === 'same path') f.out = f.request
    if (kind === 'symlink') symlinkSync(f.request, f.out)
    if (kind === 'hard link') linkSync(f.request, f.out)
    const result = await secondOpinionCli(f, { args: ['--out', f.out, '--bogus', '--request', f.request, '--repo', f.repo] })
    expect(result.status).toBe(3)
    expect(readFileSync(f.request, 'utf8')).toBe('Review this repository.')
    expect(result.launches).toEqual([])
  })
})
