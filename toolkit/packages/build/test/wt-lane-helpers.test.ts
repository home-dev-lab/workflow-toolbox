import { join, resolve } from 'node:path'
import { existsSync, readFileSync as readSource } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryFiles } from './helpers/memory-files.js'
import { fakeGit } from './helpers/fake-git.js'
// @ts-expect-error Standalone plugin runtime module has no declaration surface.
import { windowsImage } from '../../../../plugin/bin/lib/windows-image.mjs'
// @ts-expect-error Standalone plugin runtime module has no declaration surface.
import { briefEvidenceLines as evidenceLines, checkGitWorktree as checkWorktree, writeLaneStage as writeStage, fallbackLauncherIdentity as fallbackIdentity } from '../../../../plugin/bin/lib/lane-helpers.mjs'

const memory = memoryFiles(), files = memory.fs
files.mkdirSync('/fixture')
const roots: string[] = []
const repos = new Set<string>()
const process = { argv: ['node', '/fixture/caller.mjs'], env: { PATH: '/fixture/bin' }, platform: 'linux',
  pid: 42, execPath: '/runtime/node', uptime: () => 0, cwd: () => '/fixture', stderr: { on: () => {}, write: (...chunks: [string | Uint8Array]) => chunks.length > 0 } }
const tmpdir = () => '/fixture'
const mkdtempSync = files.mkdtempSync
const rmSync = (path: string, options: Parameters<typeof files.rmSync>[1] & { maxRetries?: number; retryDelay?: number }) => files.rmSync(path, options)
const readFileSync = files.readFileSync
const writeFileSync = files.writeFileSync
class Clock extends globalThis.Date {
  constructor(value: string | number = '2026-06-02T12:00:00.000Z') { super(value) }
  static now() { return 1780401600000 }
}
function run(command: string, args: string[], options: Record<string, unknown>) {
  const root = args[5]!
  const git = fakeGit({ [JSON.stringify(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, 'rev-parse', '--is-inside-work-tree'])]: {
    status: repos.has(root) ? 0 : 128, stdout: repos.has(root) ? 'true\n' : '',
  } })
  const result = git.run(command, args, options)
  expect(options).toEqual({ encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  return process.env.PATH === '' ? { ...result, error: { code: 'ENOENT' } } : result
}
function helpers() {
  return {
    briefEvidenceLines: evidenceLines,
    checkGitWorktree: (root: string) => checkWorktree(root, { spawnSync: run, process }),
    writeLaneStage: (file: string, stage: string, options: unknown) => writeStage(file, stage, options, { ...files, Date: Clock }),
    fallbackLauncherIdentity: () => fallbackIdentity(Clock.now(), process),
  }
}
const briefEvidenceLines = (receipt: unknown, upper?: boolean) => (helpers().briefEvidenceLines as (receipt: unknown, upper?: boolean) => unknown)(receipt, upper)
const checkGitWorktree = (root: string) => (helpers().checkGitWorktree as (root: string) => boolean)(root)
const writeLaneStage = (file: string, stage: string, options = {}) => (helpers().writeLaneStage as (file: string, stage: string, options: unknown) => void)(file, stage, options)
const fallbackLauncherIdentity = () => (helpers().fallbackLauncherIdentity as () => unknown)()
const sealedPluginCliEnv = (_root: string, env: Record<string, string>) => env
function spawnSync(command: string, args: string[], options: Record<string, unknown>) {
  expect(command).toBe('git'); expect(args).toEqual(['init', '-q'])
  repos.add(String(options.cwd))
  return { status: 0, stderr: '', stdout: '' }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wt-lane-helpers-'))
  roots.push(root)
  return root
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sealedPluginCliEnv(cwd, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }),
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function captureStderr() {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  })
  return lines
}

const launcherPath = resolve(import.meta.dirname, '../../../../plugin/bin/wt-lane.mjs')
const launcherSource = ts.createSourceFile(launcherPath, readSource(launcherPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
function launcherWrapper(name: string, effects: Record<string, unknown>) {
  const declaration = launcherSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
  expect(declaration).toBeDefined()
  return runInNewContext(`(${declaration!.getText(launcherSource).replace(/^export /, '')})`, effects)
}
function launcherBindings() {
  return launcherSource.statements.filter(ts.isImportDeclaration).flatMap(statement => {
    const named = statement.importClause?.namedBindings
    const module = (statement.moduleSpecifier as ts.StringLiteral).text
    return named && ts.isNamedImports(named)
      ? named.elements.map(element => ({ module, original: (element.propertyName ?? element.name).text, local: element.name.text })) : []
  })
}
function launcherImports(module: string) {
  return launcherBindings().filter(binding => binding.module === module).map(binding => [binding.original, binding.local])
}
function importsOfLocal(local: string) {
  return launcherBindings().filter(binding => binding.local === local).map(binding => [binding.module, binding.original])
}
function launcherReexports() {
  return launcherSource.statements.filter(ts.isExportDeclaration).flatMap(statement => {
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return []
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) return []
    const from = statement.moduleSpecifier.text
    return statement.exportClause.elements.map(element => ({ name: element.name.text, original: (element.propertyName ?? element.name).text, from }))
  })
}
function referencedOutsideModuleSyntax(name: string) {
  let found = false
  const visit = (node: ts.Node): void => {
    if (found || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isIdentifier(node) && node.text === name) { found = true; return }
    ts.forEachChild(node, visit)
  }
  visit(launcherSource)
  return found
}
function forwardedEffects(wrapper: string) {
  const delegate = launcherImports('./lib/lane-helpers.mjs').find(([original]) => original === wrapper)![1]
  const names: string[] = []
  const visit = (node: ts.Node): void => {
    const call = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === delegate
    const effects = call ? node.arguments[node.arguments.length - 1] : undefined
    if (effects && ts.isObjectLiteralExpression(effects)) names.push(...effects.properties.filter(ts.isShorthandPropertyAssignment).map(property => property.name.text))
    ts.forEachChild(node, visit)
  }
  visit(launcherSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === wrapper)!)
  return names
}

describe('public launcher helper wiring', () => {
  it('forwards Git effects and the requested directory', () => {
    const result = Symbol('Git delegate result')
    const delegate = vi.fn(() => result)
    const wrapper = launcherWrapper('checkGitWorktree', { checkWorktree: delegate, spawnSync: run, process })
    expect(wrapper('/requested')).toBe(result)
    expect(delegate).toHaveBeenCalledExactlyOnceWith('/requested', { spawnSync: run, process })
  })

  it.each([true, false])('returns the Git delegate verdict %s unchanged', verdict => {
    const delegate = vi.fn(() => verdict)
    const wrapper = launcherWrapper('checkGitWorktree', { checkWorktree: delegate, spawnSync: run, process })
    expect(wrapper('/requested')).toBe(verdict)
  })

  it('forwards stage effects and preserves its two-argument arity', () => {
    const result = Symbol('stage delegate result')
    const delegate = vi.fn(() => result)
    const effects = { mkdirSync: files.mkdirSync, appendFileSync: files.appendFileSync, readFileSync, writeFileSync, Date: Clock }
    const wrapper = launcherWrapper('writeLaneStage', { writeStage: delegate, ...effects })
    expect(wrapper('/log', 'running', { reset: true, runId: 'id', header: ['fixture'] })).toBe(result)
    expect(wrapper.length).toBe(2)
    expect(delegate).toHaveBeenCalledExactlyOnceWith('/log', 'running', { reset: true, runId: 'id', header: ['fixture'] }, effects)
  })

  it('resolves the stage clock inside the best-effort boundary after mkdir', () => {
    const effects = { writeStage, ...files, Date: Clock }
    const wrapper = launcherWrapper('writeLaneStage', effects)
    Object.defineProperty(effects, 'Date', { get() { throw new Error('clock unavailable') } })
    expect(() => wrapper('/fixture/clock/log', 'running')).not.toThrow()
    expect(files.existsSync('/fixture/clock')).toBe(true)
  })

})

describe('public launcher helper namespace', () => {
  it.each([
    ['checkGitWorktree', 'checkWorktree'],
    ['writeLaneStage', 'writeStage'],
    ['fallbackLauncherIdentity', 'launcherFallback'],
  ])('imports and exports the real %s binding', (name, local) => {
    expect(launcherImports('./lib/lane-helpers.mjs')).toContainEqual([name, local])
    const declaration = launcherSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
    expect(declaration && ts.isFunctionDeclaration(declaration) && declaration.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)).toBe(true)
  })
})

describe('public launcher identity and stderr wiring', () => {
  it('forwards the original process-start estimate', () => {
    const result = { startTime: 1234 }
    const delegate = vi.fn(() => result)
    const wrapper = launcherWrapper('fallbackLauncherIdentity', { launcherFallback: delegate, PROCESS_STARTED_AT: 1234 })
    expect(wrapper()).toBe(result)
    expect(delegate).toHaveBeenCalledExactlyOnceWith(1234)
  })

  it('retains the brief evidence re-export', () => {
    const exports = launcherSource.statements.filter(ts.isExportDeclaration).map(statement => statement.getText(launcherSource))
    expect(exports).toContain("export { briefEvidenceLines } from './lib/lane-helpers.mjs'")
  })

  it('keeps successful Git checks silent on host stderr as well as injected stderr', () => {
    const host = vi.spyOn(globalThis.process.stderr, 'write').mockImplementation(() => true)
    const injected = vi.fn()
    expect(checkWorktree('/requested', { spawnSync: () => ({ status: 0, signal: null, stdout: 'true\n' }), process: { env: {}, stderr: { write: injected } } })).toBe(true)
    expect(injected).not.toHaveBeenCalled()
    expect(host).not.toHaveBeenCalled()
  })
})

describe('public launcher local bindings', () => {
  it('binds locally every re-exported helper the launcher also calls', () => {
    const called = launcherReexports().filter(entry => referencedOutsideModuleSyntax(entry.name))
    expect(called.map(entry => entry.name)).toContain('briefEvidenceLines')
    for (const entry of called) expect(launcherImports(entry.from)).toContainEqual([entry.original, entry.name])
  })

  it.each(['checkGitWorktree', 'writeLaneStage'])('binds each host effect %s forwards to the same-named Node export', wrapper => {
    const effects = forwardedEffects(wrapper).filter(name => !(name in globalThis))
    expect(effects.length).toBeGreaterThan(0)
    for (const effect of effects) expect(importsOfLocal(effect)).toEqual([[expect.stringMatching(/^node:/), effect]])
  })

  it('forwards ordinary-write defaults when called without options', () => {
    const delegate = vi.fn()
    const effects = { mkdirSync: files.mkdirSync, appendFileSync: files.appendFileSync, readFileSync, writeFileSync, Date: Clock }
    const wrapper = launcherWrapper('writeLaneStage', { writeStage: delegate, ...effects })
    wrapper('/log', 'running')
    expect(delegate).toHaveBeenCalledExactlyOnceWith('/log', 'running', { reset: false, runId: null, header: [] }, effects)
  })
})

describe('Git worktree verdict from a child that did not succeed', () => {
  const failure = (code: string) => Object.assign(new Error(`spawnSync git ${code}`), { code })
  it.each([
    ['timed out and was killed', { status: null, signal: 'SIGKILL', error: failure('ETIMEDOUT') }],
    ['exited non-zero', { status: 1, signal: null }],
    ['was killed by a signal', { status: null, signal: 'SIGTERM' }],
    ['reported a non-ENOENT error', { status: 0, signal: null, error: failure('EPERM') }],
  ])('refuses a child that printed true but %s, with the remedy', (_case, outcome) => {
    const errors: string[] = []
    const effects = { spawnSync: () => ({ stdout: 'true\n', stderr: '', ...outcome }), process: { env: {}, stderr: { write: (text: string) => errors.push(text) } } }
    expect(checkWorktree('/requested', effects)).toBe(false)
    expect(errors).toEqual([
      'wt-lane: --dir is not inside a git work tree: /requested\n',
      'wt-lane: expected a directory inside a git work tree.\n',
      'wt-lane: remedy: git worktree add /requested <branch>, or pass --allow-no-git for a deliberate non-repo lane.\n',
    ])
  })
})

describe('Windows executable module distribution', () => {
  it('re-exports the same windowsImage function from the launcher', async () => {
    const launcher = resolve(import.meta.dirname, '../../../../plugin/bin/wt-lane.mjs')
    const source = ts.createSourceFile(launcher, readSource(launcher, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const exports = source.statements.filter(ts.isExportDeclaration).flatMap(statement => {
      if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return []
      if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) return []
      return statement.exportClause.elements.map(element => ({
        name: element.name.text, original: (element.propertyName ?? element.name).text,
        from: (statement.moduleSpecifier as ts.StringLiteral).text,
      }))
    })
    expect(exports).toContainEqual({ name: 'windowsImage', original: 'windowsImage', from: './lib/windows-image.mjs' })
    const leaf = await import(pathToFileURL(resolve(launcher, '../lib/windows-image.mjs')).href)
    expect(leaf.windowsImage).toBe(windowsImage)
  })

  it('includes the parser within the marketplace plugin source directory', () => {
    const root = resolve(import.meta.dirname, '../../../..')
    const marketplace = JSON.parse(readSource(join(root, '.claude-plugin/marketplace.json'), 'utf8')) as {
      plugins: { name: string; source: string }[]
    }
    const plugin = marketplace.plugins.find(entry => entry.name === 'workflow-toolbox')
    expect(plugin?.source).toBe('./plugin')
    expect(existsSync(resolve(root, plugin!.source, 'bin/lib/windows-image.mjs'))).toBe(true)
    expect(existsSync(resolve(root, plugin!.source, 'bin/lib/lane-helpers.mjs'))).toBe(true)
  })
})

describe('Windows executable image parser', () => {
  it.each([
    ['NODE.EXE', { name: 'node', path: null }],
    ['node.cmd', { name: 'node', path: null }],
    ['node.bat', { name: 'node', path: null }],
    ['', { name: '', path: null }],
    [String.raw`\\server\share\NODE.EXE`, { name: 'node', path: String.raw`\\server\share\NODE.EXE` }],
  ])('normalizes %j without loading the launcher', (command, expected) => {
    expect(windowsImage(command)).toEqual(expected)
  })
})

describe('lane helper effect seams', () => {
  it('defaults the launcher identity to the host process', () => {
    const host = globalThis.process
    expect(fallbackIdentity(1234)).toEqual(host.platform === 'win32'
      ? { argv: host.argv, startTime: 1234, startTimeApproximate: true, image: windowsImage(host.execPath) }
      : { argv: host.argv, startTime: null })
  })

  it('uses the injected timestamp without reading the host clock', () => {
    const file = join(fixtureRoot(), 'lane.log')
    writeLaneStage(file, 'running')
    expect(readFileSync(file, 'utf8')).toBe('2026-06-02T12:00:00.000Z stage=running\n')
  })

  it('uses the supplied Windows process-start estimate and image', () => {
    expect(fallbackIdentity(1234, { ...process, platform: 'win32', execPath: String.raw`C:\node.exe` })).toEqual({
      argv: process.argv, startTime: 1234, startTimeApproximate: true,
      image: { name: 'node', path: String.raw`C:\node.exe` },
    })
  })
})

describe('wt-lane helpers', () => {
  it('normalizes a quoted Windows executable with trailing arguments', () => {
    expect(windowsImage(String.raw`"C:\Program Files\node.exe" --foo`)).toEqual({
      name: 'node',
      path: String.raw`C:\Program Files\node.exe`,
    })
  })

  it('normalizes a bare Windows executable without claiming an absolute path', () => {
    expect(windowsImage('node')).toEqual({ name: 'node', path: null })
  })

  it('accepts a real git worktree without writing to stderr', () => {
    const root = fixtureRoot()
    git(root, 'init', '-q')
    const stderr = captureStderr()

    expect(checkGitWorktree(root)).toBe(true)
    expect(stderr).toEqual([])
  })

  it('rejects a plain directory with the exact remedy', () => {
    const root = fixtureRoot()
    const stderr = captureStderr()

    expect(checkGitWorktree(root)).toBe(false)
    expect(stderr).toEqual([
      `wt-lane: --dir is not inside a git work tree: ${root}\n`,
      'wt-lane: expected a directory inside a git work tree.\n',
      `wt-lane: remedy: git worktree add ${root} <branch>, or pass --allow-no-git for a deliberate non-repo lane.\n`,
    ])
  })

  it('reports when git is unavailable', () => {
    const root = fixtureRoot()
    const stderr = captureStderr()
    const originalPath = process.env.PATH
    process.env.PATH = ''
    try {
      expect(checkGitWorktree(root)).toBe(false)
    } finally {
      process.env.PATH = originalPath
    }
    expect(stderr).toEqual([`wt-lane: git is unavailable; cannot verify --dir: ${root}\n`])
  })

  it('formats lowercase brief evidence in fixed order', () => {
    const receipt = { path: '/tmp/brief.md', age: '3s', heading: '# Brief', sha256: 'abc123' }
    expect(briefEvidenceLines(receipt)).toEqual([
      'brief=/tmp/brief.md',
      'brief_age=3s',
      'brief_heading=# Brief',
      'brief_sha256=abc123',
    ])
  })

  it('formats uppercase brief evidence in fixed order', () => {
    const receipt = { path: '/tmp/brief.md', age: '3s', heading: '# Brief', sha256: 'abc123' }
    expect(briefEvidenceLines(receipt, true)).toEqual([
      'BRIEF_PATH=/tmp/brief.md',
      'BRIEF_AGE=3s',
      'BRIEF_HEADING=# Brief',
      'BRIEF_SHA256=abc123',
    ])
  })

  it('appends a timestamped stage and creates parent directories', () => {
    const file = join(fixtureRoot(), 'nested', 'lane.log')
    writeLaneStage(file, 'running')
    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=running\n$/)
  })

  it('preserves nonce when resetting a lane stage', () => {
    const file = join(fixtureRoot(), 'lane.log')
    writeFileSync(file, 'LANE_NONCE=fixture-nonce\nstale=true\n')
    writeLaneStage(file, 'starting', { reset: true, runId: 'run-123', header: ['owner=pilot'] })

    expect(readFileSync(file, 'utf8')).toMatch(/^LANE_NONCE=fixture-nonce\nLANE_RUN_ID=run-123\nowner=pilot\n\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it('drops a non-nonce prefix when resetting a lane stage', () => {
    const file = join(fixtureRoot(), 'lane.log')
    writeFileSync(file, 'stale=true\n')
    writeLaneStage(file, 'starting', { reset: true })

    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it('starts fresh when resetting a missing lane stage file', () => {
    const file = join(fixtureRoot(), 'missing', 'lane.log')
    writeLaneStage(file, 'starting', { reset: true })

    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it.skipIf(process.platform === 'win32')('uses the current non-Windows launcher fallback; Windows returns an approximate start time and executable image', () => {
    // The win32 branch cannot be forced without widening the production seam.
    expect(fallbackLauncherIdentity()).toEqual({ argv: process.argv, startTime: null })
  })
})
