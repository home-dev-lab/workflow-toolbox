import { hooksSelftest } from './helpers/hooks-selftest-unit.js'
import * as fs from 'node:fs'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep, win32 } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canonical } from './helpers/what-is-running-path.js'
import { executeRenderJournal, laneHostDir, snapshotProcess, runSnapshotCli } from './helpers/snapshot-unit.js'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})

// @ts-expect-error Function-hook modules ship as host-loaded JavaScript.
import { COLLECTOR_TIMEOUT_MS, fileUrlPath, readSnapshot, register, RENDER_JOURNAL_MAX_BYTES, renderPane } from '../../../../plugin/hooks/hooks.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SELFTEST = join(REPO_ROOT, 'toolkit', 'packages', 'build', 'test', 'fixtures', 'what-is-running', 'hooks.selftest.mjs')
const PHASE_COST_FIXTURE = join(REPO_ROOT, 'toolkit', 'packages', 'build', 'test', 'fixtures', 'what-is-running', 'phase-cost.json')

type LeftoverProcess = { pid?: number, ppid?: number, args: string[], seconds?: number, cwd?: string | undefined }
const TEST_FOLDER = join(tmpdir(), 'wt-test-tmp-fixture')
const PROJECT_FOLDER = '<project worktree>'

function writeProcess(procRoot: string, worktree: string, { pid = 501, ppid = 1, args, seconds = 9000, cwd }: LeftoverProcess) {
  const dir = join(procRoot, String(pid))
  mkdirSync(dir)
  writeFileSync(join(dir, 'status'), `Name:\tprogram\nPPid:\t${ppid}\n`)
  writeFileSync(join(dir, 'cmdline'), args.join('\0') + '\0')
  writeFileSync(join(dir, 'stat'), `${pid} (program) ` + ['S', '1', ...Array(17).fill('0'), String((100000 - seconds) * 100)].join(' '))
  if (cwd) symlinkSync(cwd === PROJECT_FOLDER ? worktree : cwd, join(dir, 'cwd'))
}

// A synthetic process listing read by the real collector. A process without a working folder ended while it was read;
// a pid in `vanished` was listed, then gone before its first read; one in `unreadable` is there but cannot be read.
async function leftoverSnapshot(records: LeftoverProcess[], vanished: number[] = [], config: Record<string, unknown> = {}, unreadable: number[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'wir-leftover-'))
  try {
    const paths = collector(root, { clockTicks: 100, ...config })
    const worktree = join(paths.suiteRoot, 'worktrees', 'finished')
    mkdirSync(worktree)
    mkdirSync(TEST_FOLDER, { recursive: true }) // still there: only its mark proves an origin, not its removal
    writeFileSync(join(paths.procRoot, 'uptime'), '100000 0\n')
    for (const pid of vanished) symlinkSync(join(root, 'gone'), join(paths.procRoot, String(pid)))
    for (const pid of unreadable) mkdirSync(join(paths.procRoot, String(pid), 'cmdline'), { recursive: true })
    for (const record of records) writeProcess(paths.procRoot, worktree, record)
    const snapshot = await readSnapshot({ process: processCapability() }, paths)
    // A collector that failed has no row either: never read it as a refusal to call something a leftover.
    expect(snapshot.discovery).not.toBe('unknown')
    return snapshot
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const outcomes = async (...args: Parameters<typeof leftoverSnapshot>) => (await leftoverSnapshot(...args)).rows.map((row: { outcome: string }) => row.outcome)
const RUNNER = ['/usr/bin/node', '--test', 'a.test.mjs']
const DELETED_FOLDER = join(tmpdir(), 'tmp.fixture/tree (deleted)')
const POLLING_SHELL = { args: ['/bin/sh', join(TEST_FOLDER, 'bin/pnpm'), 'run', 'typecheck'], cwd: join(TEST_FOLDER, 'src') }
const USER_MANAGER = { pid: 99, args: ['/usr/lib/systemd/systemd', '--user'], cwd: '/' }

it.each([
  ['node --test', RUNNER],
  ['node with other options of its own', ['/usr/bin/node', '--import', 'file:///work/setup.mjs', '--test', 'a.test.mjs']],
  ['a test file started by the runner of node', ['/usr/bin/node', '--test-isolation=process', '--stack-trace-limit=10', 'a.test.mjs']],
  ['vitest', ['node', '/tools/vitest/vitest.mjs', 'run']],
  ['a renamed vitest', ['node (vitest 1)']],
])('calls a test runner a leftover only in a deleted temporary folder: %s', async (_name, args) => {
  expect((await leftoverSnapshot([{ args, cwd: DELETED_FOLDER }])).rows).toEqual([
    expect.objectContaining({ outcome: 'test-leftover', title: join('tmp.fixture', 'tree (deleted)'), project: null }),
  ])
  expect(await outcomes([{ args, cwd: join(tmpdir(), 'tmp.fixture/tree') }])).toEqual([])
  expect(await outcomes([{ args, cwd: '/elsewhere/tree (deleted)' }])).toEqual([])
})

// The mark of a deleted folder comes from the Linux process table. Without that table the pane lists no process at
// all and says so: a test runner there, live or not, has no row and is never called a leftover.
it.each(['win32', 'darwin'])('lists no process, hence no leftover, where the process table does not exist: %s', async (platform) => {
  const records = [{ args: RUNNER, cwd: join(tmpdir(), 'tmp.fixture/tree') }, { pid: 502, args: RUNNER, cwd: DELETED_FOLDER }, { ...POLLING_SHELL, pid: 503 }]
  expect(await outcomes(records)).toEqual(['test-leftover', 'test-leftover'])
  const snapshot = await leftoverSnapshot(records, [], { platform })
  expect(snapshot.rows).toEqual([])
  expect(snapshot.collectors.processes.availability).toEqual({ status: 'unknown', reason: 'unavailable on this platform' })
  expect(paneText(snapshot, true)).toContain('The plugin could not list background processes (unavailable on this platform)')
})

it.each([
  ['a preview server', ['node', 'server.js']],
  ['a runtime that will start a test itself', ['node', 'launcher.mjs', '--test', 'a.test.mjs']],
  ['a shell written inline', ['bash', '-c', 'node --test a.test.mjs']],
])('creates no row for another program in a deleted temporary folder: %s', async (_name, args) => {
  expect(await outcomes([{ args, cwd: DELETED_FOLDER }])).toEqual([])
})

it.each([
  ['a test runner', RUNNER],
  ['a watcher written inline', ['node', '-e', 'setInterval(() => {}, 1000)', 'watch']],
  ['a polling shell', ['bash', '-c', 'while ! test -f done; do sleep 5; done']],
])('keeps ownerless work in a project folder running, however old: %s', async (_name, args) => {
  expect(await outcomes([{ args, cwd: PROJECT_FOLDER }])).toEqual(['running'])
  expect(await outcomes([USER_MANAGER, { args, ppid: 99, cwd: PROJECT_FOLDER }])).toEqual(['running'])
})

// The command of a process that holds a lock for a test and waits for a file of the test's own folder.
const lockHolder = (folder: string) => ['sh', '-c', 'while [ ! -e "$3" ]; do sleep .02; done', 'holder', join(folder, 'holder.txt'), '0', join(folder, 'release')]
it('recognizes in a project folder a process that waits for a file of a removed test folder, once it is removed', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'lock-test-'))
  const held = { args: lockHolder(folder), cwd: PROJECT_FOLDER }
  try { expect(await outcomes([held])).toEqual(['running']) } finally { rmSync(folder, { recursive: true }) }
  const { rows } = await leftoverSnapshot([held, { ...held, pid: 502, seconds: 12000 }])
  expect(rows).toEqual([expect.objectContaining({
    outcome: 'test-leftover', title: basename(folder), worktree: expect.stringContaining('finished'), processCount: 2, processPid: 502,
  })])
})

it.each([
  ['has no test mark', lockHolder(join(tmpdir(), 'gone-folder'))],
  ['is not directly in the temporary folder', lockHolder(join(tmpdir(), 'gone-folder/lock-test-1'))],
  ['is not in the temporary folder', lockHolder('/elsewhere/lock-test-1')],
  ['is named by the argument itself, not a path inside it', ['bash', 'watch.sh', join(tmpdir(), 'lock-test-gone')]],
])('keeps a process running when the removed folder of its argument %s', async (_name, args) => {
  expect(await outcomes([{ args, cwd: PROJECT_FOLDER }])).toEqual(['running'])
})

it('creates no row for an orphan sleep in a project folder', async () => {
  expect(await outcomes([{ args: ['sleep', '99999'], cwd: PROJECT_FOLDER }])).toEqual([])
})

it('needs a top process that nobody owns, older than one hour, whose folder can be read', async () => {
  expect(await outcomes([USER_MANAGER, { ...POLLING_SHELL, ppid: 99 }])).toEqual(['test-leftover'])
  expect(await outcomes([{ ...POLLING_SHELL, seconds: 3600 }])).toEqual([])
  expect(await outcomes([{ ...POLLING_SHELL, ppid: 400 }, { pid: 400, args: ['bash', 'gate.sh'], cwd: '/elsewhere' }])).toEqual([])
  expect(await outcomes([{ ...POLLING_SHELL, cwd: undefined }])).toEqual([])
})

it.each([
  ['its working folder', { args: ['custom-program'], cwd: TEST_FOLDER }],
  ['its script', { args: ['/usr/bin/node', join(TEST_FOLDER, 'worker.mjs')], cwd: PROJECT_FOLDER }],
  ['its program', { args: [join(TEST_FOLDER, 'bin/worker')], cwd: PROJECT_FOLDER }],
])('proves the origin of a process by %s alone, inside a marked test folder', async (_name, process) => {
  expect(await outcomes([process])).toEqual(['test-leftover'])
})

it('recognizes the polling shell of a test on every refresh, whatever its children are', async () => {
  const leftover = { outcome: 'test-leftover', label: 'test leftover', title: 'wt-test-tmp-fixture', project: null, elapsed: '2 h 30 min', processCount: 1 }
  const child = { pid: 502, ppid: 501, args: ['sleep', '0.02'], seconds: 0 }
  for (const cwd of [undefined, POLLING_SHELL.cwd, '/elsewhere']) {
    expect((await leftoverSnapshot([POLLING_SHELL, { ...child, cwd }])).rows).toEqual([expect.objectContaining(leftover)])
  }
  expect((await leftoverSnapshot([POLLING_SHELL], [502])).rows).toEqual([expect.objectContaining(leftover)])
  expect((await leftoverSnapshot([POLLING_SHELL], [], {}, [502])).rows).toEqual([expect.objectContaining(leftover)])
})

it('does not flicker in a project folder: the script of the shell proves its origin, its child has no say', async () => {
  const shell = { ...POLLING_SHELL, cwd: PROJECT_FOLDER }
  for (const children of [[], [{ pid: 502, ppid: 501, args: ['sleep', '0.02'], seconds: 0, cwd: PROJECT_FOLDER }]]) {
    expect((await leftoverSnapshot([shell, ...children])).rows).toEqual([
      expect.objectContaining({ outcome: 'test-leftover', worktree: expect.stringContaining('finished') }),
    ])
  }
})

const QUEUE_CLIENT = ['node', join(TEST_FOLDER, 'wt-suite-lock.mjs'), 'run', '--wait-s', '7200', '--', 'node', '--test', 'a.test.mjs']
it('keeps the queue label of a queue client whose script is in a test folder', async () => {
  const { rows } = await leftoverSnapshot([{ args: QUEUE_CLIENT, cwd: PROJECT_FOLDER }])
  expect(rows).toEqual([expect.objectContaining({ outcome: 'running', label: 'Tests waiting in the queue' })])
})

it.each([
  ['a session', ['claude']],
  ['a lane', ['codex', 'exec', 'work']],
  ['a queue client', QUEUE_CLIENT],
  ['a service', ['python3', '-m', 'http.server']],
])('calls nothing a leftover when it is, or when below it runs, %s', async (_name, args) => {
  expect(await outcomes([{ args, cwd: TEST_FOLDER }])).toEqual([])
  const between = { pid: 502, ppid: 501, args: ['bash'], cwd: '/' }
  expect(await outcomes([POLLING_SHELL, between, { pid: 503, ppid: 502, args, cwd: '/' }])).toEqual([])
})

it('accepts a marked test folder only directly under the temporary root', async () => {
  for (const cwd of ['/elsewhere/wt-test-tmp-fixture', join(tmpdir(), 'nested/wt-test-tmp-fixture'), join(tmpdir(), 'wt-test-tmp-')]) {
    expect(await outcomes([{ args: ['custom-program'], cwd }])).toEqual([])
  }
})

it('shows one row for a test folder, with its top processes and the age of the oldest, beside the work of the project', async () => {
  const { rows } = await leftoverSnapshot([
    { args: ['/bin/sh', join(TEST_FOLDER, 'bin/pnpm'), 'test'], seconds: 7200, cwd: PROJECT_FOLDER },
    { pid: 502, args: [join(TEST_FOLDER, 'bin/holder')], seconds: 10800, cwd: TEST_FOLDER },
    { pid: 504, args: RUNNER, cwd: PROJECT_FOLDER },
  ])
  expect(rows).toHaveLength(2)
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ outcome: 'running', label: 'Running in worktree', processPid: 504 }),
    expect.objectContaining({ outcome: 'test-leftover', processCount: 2, elapsed: '3 h 0 min', processPid: 502 }),
  ]))
})

it('names a leftover with the wording of the user', async () => {
  const { rows } = await leftoverSnapshot([POLLING_SHELL], [], { testLeftoverLabel: 'reste de test' })
  expect(rows).toEqual([expect.objectContaining({ label: 'reste de test' })])
})

// The configuration the pane hands to its collector when a session starts with these plugin options.
async function collectorConfig(options?: Record<string, unknown>) {
  const configs: Array<Record<string, unknown>> = []
  const hooks = new Map<string, (...args: unknown[]) => unknown>()
  const component = () => null
  const $ = {
    env: { get: async () => undefined }, command: { register: async () => undefined }, clock: { every: () => ({ cancel: () => undefined }) },
    process: { run: async (argv: string[]) => { configs.push(JSON.parse(argv.at(-1)!)); return { exitCode: 0, stdout: '{"rows":[]}', stderr: '' } } },
    ui: { open: async () => undefined, close: async () => undefined, invalidate: () => undefined, log: async () => undefined,
      resolve: async () => ({ Box: component, Text: component, Button: component, Link: component }) },
  }
  register((event: string, ...rest: unknown[]) => hooks.set(event, rest.at(-1) as (...args: unknown[]) => unknown), options)
  await hooks.get('session.start')!($, { cwd: '/workspace/project' }, async () => ({}))
  await hooks.get('command.run')!($, { command: 'wir' }, async () => ({}))
  return configs[0]
}

it('hands the wording of the user to the collector, and starts without any option', async () => {
  expect(await collectorConfig({ testLeftoverLabel: ' reste de test ' })).toMatchObject({ testLeftoverLabel: 'reste de test' })
  for (const options of [undefined, {}, { testLeftoverLabel: ' ' }]) expect(await collectorConfig(options)).not.toHaveProperty('testLeftoverLabel')
})

// Every import of the hooks modules as they load today, as "file -> specifier".
const HOST_ACCEPTED_IMPORTS = [
  'hooks/hooks.js -> ../bin/lib/host/pane-paths.mjs', 'hooks/hooks.js -> ./lifecycle-phases.js', 'hooks/hooks.js -> ./pane-design.js',
  'hooks/hooks.js -> ./snapshot-program.js', 'hooks/hooks.js -> ./text-sanitize.js',
  'hooks/snapshot-program.js -> ../bin/lib/resolved-binary.mjs', 'hooks/snapshot-program.js -> ./lifecycle-phases.js',
  'hooks/snapshot-program.js -> ./text-sanitize.js',
]
// Read from the syntax tree: the collector's own program is a string here, and its imports run in another process.
function importedNames(node: ts.Node): string[] {
  const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
  const name = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : dynamic ? node.arguments[0] : undefined
  const nested: string[] = []
  node.forEachChild(child => { nested.push(...importedNames(child)) })
  return name ? [name.getText().slice(1, -1), ...nested] : nested
}
function reachableImports(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return []
  seen.add(file)
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const name = relative(join(REPO_ROOT, 'plugin'), file).split(sep).join('/')
  return importedNames(source).flatMap(imported => [
    `${name} -> ${imported}`, ...(/\.(?:js|mjs)$/.test(imported) ? reachableImports(join(dirname(file), imported), seen) : []),
  ])
}

it('imports from the hooks module only what the host accepts: code files, and only the known ones', () => {
  const imports = reachableImports(join(REPO_ROOT, 'plugin/hooks/hooks.js'))
  expect(imports.filter(entry => !/\.(?:js|mjs)$/.test(entry))).toEqual([])
  expect(imports.sort()).toEqual([...HOST_ACCEPTED_IMPORTS].sort())
})

const component = (name: string) => (props: Record<string, unknown>) => ({ name, props })
const RENDER_UI = { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }
const LEFTOVER_ROW = { id: 'leftover', kind: 'external', label: 'reste de test', title: 'wt-test-tmp-fixture', outcome: 'test-leftover', processCount: 1, elapsed: '17 h 17 min' }
const paneText = (snapshot: Record<string, unknown>, allProjects: boolean) => JSON.stringify(
  renderPane(RENDER_UI, { discovery: 'available', collectedAt: '2026-09-12T12:30:00Z', ...snapshot }, new Set(), {}, 'project', allProjects, { bodyColumns: 60 }))

it('says the words of a leftover once, in the title, above grey lines that are not bold', () => {
  const text = paneText({ rows: [LEFTOVER_ROW] }, true)
  expect(text.split('reste de test')).toHaveLength(2)
  expect(text).toContain('▶ reste de test')
  expect(text).toContain('◇ external · 1 process · 17 h 17 min')
  expect(paneText({ rows: [{ ...LEFTOVER_ROW, processCount: 2 }] }, true)).toContain('◇ external · 2 processes')
  const lines = text.match(/\{"name":"Text","props":\{[^{}]*\}/g)!.filter(line => /wt-test-tmp-fixture|external ·/.test(line))
  expect(lines).toHaveLength(2)
  for (const line of lines) expect(line).toContain('"color":"#969696"')
  expect(lines.join()).not.toContain('"bold":true')
})

it.each([
  ['rows', { rows: [LEFTOVER_ROW] }],
  ['sessions', { sessions: [{ project: null, cards: [], actors: [LEFTOVER_ROW] }] }],
])('says in the default view that a leftover is hidden, from %s', (_name, snapshot) => {
  const text = paneText(snapshot, false)
  expect(text).toContain('1 item hidden')
  expect(text).not.toContain('Nothing running')
})

it('collects an admitted synthetic runner through an aliased temporary root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hooks-alias-'))
  try {
    const target = join(root, 'target'), alias = join(root, 'alias')
    mkdirSync(target)
    symlinkSync(target, alias, 'junction')
    const result = await hooksSelftest(SELFTEST, 'an admitted runner with no phase yet', alias)
    expect(result.status, result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('matches a short-name fixture expectation to the collector canonical worktree', () => {
  const short = 'C:\\Users\\EXAMPL~1\\suite\\worktrees\\lane'
  const long = 'C:\\Users\\Example User\\suite\\worktrees\\lane'
  const realpathSync = Object.assign((file: string) => file, {
    native: (file: string) => file === short ? long : file,
  }) as typeof fs.realpathSync
  const source = readFileSync(new URL('../../../../plugin/hooks/snapshot-program.js', import.meta.url), 'utf8')
  const functions = ['realpath', 'canonicalDirectory', 'worktreeArgumentMatches'].map(name => {
    const body = source.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0]
    expect(body).toBeTruthy()
    return body
  }).join('\n')
  const matches = vm.runInNewContext(`${functions}; worktreeArgumentMatches`, {
    fs: { realpathSync, statSync: () => ({ isDirectory: () => true }) }, path: win32,
  }) as (argument: string, worktree: string) => boolean
  const expected = canonical(short, realpathSync)
  expect(matches('--dir=' + short, expected)).toBe(true)
  expect(expected).toBe(long)
})

function runSelftest(filter?: string) {
  return hooksSelftest(SELFTEST, filter)
}

it('keeps the hardened selftest worktree identity canonical when temporary creation returns aliases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hooks-created-alias-'))
  let sequence = 0
  const makeTemporary = (prefix: string) => {
    const target = mkdtempSync(prefix)
    const alias = join(root, `alias-${sequence++}`)
    symlinkSync(target, alias, 'junction')
    return alias
  }
  try {
    const result = await hooksSelftest(SELFTEST, 'a nested declared symlink root is admitted by its canonical target', root, makeTemporary)
    expect(result.status, result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function collector(root: string, extra: Record<string, unknown> = {}) {
  const paths = {
    configDir: join(root, 'config'),
    livenessDir: join(root, 'liveness'),
    suiteRoot: join(root, 'suite'),
    procRoot: join(root, 'proc'),
    now: '2026-09-12T12:30:00Z',
    platform: 'linux',
    ...extra,
  }
  mkdirSync(join(paths.configDir, 'plugins', 'store'), { recursive: true })
  mkdirSync(join(paths.configDir, 'plugins', 'data'), { recursive: true })
  mkdirSync(paths.livenessDir, { recursive: true })
  mkdirSync(join(paths.suiteRoot, 'worktrees'), { recursive: true })
  mkdirSync(paths.procRoot, { recursive: true })
  paths.suiteRoot = canonical(paths.suiteRoot)
  return paths
}

const processCapability = (env: NodeJS.ProcessEnv = {}) => snapshotProcess(env.PATH === '/missing')

// One injected clock: every reading advances it by 1 ms from the fixed instant.
const FIXED_NOW = Date.parse('2026-09-12T12:30:00Z')
let clockMs = 0
const clockNow = () => FIXED_NOW + clockMs++
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime('2026-09-12T12:30:00Z')
  clockMs = 0
  vi.spyOn(Date, 'now').mockImplementation(clockNow)
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

async function renderedTree(snapshot: unknown, beforeFirstResult = false) {
  type Hook = (...args: unknown[]) => unknown
  const hooks: Array<{ event: string, matcher?: Record<string, string>, hook: Hook }> = []
  const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
  let finishCollection: ((value: { exitCode: number; stdout: string; stderr: string }) => void) | undefined
  const $ = {
    env: { get: async () => undefined },
    process: { run: async () => beforeFirstResult
      ? new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => { finishCollection = resolve })
      : ({ exitCode: 0, stdout: JSON.stringify(snapshot), stderr: '' }) },
    store: { get: async () => false, set: async () => undefined },
    command: { register: async () => undefined },
    clock: { every: () => ({ cancel: () => undefined }) },
    ui: {
      open: async () => undefined, close: async () => undefined, invalidate: () => undefined, log: async () => undefined,
      resolve: async () => ({ Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }),
    },
  }
  register((event: string, matcher: Record<string, string> | Hook, hook?: Hook) => hooks.push({ event, ...(hook ? { matcher: matcher as Record<string, string> } : {}), hook: hook ?? matcher as Hook }), {})
  const find = (event: string, componentName?: string) => hooks.find((hook) => hook.event === event && (!componentName || hook.matcher?.component === componentName))!
  await find('session.start').hook($, { cwd: '/workspace/wt-suite' }, async () => ({}))
  const opening = Promise.resolve(find('command.run').hook($, { command: 'wir' }, async () => ({})))
  if (beforeFirstResult) {
    while (!finishCollection) await Promise.resolve()
    const tree = await find('ui.render', 'Pane').hook($, { component: 'Pane', requestId: 'wt-what-is-running' }, async () => ({}))
    finishCollection({ exitCode: 0, stdout: JSON.stringify(snapshot), stderr: '' })
    await opening
    return tree
  }
  await opening
  return find('ui.render', 'Pane').hook($, { component: 'Pane', requestId: 'wt-what-is-running' }, async () => ({}))
}

async function renderedText(snapshot: unknown) {
  return JSON.stringify(await renderedTree(snapshot), (_key, value) => typeof value === 'function' ? '[function]' : value)
}

// A host component; a slow one spends 2 ms of the injected clock while it renders.
function harnessComponent(slowComponents: boolean) {
  return (name: string) => (props: Record<string, unknown> = {}) => {
    if (slowComponents) clockMs += 2
    return { name, props }
  }
}

// The render-journal call: record its entry, then run the journal program when asked.
function journalRun(argv: string[], journal: Array<Record<string, unknown>>, executeJournal: boolean) {
  journal.push(JSON.parse(argv[4]!))
  if (executeJournal) executeRenderJournal(argv)
  return { exitCode: 0, stdout: '', stderr: '' }
}

async function paneHarness(initialSnapshot: unknown, options: Record<string, unknown> = {}, slowComponents = false, executeJournal = false, collectorRun?: (init?: Record<string, unknown>) => Promise<{ exitCode: number; stdout: string; stderr: string }>) {
  type Hook = (...args: unknown[]) => unknown
  const hooks: Array<{ event: string; matcher?: Record<string, string>; hook: Hook }> = []
  const timers: Array<() => Promise<void>> = []
  const journal: Array<Record<string, unknown>> = []
  const runInits: Array<{ argc: number; init: Record<string, unknown> | undefined }> = []
  let snapshot = initialSnapshot
  let opens = 0, closes = 0, invalidations = 0
  const component = harnessComponent(slowComponents)
  const $ = {
    env: { get: async () => undefined },
    process: { run: async (argv: string[], init?: Record<string, unknown>) => {
      runInits.push({ argc: argv.length, init })
      if (argv.length === 6) return journalRun(argv, journal, executeJournal)
      if (collectorRun) return collectorRun(init)
      return { exitCode: 0, stdout: JSON.stringify(snapshot), stderr: '' }
    } },
    command: { register: async () => undefined },
    clock: { every: (_ms: number, fn: () => Promise<void>) => { timers.push(fn); return { cancel: () => undefined } } },
    ui: {
      open: async () => { opens += 1 }, close: async () => { closes += 1 }, invalidate: () => { invalidations += 1 }, log: async () => undefined,
      resolve: async () => ({ Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }),
    },
  }
  register((event: string, matcher: Record<string, string> | Hook, hook?: Hook) => hooks.push({ event, ...(hook ? { matcher: matcher as Record<string, string> } : {}), hook: hook ?? matcher as Hook }), options)
  const find = (event: string, componentName?: string) => hooks.find((hook) => hook.event === event && (!componentName || hook.matcher?.component === componentName))!
  await find('session.start').hook($, { cwd: '/workspace/wt-suite' }, async () => ({}))
  await find('command.run').hook($, { command: 'wir' }, async () => ({}))
  return {
    render: () => find('ui.render', 'Pane').hook($, { component: 'Pane', requestId: 'wt-what-is-running', props: { bodyColumns: 120, bodyRows: 40 } }, async () => ({})),
    tick: () => timers[0]!(),
    tickLatest: () => timers.at(-1)!(),
    timerCount: () => timers.length,
    collectorInits: () => runInits.filter((call) => call.argc !== 6).map((call) => call.init),
    setSnapshot: (value: unknown) => { snapshot = value },
    journal,
    counts: () => ({ opens, closes, invalidations }),
  }
}

function allTreeStrings(tree: unknown, path = '$'): Array<{ path: string; value: string }> {
  if (typeof tree === 'string') return [{ path, value: tree }]
  if (!tree || typeof tree !== 'object') return []
  return Object.entries(tree).flatMap(([key, value]) => allTreeStrings(value, `${path}.${key}`))
}

function textChildren(tree: unknown): string[] {
  if (!tree || typeof tree !== 'object') return []
  const node = tree as { name?: string; props?: { children?: unknown } }
  const own = node.name === 'Text'
    ? (Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]).filter((value): value is string => typeof value === 'string')
    : []
  const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]
  return [...own, ...children.flatMap(textChildren)]
}

function renderedTextColumns(tree: unknown, column = 0): Array<{ text: string; column: number }> {
  if (!tree || typeof tree !== 'object') return []
  const item = tree as { name?: string; props?: { children?: unknown; flexDirection?: string; columnGap?: number; paddingLeft?: number } }
  const children = (Array.isArray(item.props?.children) ? item.props.children : [item.props?.children]).filter(Boolean)
  const start = column + (Number(item.props?.paddingLeft) || 0)
  if (item.name === 'Text' || item.name === 'Button') {
    const text = children.filter((value): value is string => typeof value === 'string').join('')
    return text ? [{ text, column: start }] : []
  }
  if (item.props?.flexDirection !== 'row') return children.flatMap((child) => renderedTextColumns(child, start))
  const found: Array<{ text: string; column: number }> = []
  let cursor = start
  for (const child of children) {
    const rendered = renderedTextColumns(child, cursor)
    found.push(...rendered)
    const width = rendered.reduce((maximum, entry) => Math.max(maximum, entry.column - cursor + entry.text.length), 0)
    cursor += width + (Number(item.props?.columnGap) || 0)
  }
  return found
}

  it.each([120, 70])('indents expanded SDK stage detail beyond its stage label at %i columns', (bodyColumns) => {
    const pilot = {
      id: 'pilot:indent', kind: 'pilot', sdkLifecycle: true, label: 'SDK pilot', phase: 'discovery', outcome: 'running',
      phaseStates: { discovery: 'running' }, phaseCosts: { discovery: 'unknown' }, inspectors: { discovery: { summary: 'Route: FULL' } }, lanes: [],
    }
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      { discovery: 'available', sessions: [{ id: 'session:indent', project: 'wt-suite', cards: [{ id: '1868819337624683548', title: 'Indent lock', actors: [pilot] }], actors: [] }], services: { count: 0 }, helpers: { count: 0 } },
      new Set(['pilot:indent']), new Map([['timeline:session:indent:1868819337624683548', 'discovery']]), 'wt-suite', false,
      { toggle: () => undefined, select: () => undefined, closeView: () => undefined, switchScope: () => undefined, close: () => undefined, bodyColumns },
    )
    const columns = renderedTextColumns(tree)
    const stage = columns.find((entry) => entry.text.includes('Discovery ●'))
    const detail = columns.find((entry) => entry.text === 'Discovery')
    expect(stage).toBeTruthy()
    expect(detail).toBeTruthy()
    expect(detail!.column).toBeGreaterThan(stage!.column)
  })

  it('keeps this-project SDK work and its lane in the visible prefix after Show all', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const currentPilot = { id: 'pilot:current', kind: 'pilot', sdkLifecycle: true, label: 'SDK pilot', phase: 'discovery', outcome: 'running', phaseStates: { discovery: 'running' }, lanes: [] }
    const snapshot = { discovery: 'available', sessions: [
      { id: 'session:000-other', project: 'other', cards: [{ id: '1868819337624683547', title: 'OTHER PROJECT', actors: [] }], actors: [] },
      { id: 'session:999-current', project: 'wt-suite', cards: [{ id: '1868819337624683548', title: 'CURRENT SDK RUN', actors: [currentPilot, { id: 'lane:current', kind: 'external', label: 'Lane', title: 'CURRENT LANE', outcome: 'running' }] }], actors: [] },
    ], services: { count: 0 }, helpers: { count: 0 } }
    const render = (allProjects: boolean) => textChildren(renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }, snapshot,
      new Set(), new Map(), 'wt-suite', allProjects,
      { toggle: () => undefined, select: () => undefined, closeView: () => undefined, switchScope: () => undefined, close: () => undefined, bodyColumns: 120 },
    )).join(' ')
    const local = render(false)
    const all = render(true)
    expect(local).toContain('CURRENT SDK RUN')
    expect(local).toContain('CURRENT LANE')
    expect(all).toContain('CURRENT SDK RUN')
    expect(all).toContain('CURRENT LANE')
    expect(all.indexOf('CURRENT SDK RUN')).toBeLessThan(all.indexOf('OTHER PROJECT'))
  })

  it('ships a documented command-line entry point that prints the collector snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-cli-'))
    try {
      const paths = collector(root)
      const help = await runSnapshotCli(['--help'])
      expect(help.status, help.stderr).toBe(0)
      expect(help.stdout).toContain('--suite-root <path>')
      expect(help.stdout).toContain('--planka-base-url <url>')
      const result = await runSnapshotCli([
        '--suite-root', paths.suiteRoot,
        '--config-dir', paths.configDir,
        '--liveness-dir', paths.livenessDir,
        '--proc-root', paths.procRoot,
        '--now', paths.now,
        '--planka-base-url', 'http://localhost:3000/',
      ])
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ discovery: 'available', rows: [], sessions: [] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('builds a card URL for the card heading shape used by external lane briefs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-card-heading-'))
    try {
      const paths = collector(root, { plankaBaseUrl: 'http://localhost:3000/' })
      const worktree = join(paths.suiteRoot, 'worktrees', 'heading-lane')
      mkdirSync(join(worktree, '.lane'), { recursive: true })
      writeFileSync(join(worktree, '.lane', 'brief.md'), '# Card 1868168343559603765 — Pane details\n')
      writeFileSync(join(worktree, '.lane', 'run.log'), 'working\n')
      mkdirSync(join(paths.procRoot, '700'))
      writeFileSync(join(paths.procRoot, '700', 'status'), 'Name:\topencode\nPPid:\t1\n')
      writeFileSync(join(paths.procRoot, '700', 'cmdline'), ['opencode', 'run', '--dir', worktree].join('\0') + '\0')
      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.rows.find((row: { worktree?: string }) => row.worktree === worktree)).toMatchObject({
        cardId: '1868168343559603765',
        cardUrl: 'http://localhost:3000/cards/1868168343559603765',
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('resolves the shipped price table URL to a native Windows drive path', () => {
    expect(fileUrlPath(new URL('file:///C:/workflow-toolbox/plugin/pricing/model-prices.json'), 'win32'))
      .toBe('C:\\workflow-toolbox\\plugin\\pricing\\model-prices.json')
  })

  it.skipIf(process.platform === 'win32')('reads bounded regular files on simulated Windows without following a redirected leaf', () => {
    // realpath: a symlinked temp dir (macOS /var -> /private/var) must not read as outside the root.
    const created = mkdtempSync(join(tmpdir(), 'wt-wir-win-read-'))
    const root = canonical(created)
    const outsideRoot = mkdtempSync(join(tmpdir(), 'wt-wir-outside-'))
    try {
      const file = join(created, 'brief.md')
      const redirected = join(created, 'redirected.md')
      const outside = join(outsideRoot, 'private.md')
      writeFileSync(file, 'card heading')
      writeFileSync(outside, 'private')
      symlinkSync(outside, redirected)
      const program = readFileSync(new URL('../../../../plugin/hooks/snapshot-program.js', import.meta.url), 'utf8')
      const sliceBody = program.match(/function slice\(file, maxBytes, fromEnd = false, rejectOverflow = false\) \{[\s\S]*?\n\}/)?.[0]
      expect(sliceBody).toBeTruthy()
      const safePath = (candidate: string) => {
        const real = canonical(candidate)
        return real.startsWith(`${root}/`) ? real : null
      }
      const slice = vm.runInNewContext(`${sliceBody}; slice`, { fs, process: { platform: 'win32' }, safePath, Buffer }) as (file: string, maxBytes: number) => string | null
      expect(slice(file, 4)).toBe('card')
      expect(slice(redirected, 64)).toBeNull()
    } finally { rmSync(created, { recursive: true, force: true }); rmSync(outsideRoot, { recursive: true, force: true }) }
  })

  it('resolves the price table URL inside a hooks sandbox that has no process global', async () => {
    // The hooks module runs in an environment without Node globals: a `process` reference at module
    // scope makes every collection fail with "process is not defined" on the real host.
    const source = readFileSync(new URL('../../../../plugin/hooks/hooks.js', import.meta.url), 'utf8')
    const sandbox = { URL, decodeURIComponent, console, exports: {} as Record<string, unknown> }
    const body = source
      .replace(/^export (function|const|class)/gm, '$1')
      .match(/function fileUrlPath[\s\S]*?\n}/)?.[0]
    expect(body).toBeTruthy()
    const fn = vm.runInNewContext(`${body}; fileUrlPath`, sandbox) as typeof fileUrlPath
    expect(fn(new URL('file:///home/dev/plugin/pricing/model-prices.json')))
      .toBe('/home/dev/plugin/pricing/model-prices.json')
    expect(fn(new URL('file:///C:/workflow-toolbox/plugin/pricing/model-prices.json')))
      .toBe('C:\\workflow-toolbox\\plugin\\pricing\\model-prices.json')
  })

  it('reports a live suite-lock holder from the fixture lock directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-suite-lock-live-'))
    try {
      const suiteLockRoot = join(root, 'suite-lock')
      const paths = collector(root, { suiteLockRoot })
      const lockDir = join(suiteLockRoot, 'lock.d')
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({
        pid: 42,
        argv: ['pnpm', 'test', '--', 'a-very-long-argument-that-makes-the-recorded-command-need-shortening-for-the-pane'],
        cwd: paths.suiteRoot,
        startedAt: new Date(clockNow() - 12 * 60_000).toISOString(),
      }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.suiteLock).toMatchObject({
        status: 'running',
        pid: 42,
        command: 'pnpm test -- a-very-long-argument-that-makes-the-recorded-command-nee...',
        worktree: paths.suiteRoot,
      })
      // An elapsed age, never a clock time: a UTC "12:00Z" reads an hour off to a reader in London.
      expect(snapshot.suiteLock.age).toMatch(/^1[23] min$/)
      expect(snapshot.suiteLock).not.toHaveProperty('since')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reports a dead suite-lock holder as stale, never running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-suite-lock-stale-'))
    try {
      const suiteLockRoot = join(root, 'suite-lock')
      const paths = collector(root, { suiteLockRoot })
      const lockDir = join(suiteLockRoot, 'lock.d')
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({
        pid: 2_147_483_647, argv: ['pnpm', 'test'], cwd: paths.suiteRoot, startedAt: '2026-09-12T12:00:00.000Z',
      }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.suiteLock).toMatchObject({ status: 'stale', pid: 2_147_483_647, command: 'pnpm test', worktree: paths.suiteRoot })
      expect(snapshot.suiteLock.status).not.toBe('running')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reports unreadable suite-lock data as unknown instead of omitting it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-suite-lock-unknown-'))
    const suiteLockRoot = join(root, 'suite-lock')
    const paths = collector(root, { suiteLockRoot })
    const lockDir = join(suiteLockRoot, 'lock.d')
    try {
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(join(lockDir, 'holder.json'), '{not-json')
      chmodSync(lockDir, 0o000)

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.suiteLock).toEqual({ status: 'unknown' })
    } finally {
      chmodSync(lockDir, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('omits a suite-lock holder belonging to another project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-suite-lock-other-'))
    const outside = mkdtempSync(join(tmpdir(), 'wt-wir-other-project-'))
    try {
      const suiteLockRoot = join(root, 'suite-lock'), paths = collector(root, { suiteLockRoot })
      const lockDir = join(suiteLockRoot, 'lock.d')
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({
        pid: 42, argv: ['pnpm', 'test'], cwd: outside, startedAt: paths.now,
      }))
      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.suiteLock).toEqual({ status: 'other-project' })
      expect(await renderedText(snapshot)).not.toContain('Test suite ·')
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
  })

  it('renders one suite row with command, elapsed age, and the worktree name', async () => {
    const text = await renderedText({
      discovery: 'available', rows: [], sessions: [], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] },
      suiteLock: { status: 'running', pid: 42, command: 'pnpm test', age: '12 min', worktree: '/workspace/wt-suite/.claude/worktrees/card-one/toolkit' },
    })
    // The pane is read narrow: the worktree NAME, not the full path, so the row fits one line.
    expect(text).toContain('Test suite · pnpm test · running 12 min · card-one/toolkit')
    expect(text).not.toContain('/workspace/wt-suite/.claude/worktrees/')
    expect(text.match(/Test suite · pnpm test/g)).toHaveLength(1)
  })

  it('keeps the collector program out of the Windows-limited command line', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-command-line-'))
    try {
      const paths = collector(root)
      let argv: string[] = []
      await readSnapshot({ process: { run: async (command: string[]) => {
        argv = command
        return processCapability().run(command)
      } } }, paths)
      expect(argv.find((argument) => /snapshot-program\.js$/.test(argument))).toBeTruthy()
      expect(argv.join(' ').length).toBeLessThan(8_000)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reads archived per-phase costs, preserves unknown, and records visible provenance', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-phase-cost-'))
    try {
      const paths = collector(root)
      const cardId = '1866347363803596065'
      const worktree = join(paths.suiteRoot, 'worktrees', 'phase-cost')
      const lane = join(worktree, '.lane')
      const archive = join(paths.suiteRoot, 'reports', `${cardId}-fixture`)
      mkdirSync(lane, { recursive: true })
      mkdirSync(archive, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'FULL' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Per-phase cost\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=discovery\nlifecycle: accepted phase=plan\n')
      writeFileSync(join(lane, 'summary.json'), JSON.stringify({ archive: { path: archive } }))
      writeFileSync(join(archive, 'cost.json'), readFileSync(PHASE_COST_FIXTURE, 'utf8'))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseCosts.discovery).toMatchObject({ input: 1234, output: 901, cacheRead: 2345678, cacheWrite: 5678, usd: 1.23 })
      expect(row.phaseCosts.plan).toBe('unknown')
      expect(row.phaseCostSource).toBe(join(archive, 'cost.json'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('falls back to the bounded live usage file and attributes messages by lifecycle timestamp', async () => {
    const realRoot = mkdtempSync(join(tmpdir(), 'wt-wir-live-cost-'))
    const root = join(realRoot, 'alias'), target = join(realRoot, 'target')
    mkdirSync(target)
    symlinkSync(target, root, 'dir')
    try {
      const paths = collector(root)
      const cardId = '1866347363803596066'
      const worktree = join(paths.suiteRoot, 'worktrees', 'live-cost')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'LITE' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Live cost\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=discovery\n')
      writeFileSync(join(lane, 'lifecycle.json'), JSON.stringify({ phases: [{ phase: 'discovery', round: null, entered_at: Date.parse('2026-09-12T12:01:00Z'), exited_at: null }], lanes: [] }))
      writeFileSync(join(lane, 'usage.json'), JSON.stringify({ messages: [
        { arrived_at: '2026-09-12T12:02:00.000Z', model: 'claude-opus-5', input: 10, output: 2, cache_read: 30, cache_creation: 4 },
        { arrived_at: '2026-09-12T12:00:00.000Z', model: 'claude-opus-5', input: 1, output: 1, cache_read: 1, cache_creation: 1 },
      ] }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseCosts.discovery).toMatchObject({ input: 10, output: 2, cacheRead: 30, cacheWrite: 4, usd: 0.00014 })
      expect(row.phaseCosts.discovery.models['claude-opus-5']).toMatchObject({ input: 10, output: 2, cacheRead: 30, cacheWrite: 4, usd: 0.00014 })
      expect(row.runCost).toMatchObject({ input: 11, output: 3, cacheRead: 31, cacheWrite: 5, usd: 0.00017675 })
      expect(row.phaseElapsed.discovery).toBe('29 min')
      expect(row.phaseCostSourceKind).toBe('live usage file')
      expect(row.phaseCostSource).toBe(join(lane, 'usage.json'))
    } finally {
      unlinkSync(root)
      rmSync(realRoot, { recursive: true, force: true })
    }
  })

  it('keeps live phase cost unknown when required input usage is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-live-cost-unknown-'))
    try {
      const paths = collector(root)
      const cardId = '1866347363803596067'
      const worktree = join(paths.suiteRoot, 'worktrees', 'live-cost-unknown')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'LITE' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Live cost unknown\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=discovery\n')
      writeFileSync(join(lane, 'lifecycle.json'), JSON.stringify({ phases: [{ phase: 'discovery', round: null, entered_at: 1000, exited_at: null }], lanes: [] }))
      writeFileSync(join(lane, 'usage.json'), JSON.stringify({ messages: [{ arrived_at: '1970-01-01T00:00:02.000Z', output: 2 }] }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseCosts.discovery).toBe('unknown')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('ignores a child coverage directory larger than the scan cap and keeps ordinary walk exhaustion row-local', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-child-coverage-'))
    try {
      // The collector's per-directory scan cap (default 1000) is injected small through its existing
      // `scanEntryCap` option, so the fixture crosses the cap with a few files instead of thousands:
      // the test's cost no longer scales with the runner's disk speed (card 1872480817763059704).
      const scanEntryCap = 5
      const paths = collector(root, { scanEntryCap })
      const cardId = '1867480027738670232'
      const lane = join(paths.suiteRoot, 'worktrees', 'coverage-load', '.lane')
      const coverage = join(lane, 'child-coverage-fixture')
      mkdirSync(coverage, { recursive: true })
      writeFileSync(join(lane, 'brief.md'), `# Brief: card ${cardId}: Coverage load\n`)
      writeFileSync(join(lane, 'run.log'), 'working\n')
      for (let index = 0; index < scanEntryCap * 4; index += 1) writeFileSync(join(coverage, `${index}.json`), '{}')

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const exact = snapshot.rows.find((row: { cardId?: string }) => row.cardId === cardId)
      expect(snapshot.discovery).toBe('available')
      expect(snapshot.cappedScans).toEqual([])
      // Walking into the coverage directory would exhaust the cap and mark the row approximate.
      expect(exact.activity).toMatch(/^last write \d+ min ago$/)

      const ordinary = join(paths.suiteRoot, 'worktrees', 'coverage-load', 'ordinary-volume')
      mkdirSync(ordinary)
      for (let index = 0; index < scanEntryCap + 1; index += 1) writeFileSync(join(ordinary, `${index}.txt`), 'evidence')
      const approximate = await readSnapshot({ process: processCapability() }, paths)
      const row = approximate.rows.find((item: { cardId?: string }) => item.cardId === cardId)
      expect(approximate.discovery).toBe('available')
      expect(approximate.cappedScans).toEqual([])
      expect(row.activity).toMatch(/^last write at least /)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('uses the card file title when the lane brief starts with the standard preamble', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-preamble-title-'))
    try {
      const paths = collector(root)
      const cardId = '1867758992768370051'
      const lane = join(paths.suiteRoot, 'worktrees', 'preamble-title', '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'brief.md'), [
        '# Standing preamble for every external-lane brief (paste at the top of `.lane/brief.md`)',
        '',
        '# Implementation brief',
        '',
        `Deliver card ${cardId}.`,
      ].join('\n'))
      writeFileSync(join(lane, `card-${cardId}.md`), '# What is running: show the card title\n')
      writeFileSync(join(lane, 'run.log'), 'working\n')

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { cardId?: string }) => item.cardId === cardId)
      expect(row?.title).toBe('What is running: show the card title')
      expect(row?.title).not.toContain('Standing preamble')

      rmSync(join(lane, `card-${cardId}.md`))
      writeFileSync(join(lane, 'brief.md'), [
        '# Standing preamble for every external-lane brief (paste at the top of `.lane/brief.md`)',
        '',
        `# Brief: card ${cardId}: First useful heading`,
      ].join('\n'))
      const fallback = await readSnapshot({ process: processCapability() }, paths)
      expect(fallback.rows.find((item: { cardId?: string }) => item.cardId === cardId)?.title).toBe('First useful heading')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('renders the SDK admission receipt as a queued position and wait reason', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-admission-queue-'))
    try {
      const paths = collector(root)
      const cardId = '1867509524609369334'
      const lane = join(paths.suiteRoot, 'worktrees', 'queued-pilot', '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, `card-${cardId}.md`), '# Queued SDK pilot\n')
      const worktree = join(paths.suiteRoot, 'worktrees', 'queued-pilot')
      // The receipt sits where the collector looks: the host directory beside the suite root.
      const host = join(dirname(paths.suiteRoot), '.host', createHash('sha256').update(worktree).digest('hex'))
      expect(host).toBe(laneHostDir(worktree))
      mkdirSync(host, { recursive: true })
      writeFileSync(join(host, 'admission.json'), JSON.stringify({
        state: 'queued', cardId, position: 2, waiting: { kind: 'load', load: 14.5, cores: 12 },
      }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.rows.find((row: { id: string }) => row.id === cardId)?.queue).toMatchObject({ position: 2, waiting: { kind: 'load' } })
      const scoped = { ...snapshot, sessions: undefined, rows: snapshot.rows.map((row: Record<string, unknown>) => ({ ...row, project: 'wt-suite' })) }
      expect(await renderedText(scoped)).toContain('queued · position 2 · waiting for load 14.5 / 12')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('shows live run total and elapsed time while a running lane cost is pending', async () => {
    const pilot = {
      id: 'pilot-live', kind: 'pilot', label: 'SDK pilot', project: 'wt-suite', sdkLifecycle: true, phase: 'tdd',
      phaseStates: { discovery: 'done', tdd: 'running' }, phaseCosts: { discovery: { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, usd: 1.23 }, tdd: 'unknown' },
      phaseElapsed: { tdd: '29 min' }, runCost: { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, usd: 1.23 },
    }
    const text = await renderedText({
      discovery: 'available', rows: [pilot], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] },
    })
    expect(text).toContain('run total so far: $1.23')
    expect(text).toContain('cost: waiting for the lane to finish · elapsed 29 min')
    const unknownPriceText = await renderedText({
      discovery: 'available', rows: [{ ...pilot, phaseCosts: { discovery: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 'price unknown' } }, runCost: { usd: 'price unknown' } }],
      services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] },
    })
    expect(unknownPriceText).toContain('run total so far: price unknown')
  })

  it('renders layout A with one card title, a stage spine, billed classes per model, and owner-attributed errors', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const pilot = {
      id: 'pilot-layout', kind: 'pilot', label: 'SDK pilot', sdkLifecycle: true, phase: 'tdd', outcome: 'error: typecheck gate failed', route: 'LITE', elapsed: '18 min',
      phaseStates: { discovery: 'done', plan: 'skipped', critic: 'skipped', tdd: 'running', verify: 'not started', review: 'skipped', refutation: 'skipped', report: 'not started' },
      phaseCosts: { discovery: { input: 12, output: 46, cacheRead: 206064, cacheWrite: 57558, usd: 1.23, models: { 'anthropic/claude-opus-5': { input: 12, output: 46, cacheRead: 206064, cacheWrite: 57558, usd: 1.23 } } }, tdd: 'unknown' },
      runCost: { usd: 1.23, models: { 'anthropic/claude-opus-5': { input: 12, output: 46, cacheRead: 206064, cacheWrite: 57558, usd: 1.23 } } },
      phaseElapsed: { tdd: '17 min' }, inspectors: { discovery: { summary: 'Route selected.' } }, gates: { test: 'pass', typecheck: 'fail (1)' }, review: {}, lanes: [],
    }
    const snapshot = { discovery: 'available', collectedAt: new Date(FIXED_NOW).toISOString(), rows: [], sessions: [{ id: 'session-layout', project: 'wt-suite', sessionId: 'd25e8b32-full', cards: [{ id: '1867464091673560164', title: 'Orphan watch: recognise staging lanes and test fixtures before warning', actors: [pilot] }], actors: [] }], services: { count: 0, items: [] }, helpers: { count: 0, items: [] } }
    const render = (bodyColumns: number, expanded = new Set<string>()) => renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }, snapshot, expanded, new Map(), 'wt-suite', false,
      { close: () => undefined, switchScope: () => undefined, toggle: () => undefined, select: () => undefined, closeView: () => undefined, bodyColumns },
    )
    for (const width of [40, 70, 80, 160]) {
      const collapsed = allTreeStrings(render(width)).map(({ value }) => value).join(' ')
      expect(collapsed.match(/Orphan watch:/g)).toHaveLength(1)
      expect(collapsed).toMatch(/SDK pilot.*drives the stages below/)
      expect(collapsed).toMatch(/TDD ✗.*ERROR/)
      expect(collapsed).toContain('next: Verify, Report · skipped: 4')
      expect(collapsed).toContain('for the pilot runner')
      expect(collapsed).not.toMatch(/(?:^|[ ·])unknown(?:$|[ ·])/i)
    }
    const expanded = allTreeStrings(render(80, new Set(['pilot-layout']))).map(({ value }) => value).join(' ')
    expect(expanded).toContain('anthropic/claude-opus-5 · input 12 · cache write 57 558 · cache read 206 064 · output 46 · $1.23')
    expect(expanded).toContain('owner: pilot runner')
  })

  it('renders each looping stage round and its lifecycle bound from the timeline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-loop-rounds-'))
    try {
      const paths = collector(root)
      const cardId = '1868819337624683548'
      const worktree = join(paths.suiteRoot, 'worktrees', 'loop-rounds')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'FULL' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Loop rounds\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=tdd\n')
      writeFileSync(join(lane, 'lifecycle.json'), JSON.stringify({ phases: [
        { phase: 'discovery', round: null, entered_at: 1, exited_at: 2 },
        { phase: 'plan', round: 1, entered_at: 2, exited_at: 3 },
        { phase: 'critic', round: 1, entered_at: 3, exited_at: 4 },
        { phase: 'plan', round: 2, entered_at: 4, exited_at: 5 },
        { phase: 'critic', round: 2, entered_at: 5, exited_at: 6 },
        { phase: 'tdd', round: null, entered_at: 6, exited_at: 7 },
        { phase: 'verify', round: null, entered_at: 7, exited_at: 8 },
        { phase: 'review', round: 1, entered_at: 8, exited_at: 9 },
        { phase: 'refutation', round: 1, entered_at: 9, exited_at: 10 },
        { phase: 'tdd', round: 1, entered_at: 10, exited_at: 11 },
        { phase: 'verify', round: null, entered_at: 11, exited_at: 12 },
        { phase: 'review', round: 2, entered_at: 12, exited_at: 13 },
        { phase: 'refutation', round: 2, entered_at: 13, exited_at: 14 },
        { phase: 'tdd', round: 2, entered_at: 14, exited_at: null },
      ], lanes: [] }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseRounds).toEqual({ plan: 2, critic: 2, tdd: 2, review: 2, refutation: 2 })
      const text = await renderedText({ ...snapshot, sessions: undefined, rows: [{ ...row, project: 'wt-suite' }] })
      expect(text).toContain('Plan · round 2 (max 6)')
      expect(text).toContain('Critic · round 2 (max 6)')
      expect(text).toContain('TDD fix · round 2')
      expect(text).toContain('Independent review · round 2')
      expect(text).toContain('Independent refutation · round 2')
      expect(text).not.toContain('Independent review · round 2 (max')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('shows review loop-back as an unbounded TDD fix round, never as Harden', async () => {
    const pilot = {
      id: 'pilot-fix-loop', kind: 'pilot', sdkLifecycle: true, label: 'SDK pilot', phase: 'tdd', outcome: 'running',
      phaseStates: { discovery: 'done', plan: 'done', critic: 'done', tdd: 'running', verify: 'done', review: 'done', refutation: 'not started', report: 'not started' },
      phaseRounds: { review: 7, tdd: 7 }, phaseCosts: {}, inspectors: {}, lanes: [],
    }
    const text = await renderedText({ discovery: 'available', rows: [{ ...pilot, project: 'wt-suite' }], services: { count: 0 }, helpers: { count: 0 } })
    expect(text).toContain('TDD fix · round 7')
    expect(text).toContain('Independent review · round 7')
    expect(text).not.toContain('Independent review · round 7 (max')
    expect(text).not.toContain('Harden')
  })

  it('accepts and labels a legacy lifecycle timeline containing harden', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-legacy-harden-'))
    try {
      const paths = collector(root)
      const cardId = '1868819337624683548'
      const worktree = join(paths.suiteRoot, 'worktrees', 'legacy-harden')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'FULL' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Legacy harden\n`)
      writeFileSync(join(lane, 'lifecycle.json'), JSON.stringify({ phases: [
        { phase: 'review', round: 1, entered_at: 1, exited_at: 2 },
        { phase: 'harden', round: 1, entered_at: 2, exited_at: null },
      ], lanes: [] }))
      writeFileSync(join(lane, 'usage.json'), JSON.stringify({ phases: [
        { phase: 'tdd', models: { opus: { input: 10, output: 1, cache_read: 2, cache_write: 3 } }, unknown: [] },
        { phase: 'harden', models: { opus: { input: 20, output: 4, cache_read: 5, cache_write: 6 } }, unknown: [] },
      ] }))
      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row).toMatchObject({ phase: 'tdd', legacyHarden: true, phaseRounds: { review: 1, tdd: 1 } })
      expect(row.phaseCosts.tdd).toMatchObject({ input: 30, output: 5, cacheRead: 7, cacheWrite: 9 })
      expect(row.runCost).toMatchObject({ input: 30, output: 5, cacheRead: 7, cacheWrite: 9 })
      expect(row.phaseElapsed).toMatchObject({ tdd: expect.any(String) })
      expect(row.phaseCosts.harden).toBeUndefined()
      const text = await renderedText({ ...snapshot, sessions: undefined, rows: [{ ...row, project: 'wt-suite' }] })
      expect(text).toContain('Harden (legacy) · round 1')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('does not treat a historical worktree without lane metadata as unreadable running work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-no-lane-'))
    try {
      const paths = collector(root)
      mkdirSync(join(paths.suiteRoot, 'worktrees', 'historical-worktree'))
      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      expect(snapshot.discovery).toBe('available')
      expect(snapshot.unreadableScans).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

function criticSlot(paths: ReturnType<typeof collector>, lane: string, worktree: string, slot: string, runId: string, childPid: number) {
  const dir = join(lane, `supervision-${slot}`)
  mkdirSync(dir)
  writeFileSync(join(dir, 'current.json'), JSON.stringify({ version: 1, runId }))
  writeFileSync(join(dir, `${runId}.json`), JSON.stringify({ runId, state: 'running', childPid, worktree }))
  mkdirSync(join(paths.procRoot, String(childPid)))
  writeFileSync(join(paths.procRoot, String(childPid), 'status'), `Name:\topencode\nPPid:\t1\n`)
  writeFileSync(join(paths.procRoot, String(childPid), 'cmdline'), ['opencode', 'run', '--dir', worktree, '--model', `openai/critic-${slot.at(-1)!.toLowerCase()}`].join('\0') + '\0')
}
  it('collects concurrent round-one critic slots as distinct pane sub-rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-critic-slots-'))
    try {
      const paths = collector(root)
      const cardId = '1868819337624683548'
      const worktree = join(paths.suiteRoot, 'worktrees', 'critic-slots')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'FULL' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Parallel critics\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=critic\n')
      writeFileSync(join(lane, 'lifecycle.json'), JSON.stringify({ phases: [
        { phase: 'critic', round: 1, entered_at: 1, exited_at: null },
      ], lanes: [
        { phase: 'critic', round: 1, lane_id: 'A', state: 'running', model: 'openai/critic-a', started_at: 2, ended_at: null, usage_file: 'critic-a.usage.json' },
        { phase: 'critic', round: 1, lane_id: 'B', state: 'running', model: 'openai/critic-b', started_at: 3, ended_at: null, usage_file: 'critic-b.usage.json' },
      ] }))
      for (const [slot, runId, childPid] of [['critic-A', '10-20', 701], ['critic-B', '11-21', 702]] as const) {
        criticSlot(paths, lane, worktree, slot, runId, childPid)
      }

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const pilot = snapshot.rows.find((row: { id: string }) => row.id === cardId)
      expect(pilot.lanes).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Critic A', phase: 'critic', outcome: 'running', model: 'openai/critic-a', usageFile: 'critic-a.usage.json' }),
        expect.objectContaining({ label: 'Critic B', phase: 'critic', outcome: 'running', model: 'openai/critic-b', usageFile: 'critic-b.usage.json' }),
      ]))
      const paneSnapshot = { ...snapshot, rows: [], sessions: [{ id: 'session:critics', project: 'wt-suite', cards: [{ id: cardId, title: 'Parallel critics', actors: [pilot] }], actors: [] }] }
      const tree = await renderedTree(paneSnapshot)
      const text = JSON.stringify(tree, (_key, value) => typeof value === 'function' ? '[function]' : value)
      expect(text.indexOf('Critic · round 1 (max 6)')).toBeLessThan(text.indexOf('[▶ Critic A]'))
      expect(text.indexOf('[▶ Critic A]')).toBeLessThan(text.indexOf('[▶ Critic B]'))
      expect(text.indexOf('[▶ Critic B]')).toBeLessThan(text.indexOf('next: TDD'))
      const columns = renderedTextColumns(tree)
      expect(columns.find((entry) => entry.text === '[▶ Critic A]')!.column)
        .toBeGreaterThan(columns.find((entry) => entry.text.includes('Critic · round 1'))!.column)

      const completedPilot = { ...pilot, phase: 'tdd', phaseStates: { ...pilot.phaseStates, critic: 'done', tdd: 'running' }, lanes: pilot.lanes.map((lane: Record<string, unknown>) => ({ ...lane, outcome: 'done' })) }
      expect(await renderedText({ ...paneSnapshot, sessions: [{ ...paneSnapshot.sessions[0], cards: [{ id: cardId, title: 'Parallel critics', actors: [completedPilot] }] }] })).not.toContain('Critic A')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('renders expanded SDK pilot details directly below the pilot row and before the stage spine', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const pilot = {
      id: 'pilot-detail-order', kind: 'pilot', label: 'SDK pilot', sdkLifecycle: true, phase: 'critic', outcome: 'running', route: 'FULL',
      phaseStates: { discovery: 'done', plan: 'done', critic: 'running' }, phaseRounds: { plan: 2, critic: 2 }, lanes: [],
    }
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      { discovery: 'available', sessions: [{ id: 'session-order', project: 'wt-suite', cards: [{ id: '1868819337624683548', title: 'Detail order', cardUrl: 'https://example.test/card', actors: [pilot] }], actors: [] }], services: { count: 0 }, helpers: { count: 0 } },
      new Set(['pilot-detail-order']), new Map(), 'wt-suite', false,
      { toggle: () => undefined, select: () => undefined, closeView: () => undefined, switchScope: () => undefined, close: () => undefined, bodyColumns: 120 },
    )
    const strings = allTreeStrings(tree).map(({ value }) => value)
    const pilotRow = strings.findIndex((value) => value.includes('▼ SDK pilot'))
    const details = strings.indexOf('SDK pilot details')
    const cardLink = strings.indexOf('open card')
    const firstStage = strings.findIndex((value) => value.includes('Discovery ✓'))
    expect(pilotRow).toBeGreaterThanOrEqual(0)
    expect(details).toBeGreaterThan(pilotRow)
    expect(cardLink).toBeGreaterThan(details)
    expect(firstStage).toBeGreaterThan(cardLink)
  })

  it('accumulates repeated archived lifecycle rounds for one normalized phase', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-phase-rounds-'))
    try {
      const paths = collector(root)
      const cardId = '1866347363803596068'
      const worktree = join(paths.suiteRoot, 'worktrees', 'phase-rounds')
      const lane = join(worktree, '.lane')
      const archive = join(paths.suiteRoot, 'reports', `${cardId}-fixture`)
      mkdirSync(lane, { recursive: true }); mkdirSync(archive, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'FULL' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Phase rounds\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=critic\n')
      writeFileSync(join(lane, 'summary.json'), JSON.stringify({ archive: { path: archive } }))
      writeFileSync(join(archive, 'cost.json'), JSON.stringify({ phases: [
        { phase: 'critic', round: 1, models: { opus: { input: 100, output: 1, cache_read: 2, cache_write: 3 } }, unknown: [] },
        { phase: 'critic', round: 2, models: { opus: { input: 20, output: 4, cache_read: 5, cache_write: 6 } }, unknown: [] },
      ] }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseCosts.critic).toMatchObject({ input: 120, output: 5, cacheRead: 7, cacheWrite: 9, usd: 'price unknown' })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('surfaces malformed archived cost instead of falling back to live usage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-malformed-archive-'))
    try {
      const paths = collector(root)
      const cardId = '1866347363803596069'
      const worktree = join(paths.suiteRoot, 'worktrees', 'malformed-archive')
      const lane = join(worktree, '.lane')
      const archive = join(paths.suiteRoot, 'reports', `${cardId}-fixture`)
      mkdirSync(lane, { recursive: true }); mkdirSync(archive, { recursive: true })
      writeFileSync(join(lane, 'route.json'), JSON.stringify({ cardId, route: 'LITE' }))
      writeFileSync(join(lane, 'card.md'), `# card ${cardId}: Malformed archive\n`)
      writeFileSync(join(lane, 'runner-stdout.log'), 'lifecycle: accepted phase=discovery\n')
      writeFileSync(join(lane, 'summary.json'), JSON.stringify({ archive: { path: archive } }))
      writeFileSync(join(archive, 'cost.json'), '{broken')
      writeFileSync(join(lane, 'usage.json'), JSON.stringify({ messages: [{ arrived_at: '1970-01-01T00:00:02.000Z', input: 10, output: 2 }] }))

      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === cardId)
      expect(row.phaseCostSource).toBe(join(archive, 'cost.json'))
      expect(row.phaseCostSourceKind).toBe('malformed archive cost.json')
      expect(row.phaseCosts.discovery).toBe('unknown')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('removes every control character from Text children in the captured reproducing snapshot', async () => {
    const snapshot = {
          discovery: 'available',
          rows: [],
          sessions: [{
            id: 'session-control', project: 'wt-suite', name: 'session\tname',
            cards: [{
              id: '1866128345771541669', title: 'card\rtitle',
              actors: [{
                id: 'lane-control', kind: 'external', label: 'Lane\x1b[31m red\x1b[0m',
                title: 'visible\x1b]0;hidden\x07 title', activity: '$ echo\twords\x7f', phaseAvailability: 'plain\nlane',
              }],
            }], actors: [],
          }],
          services: { count: 1, items: [{ label: 'server\x00name', age: '1\tmin' }] },
          helpers: { count: 1, oldest: '2\rmin', items: [{ label: 'helper\x1b[32m green\x1b[0m', age: '2 min' }] },
        }
    const children = textChildren(await renderedTree(snapshot))
    expect(children.length).toBeGreaterThan(0)
    expect(children.join('\n')).toMatch(/(?:visible title|tail log red\s+bell)/)
    expect(children.every((child) => !/[\x00-\x1f\x7f]/.test(child))).toBe(true)
  })

  it('[grey pane criterion 1] strips control characters from every string in the whole returned tree', () => {
    const dirty = (value: string) => `${value}\x1b[31m\t\x7f`
    const snapshot = {
      discovery: 'available',
      rows: [{
        id: dirty('pilot-1'), kind: 'pilot', label: dirty('Pilot'), project: dirty('wt-suite'), branch: dirty('card/dirty'),
        title: dirty('A title'), phase: 'plan', phaseStates: { discovery: dirty('done'), plan: dirty('running') },
        model: dirty('opus'), activity: dirty('working'), elapsed: dirty('2 min'), outcome: dirty('running'),
        gates: { test: dirty('green') }, review: { decision: dirty('accepted') }, lanes: [{ id: dirty('lane-1'), kind: 'external', label: dirty('Lane'), title: dirty('Lane title'), activity: dirty('tail'), phaseAvailability: dirty('plain lane') }],
        inspectors: { discovery: { summary: dirty('Summary'), href: 'https://example.test/report' } }, phaseCosts: { discovery: 'unknown' },
        cardUrl: 'https://example.test/card',
      }],
      services: { count: 1, items: [{ label: dirty('server'), age: dirty('1 min') }] },
      helpers: { count: 1, oldest: dirty('2 min'), items: [{ label: dirty('helper'), age: dirty('2 min') }] },
    }
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const repairs: unknown[] = []
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      snapshot, new Set(), new Map(), 'wt-suite', true,
      { close: () => undefined, switchScope: () => undefined, toggle: () => undefined, select: () => undefined, closeView: () => undefined, bodyColumns: 120, onRepair: (items: unknown[]) => repairs.push(...items) },
    )
    const strings = allTreeStrings(tree)
    expect(strings.length).toBeGreaterThan(0)
    expect(repairs.length).toBeGreaterThan(0)
    expect(strings.filter(({ value }) => /[\x00-\x1f\x7f]/.test(value))).toEqual([])
    expect(strings.some(({ value }) => /^\[▶ Pilot\s*\]$/.test(value))).toBe(true)
  })

  it('[grey pane criterion 2] returns a valid explanatory pane with Close when rendering throws', async () => {
    const harness = await paneHarness({ discovery: 'available', rows: [{ id: 'broken', kind: 'pilot', label: 'Broken', project: 'wt-suite', phase: 'unknown', lanes: {} }] })
    const tree = await harness.render()
    const strings = allTreeStrings(tree).map(({ value }) => value)
    expect(strings.join(' ')).toContain('The display failed: (row.lanes || []).map is not a function')
    expect(strings).toContain('[Close]')
    expect(strings.every((value) => !/[\x00-\x1f\x7f]/.test(value))).toBe(true)
  })

  it('[grey pane criterion 3] journals repaired, thrown, and slow renders with bounded sanitized records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-render-journal-'))
    try {
      const journalFile = join(root, 'plugins', 'data', 'wt-what-is-running-render.jsonl')
      mkdirSync(join(root, 'plugins', 'data'), { recursive: true })
      writeFileSync(journalFile, `${JSON.stringify({ old: 'x'.repeat(RENDER_JOURNAL_MAX_BYTES) })}\n`)
      const repaired = await paneHarness({ discovery: 'available', rows: [{ id: 'dirty', kind: 'pilot', label: 'Dirty\x1b[31m', project: 'wt-suite', phase: 'unknown', lanes: [] }] }, { slowRenderMs: 0, configDir: root }, true, true)
      await repaired.render()
      const thrown = await paneHarness({ discovery: 'available', rows: [{ id: 'broken', kind: 'pilot', label: 'Broken', project: 'wt-suite', phase: 'unknown', lanes: {} }] }, { configDir: root }, false, true)
      await thrown.render()
      await Promise.resolve()
      const records = [...repaired.journal, ...thrown.journal]
      expect(records.map((record) => record.kind)).toEqual(expect.arrayContaining(['repaired-tree', 'slow-render', 'render-throw']))
      expect(records.every((record) => typeof record.timestamp === 'string' && JSON.stringify(record.viewport) === '{"columns":120,"rows":40}')).toBe(true)
      expect(records.every((record) => !/[\x00-\x1f\x7f]/.test(String(record.detail)))).toBe(true)
      expect(statSync(journalFile).size).toBeLessThanOrEqual(RENDER_JOURNAL_MAX_BYTES)
      expect(readFileSync(journalFile, 'utf8').trim().split('\n').every((line) => JSON.parse(line))).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('[grey pane criterion 4] redraws normally on the existing scheduled refresh after a failed render', async () => {
    const harness = await paneHarness({ discovery: 'available', rows: [{ id: 'broken', kind: 'pilot', label: 'Broken', project: 'wt-suite', phase: 'unknown', lanes: {} }] })
    expect(JSON.stringify(await harness.render())).toContain('The display failed')
    harness.setSnapshot({ discovery: 'available', rows: [], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] } })
    await harness.tick()
    const recovered = JSON.stringify(await harness.render())
    expect(recovered).toContain('Nothing running in the background.')
    expect(recovered).not.toContain('The display failed')
    expect(harness.counts()).toEqual({ opens: 1, closes: 0, invalidations: 2 })
  })

  const idleSnapshot = { discovery: 'available', rows: [], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] } }
  const findByKey = (value: unknown, key: string): Record<string, unknown> | undefined => {
    if (Array.isArray(value)) { for (const item of value) { const hit = findByKey(item, key); if (hit) return hit } return undefined }
    if (!value || typeof value !== 'object') return undefined
    const props = (value as { props?: Record<string, unknown> }).props
    if (props?.key === key) return props
    return findByKey(props?.children, key)
  }

  it('bounds the real collector call with its timeout through the session wiring', async () => {
    const harness = await paneHarness(idleSnapshot, { collectorTimeoutMs: 30_000 })
    await harness.render()

    expect(harness.collectorInits().length).toBeGreaterThan(0)
    expect(COLLECTOR_TIMEOUT_MS).toBe(30_000)
    expect(harness.collectorInits().every((init) => init?.timeoutMs === 30_000)).toBe(true)
  })

  it('keeps the last snapshot through a timeout, journals the exact cause, and clears the notice after recovery', async () => {
    const good = { discovery: 'available', collectedAt: new Date(clockNow() - 40_000).toISOString(), rows: [{ id: 'still-visible', kind: 'external', project: 'wt-suite', label: 'Lane', title: 'Visible work', outcome: 'running' }], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] } }
    const recovered = { ...good, collectedAt: new Date(FIXED_NOW).toISOString(), rows: [{ ...good.rows[0], title: 'Recovered work' }] }
    let call = 0
    const harness = await paneHarness(good, { collectorTimeoutMs: 30_000 }, false, false, async () => {
      call += 1
      if (call === 1) return { exitCode: 0, stdout: JSON.stringify(good), stderr: '' }
      if (call === 2) throw Object.assign(new Error('$.process.run(node) aborted: still running after 30000ms'), { code: 'ETIMEDOUT' })
      return { exitCode: 0, stdout: JSON.stringify(recovered), stderr: '' }
    })

    await harness.tick()
    let text = textChildren(await harness.render()).join('\n')
    expect(text).toContain('Visible work')
    expect(text).toContain('updated 40 s ago · last refresh failed, retrying')
    expect(text).toContain('workflow-toolbox plugin')
    expect(text).not.toContain('$.process.run(node)')
    expect(harness.journal.at(-1)).toMatchObject({ kind: 'collector-failure', pluginVersion: '0.184.0' })
    expect(harness.journal.at(-1)?.detail).toContain('$.process.run(node) aborted: still running after 30000ms')

    const details = findByKey(await harness.render(), 'detail-toggle:row:collector-failure')
    ;(details!.onPress as () => void)()
    text = textChildren(await harness.render()).join('\n')
    expect(text).toContain('$.process.run(node) aborted: still running after 30000ms')
    expect(text).toContain('journal: ')
    expect(text).toContain('what-is-running-errors.jsonl')

    await harness.tick()
    text = textChildren(await harness.render()).join('\n')
    expect(text).toContain('Recovered work')
    expect(text).not.toContain('last refresh failed')
  })

  it('names the plugin on a first-load failure and hides technical detail until expanded', async () => {
    const technical = 'collector failed (exit code 17; exact fixture failure)'
    const harness = await paneHarness(idleSnapshot, {}, false, false, async () => ({ exitCode: 17, stdout: '', stderr: 'exact fixture failure' }))
    let text = textChildren(await harness.render()).join('\n')
    expect(text).toContain('The workflow-toolbox plugin could not read the running work; it will retry.')
    expect(text).not.toContain(technical)

    const details = findByKey(await harness.render(), 'detail-toggle:row:collector-failure')
    ;(details!.onPress as () => void)()
    text = textChildren(await harness.render()).join('\n')
    expect(text).toContain(technical)
    expect(text).toContain('what-is-running-errors.jsonl')
  })

  it('never starts overlapping slow collections', async () => {
    let calls = 0
    let finishSlow: ((value: { exitCode: number; stdout: string; stderr: string }) => void) | undefined
    const harness = await paneHarness(idleSnapshot, {}, false, false, async () => {
      calls += 1
      if (calls === 1) return { exitCode: 0, stdout: JSON.stringify(idleSnapshot), stderr: '' }
      return new Promise((resolve) => { finishSlow = resolve })
    })
    const slow = harness.tick()
    while (!finishSlow) await Promise.resolve()
    await harness.tick()
    expect(calls).toBe(2)
    finishSlow({ exitCode: 0, stdout: JSON.stringify(idleSnapshot), stderr: '' })
    await slow
  })

  it('[grey pane latch] one tick without a render does not shut an open pane', async () => {
    const harness = await paneHarness(idleSnapshot)
    expect(JSON.stringify(await harness.render())).toContain('Nothing running in the background.')
    await harness.tick()
    await harness.tick()

    expect(JSON.stringify(await harness.render())).toContain('Nothing running in the background.')
    expect(harness.counts().closes).toBe(0)
  })

  it('[grey pane latch] a pane the host still renders re-arms itself after the no-render detector stopped it', async () => {
    const harness = await paneHarness(idleSnapshot)
    await harness.render()
    for (let index = 0; index < 6; index += 1) await harness.tick()
    const timersBefore = harness.timerCount()

    expect(JSON.stringify(await harness.render())).toContain('Nothing running in the background.')
    expect(harness.timerCount()).toBe(timersBefore + 1)
    await harness.tickLatest()
    expect(JSON.stringify(await harness.render())).toContain('Nothing running in the background.')
  })

  it('[grey pane latch] a pane closed through its Close control stays closed when a late render arrives', async () => {
    const harness = await paneHarness(idleSnapshot)
    const close = findByKey(await harness.render(), 'close')
    expect(typeof close?.onPress).toBe('function')
    await (close!.onPress as () => Promise<void>)()
    const timersBefore = harness.timerCount()

    expect(JSON.stringify(await harness.render())).toBe('{}')
    expect(harness.timerCount()).toBe(timersBefore)
    expect(harness.counts().closes).toBe(1)
  })

  it('uses the test-only snapshot file seam instead of running the collector', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-fixed-snapshot-'))
    try {
      const file = join(root, 'snapshot.json')
      const expected = { discovery: 'available', rows: [], sessions: [], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'unknown', items: [] } }
      writeFileSync(file, JSON.stringify(expected))
      const calls: string[][] = []
      const snapshot = await readSnapshot({
        env: { get: async (name: string) => name === 'WT_WHAT_IS_RUNNING_SNAPSHOT_FILE' ? file : undefined },
        process: { run: async (argv: string[]) => { calls.push(argv); return processCapability().run(argv) } },
      }, {})
      expect(snapshot).toEqual(expected)
      expect(calls[0]?.at(-1)).toBe(file)
      expect(calls[0]?.join(' ')).not.toContain('const timingStartedAt')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('shows a reading state before the first collector result arrives', async () => {
    const text = JSON.stringify(await renderedTree({ discovery: 'available', rows: [], sessions: [] }, true))
    expect(text).toContain('Reading the running work…')
    expect(text).not.toContain('collector failed')
  })

  // Windows measured 8.9 s nominal / 19.3 s slow; 60 s leaves over 3x the slow-run margin.
  it('runs every assertion from the ported hardened selftest with isolated host capabilities', async () => {
    const result = await runSelftest()
    expect(result.error, result.stderr || result.stdout).toBeUndefined()
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: ')
  }, 60_000)

  it('counts completed collections rather than scheduled ticks under deterministic collector delay', async () => {
    const result = await runSelftest('polling is 2 seconds')
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  }, 40_000)

  it.skipIf(process.platform === 'win32')('keeps a live SDK run listed and names its phase, that phase model and elapsed [synthetic Linux /proc]', async () => {
    const result = await runSelftest('card 1874319379')
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 11/11')
  }, 90_000)

  it('keeps pane-open state local to one session registration', async () => {
    const result = await runSelftest('[per-session pane state] one registration')
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  })

  it('redraws this session pane after the hooks module reloads without reopening it', async () => {
    const result = await runSelftest('[hooks reload]')
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  })

  it('keeps a detail toggle open while a slow snapshot poll overlaps it', async () => {
    const result = await runSelftest('[toggle race]')
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('tests: 1/1')
  })

  it('renders non-Linux process discovery as unavailable instead of an empty process list', async () => {
    const text = await renderedText({
      discovery: 'available', rows: [], sessions: [],
      services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] },
      processDiscovery: 'unknown', processPartialReason: 'unavailable on this platform',
    })
    expect(text).toContain('unavailable on this platform')
    expect(text).not.toContain('Nothing running in the background.')
  })

  it('never prints a card id as a bare number on a row rendered outside a session', async () => {
    const cardId = '1863263447479747593'
    const snapshot = {
      discovery: 'available', sessions: undefined,
      rows: [
        { id: cardId, kind: 'pilot', label: 'Pilot', project: 'wt-suite', phase: 'unknown' },
        { id: 'lane-1', cardId, kind: 'external', label: 'External lane', project: 'wt-suite' },
      ],
      services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] },
    }
    const texts = textChildren(await renderedTree(snapshot))
    expect(texts.filter((value) => value.includes(cardId))).toEqual([`Card ${cardId}`, `Card ${cardId}`])
  })

  it('uses the collector-owned explanation for an unreadable-only partial snapshot', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      {
        discovery: 'partial', rows: [], sessions: [], collectedAt: '2026-09-20T12:00:00Z',
        collectors: { work: { availability: { status: 'partial', reason: 'unreadable: /fixture/blocked' } } },
      },
      new Set(['discovery-detail']), new Map(), 'wt-suite', true,
      { toggle: () => undefined, switchScope: () => undefined, close: () => undefined, now: Date.parse('2026-09-20T12:00:00Z'), bodyColumns: 120 },
    )
    expect(textChildren(tree)).toContain('Some running work could not be listed: unreadable: /fixture/blocked')
  })

  it('names a scan cap in the collapsed partial footer', async () => {
    const text = await renderedText({
      discovery: 'partial', rows: [], sessions: [], collectedAt: '2026-09-20T12:00:00Z',
      cappedScans: ['/fixture/capped'],
    })
    expect(text).toContain('Some running work could not be listed: scan cap reached: /fixture/capped')
  })

  it('names an unavailable reason instead of opening an empty partial detail', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      { discovery: 'partial', rows: [], sessions: [], collectedAt: '2026-09-20T12:00:00Z' },
      new Set(['discovery-detail']), new Map(), 'wt-suite', true,
      { toggle: () => undefined, switchScope: () => undefined, close: () => undefined, now: Date.parse('2026-09-20T12:00:00Z'), bodyColumns: 120 },
    )
    expect(textChildren(tree)).toContain('reason unavailable')
  })

  it('keeps an expanded lane title once and degrades a valid card link to its visible URL without Link', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const id = '1868168343559603765'
    const title = 'Pane details'
    const href = `http://localhost:3000/cards/${id}`
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button') },
      { discovery: 'available', rows: [{ id: 'lane:one', cardId: id, cardUrl: href, kind: 'external', label: 'Lane', title, outcome: 'running' }], collectedAt: '2026-09-20T12:00:00Z' },
      new Set(['lane:one']), new Map(), 'wt-suite', true,
      { toggle: () => undefined, switchScope: () => undefined, close: () => undefined, now: Date.parse('2026-09-20T12:00:00Z'), bodyColumns: 120 },
    )
    expect(textChildren(tree).filter((text) => text === title)).toHaveLength(1)
    expect(textChildren(tree)).toContain(`open card: ${href}`)
  })

  it('explains a missing Planka browser URL in expanded lane details', () => {
    const component = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
    const tree = renderPane(
      { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
      { discovery: 'available', rows: [{ id: 'lane:one', cardId: '1868168343559603765', cardUrl: null, kind: 'external', label: 'Lane', outcome: 'running' }], collectedAt: '2026-09-20T12:00:00Z' },
      new Set(['lane:one']), new Map(), 'wt-suite', true,
      { toggle: () => undefined, switchScope: () => undefined, close: () => undefined, now: Date.parse('2026-09-20T12:00:00Z'), bodyColumns: 120 },
    )
    expect(textChildren(tree)).toContain('open card unavailable: Planka browser URL is not configured')
  })

  it('offers no button on a skipped or not-started stage even when evidence is recorded for it', async () => {
    const evidence = { summary: 'Something was recorded.' }
    const pilot = {
      id: 'pilot-1', kind: 'pilot', label: 'Pilot', project: 'wt-suite', sdkLifecycle: true, phase: 'tdd',
      phaseStates: { discovery: 'done', plan: 'skipped', tdd: 'running' },
      inspectors: { discovery: evidence, plan: evidence, verify: evidence },
      phaseCosts: { plan: 'unknown', verify: 'unknown' },
    }
    const buttonLabels = (tree: unknown): string[] => {
      if (!tree || typeof tree !== 'object') return []
      const item = tree as { name?: string; props?: { children?: unknown } }
      const children = Array.isArray(item.props?.children) ? item.props.children : [item.props?.children]
      return item.name === 'Button' ? children.filter((value): value is string => typeof value === 'string') : children.flatMap(buttonLabels)
    }
    for (const snapshot of [
      { discovery: 'available', rows: [pilot] },
      { discovery: 'available', rows: [], sessions: [{ id: 'session-1', project: 'wt-suite', cards: [{ id: '1863263447479747593', actors: [pilot] }], actors: [] }] },
    ]) {
      const labels = buttonLabels(await renderedTree({ ...snapshot, services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'none', items: [] } }))
      expect(labels.some((label) => label.includes('Discovery'))).toBe(true)
      expect(labels.filter((label) => /Plan|Verify/.test(label))).toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('renders unknown process age when getconf is unavailable [synthetic Linux /proc collector]', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-clock-'))
    try {
      const paths = collector(root, { executablePlatform: 'linux' })
      writeFileSync(join(paths.procRoot, 'uptime'), '20000.00 1000.00\n')
      mkdirSync(join(paths.procRoot, '500'))
      writeFileSync(join(paths.procRoot, '500', 'status'), 'Name:\tcodex\nPPid:\t1\n')
      writeFileSync(join(paths.procRoot, '500', 'cmdline'), 'codex\0app-server\0')
      writeFileSync(join(paths.procRoot, '500', 'stat'), `500 (codex) S 1 ${Array(17).fill('0').join(' ')} 1880000\n`)
      const snapshot = await readSnapshot({ process: processCapability({ PATH: '/missing' }) }, paths)
      expect(snapshot.helpers.items[0].age).toBe('unknown')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('finds a lane launched by opencode.cmd on a simulated win32 executable surface [synthetic Linux /proc evidence]', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-wir-win32-'))
    try {
      const paths = collector(root, { executablePlatform: 'win32', processEnv: { PATH: '', PATHEXT: '.CMD;.EXE' } })
      const worktree = join(paths.suiteRoot, 'worktrees', 'cmd-lane')
      const lane = join(worktree, '.lane')
      mkdirSync(lane, { recursive: true })
      writeFileSync(join(lane, 'brief.md'), '# Brief: card 1862698281071544999: CMD lane\n')
      writeFileSync(join(lane, 'run.log'), '$ \x1b[31mecho visible\x1b[0m\twords\x07\r\n')
      writeFileSync(join(lane, 'pid'), '700')
      for (const file of ['brief.md', 'run.log', 'pid']) utimesSync(join(lane, file), new Date('2026-09-12T12:00:00Z'), new Date('2026-09-12T12:00:00Z'))
      mkdirSync(join(paths.procRoot, '700'))
      writeFileSync(join(paths.procRoot, '700', 'status'), 'Name:\topencode.exe\nPPid:\t1\n')
      writeFileSync(join(paths.procRoot, '700', 'cmdline'), ['opencode.cmd', 'run', '--dir', worktree].join('\0') + '\0')
      const snapshot = await readSnapshot({ process: processCapability() }, paths)
      const row = snapshot.rows.find((item: { id: string }) => item.id === '1862698281071544999')
      expect(row).toBeTruthy()
      expect(row.activity).toBe('$ echo visible words')
      expect(row.activity).not.toMatch(/[\x00-\x1f\x7f]/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

    type Proc = { pid: number, ppid: number, name: string, args: string[] }
    const writeProc = (procRoot: string, proc: Proc) => {
      const { pid, ppid, name, args } = proc
      mkdirSync(join(procRoot, String(pid)))
      writeFileSync(join(procRoot, String(pid), 'status'), `Name:\t${name}\nPPid:\t${ppid}\n`)
      writeFileSync(join(procRoot, String(pid), 'cmdline'), args.join('\0') + '\0')
    }
    // The shape measured on a live consultation: bwrap -> bwrap -> sh -> node, every one of them
    // carrying the companion script and its `task` request in its argv.
    const sandboxChain = (base: number, request: string): Proc[] => {
      const program = ['/usr/bin/node', '/opt/codex/scripts/codex-companion.mjs', 'task', '--fresh', '--model', 'gpt-6-astra', request]
      const shell = ['/bin/sh', '-c', 'sleep 0.5\n"$@"', 'wt-lane-net', ...program]
      const sandbox = ['/usr/bin/bwrap', '--die-with-parent', '--unshare-all', '--dir', '/run/wt-lane/bin', '--', ...shell]
      return [
        { pid: base, ppid: 1, name: 'bwrap', args: sandbox },
        { pid: base + 1, ppid: base, name: 'bwrap', args: sandbox },
        { pid: base + 2, ppid: base + 1, name: 'sh', args: shell },
        { pid: base + 3, ppid: base + 2, name: 'MainThread', args: program },
      ]
    }
    const actorsLabelled = (snapshot: { rows: unknown[], sessions: unknown[] }, label: string) => {
      const found: Array<{ processPid: number }> = []
      const walk = (value: unknown) => {
        if (Array.isArray(value)) { for (const item of value) walk(item); return }
        if (!value || typeof value !== 'object') return
        const record = value as Record<string, unknown>
        if (record.label === label && typeof record.processPid === 'number') found.push(record as { processPid: number })
        for (const child of Object.values(record)) walk(child)
      }
      walk(snapshot.rows); walk(snapshot.sessions)
      // One actor can be listed both as a row and under its session: count distinct processes.
      return [...new Map(found.map(actor => [actor.processPid, actor])).values()]
    }
    const withChains = async (chains: Proc[][], extra: Proc[] = []) => {
      const root = mkdtempSync(join(tmpdir(), 'wt-wir-sandbox-chain-'))
      try {
        // PATH is pinned so `codex` classifies by its argv name, whatever this host has installed.
        const paths = collector(root, { executablePlatform: 'linux', processEnv: { PATH: '/missing' } })
        writeFileSync(join(paths.procRoot, 'uptime'), '20000.00 1000.00\n')
        for (const proc of [...chains.flat(), ...extra]) writeProc(paths.procRoot, proc)
        return await readSnapshot({ process: processCapability() }, paths)
      } finally { rmSync(root, { recursive: true, force: true }) }
    }

    it('shows one Astra consultation row for a four-process sandbox chain, keyed on the real program', async () => {
      const snapshot = await withChains([sandboxChain(800, 'Consult on the retry policy')])
      const rows = actorsLabelled(snapshot, 'Astra consultation')
      expect(rows.map(row => row.processPid)).toEqual([803])
    })

    // The full tree seen live once the consultation is under way: the companion's detached
    // app-server broker (a second node, no `task` in its argv) under the program, the codex
    // app-server it starts, and that server's own child.
    const consultationTree = (base: number, request: string): Proc[] => [
      ...sandboxChain(base, request),
      { pid: base + 4, ppid: base + 3, name: 'MainThread', args: ['/usr/bin/node', '/opt/codex/scripts/app-server-broker.mjs', 'serve', '--endpoint', 'unix:/tmp/cxc/broker.sock', '--cwd', '/work/tree', '--pid-file', '/tmp/cxc/broker.pid'] },
      { pid: base + 5, ppid: base + 4, name: 'codex', args: ['codex', 'app-server'] },
      { pid: base + 6, ppid: base + 5, name: 'codex-code-mode', args: ['codex-code-mode'] },
    ]

    it('shows one row for a live consultation tree with its broker and codex server, and lists none of them as a helper', async () => {
      const unrelated: Proc = { pid: 600, ppid: 1, name: 'codex', args: ['codex', 'app-server'] }
      const snapshot = await withChains([consultationTree(800, 'Consult on the retry policy')], [unrelated])
      expect(actorsLabelled(snapshot, 'Astra consultation').map(row => row.processPid)).toEqual([803])
      const listed = snapshot.helpers.items.map((item: { pid: number }) => item.pid)
      // Control: a codex server outside any consultation IS listed, so the absence of 805 (the same
      // shape, two hops below the program) is read, not assumed.
      expect(listed).toContain(600)
      expect(listed).not.toContain(805)
    })

    it('shows two rows for two concurrent consultations', async () => {
      const snapshot = await withChains([sandboxChain(800, 'First question'), sandboxChain(900, 'Second question')])
      expect(actorsLabelled(snapshot, 'Astra consultation').map(row => row.processPid).sort()).toEqual([803, 903])
    })

    it('shows one Refutation row for a sandboxed refutation', async () => {
      const snapshot = await withChains([sandboxChain(800, 'Refute the claim that the cache is safe')])
      expect(actorsLabelled(snapshot, 'Refutation').map(row => row.processPid)).toEqual([803])
      expect(actorsLabelled(snapshot, 'Astra consultation')).toEqual([])
    })

    it('still treats a helper started inside the sandbox, beside the program, as part of the consultation', async () => {
      const helper: Proc = { pid: 805, ppid: 802, name: 'codex', args: ['codex', 'app-server'] }
      const unrelated: Proc = { pid: 600, ppid: 1, name: 'codex', args: ['codex', 'app-server'] }
      const snapshot = await withChains([sandboxChain(800, 'Consult on the retry policy')], [helper, unrelated])
      const listed = snapshot.helpers.items.map((item: { pid: number }) => item.pid)
      expect(listed).toContain(600)
      expect(listed).not.toContain(805)
    })

    it('keeps a distinct consultation started inside another one as its own row', async () => {
      const outer = sandboxChain(800, 'Outer question')
      const inner: Proc = { pid: 810, ppid: 803, name: 'MainThread', args: ['/usr/bin/node', '/opt/codex/scripts/codex-companion.mjs', 'task', '--fresh', '--model', 'gpt-6-astra', 'Inner question'] }
      const snapshot = await withChains([outer], [inner])
      expect(actorsLabelled(snapshot, 'Astra consultation').map(row => row.processPid).sort()).toEqual([803, 810])
    })

    it('treats a helper started by a refutation lane as part of that task', async () => {
      const root = mkdtempSync(join(tmpdir(), 'wt-wir-refutation-lane-'))
      try {
        const paths = collector(root, { executablePlatform: 'linux', processEnv: { PATH: '/missing' } })
        writeFileSync(join(paths.procRoot, 'uptime'), '20000.00 1000.00\n')
        const worktree = join(paths.suiteRoot, 'worktrees', 'refutation-lane')
        mkdirSync(join(worktree, '.lane'), { recursive: true })
        writeFileSync(join(worktree, '.lane', 'brief.md'), '# Brief: refutation lane\n')
        writeFileSync(join(worktree, '.lane', 'run.log'), 'working\n')
        writeFileSync(join(worktree, '.lane', 'route.json'), JSON.stringify({ laneRole: 'refutation' }))
        for (const proc of [
          { pid: 700, ppid: 1, name: 'opencode', args: ['opencode', 'run', '--dir', worktree] },
          { pid: 705, ppid: 700, name: 'codex', args: ['codex', 'app-server'] },
          { pid: 600, ppid: 1, name: 'codex', args: ['codex', 'app-server'] },
        ]) writeProc(paths.procRoot, proc)
        const snapshot = await readSnapshot({ process: processCapability() }, paths)
        const listed = snapshot.helpers.items.map((item: { pid: number }) => item.pid)
        expect(listed).toContain(600)
        expect(listed).not.toContain(705)
      } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('shows one lane for an opencode run started inside a sandbox', async () => {
      const root = mkdtempSync(join(tmpdir(), 'wt-wir-sandbox-opencode-'))
      try {
        const paths = collector(root, { executablePlatform: 'linux' })
        const worktree = join(paths.suiteRoot, 'worktrees', 'sandboxed-lane')
        mkdirSync(join(worktree, '.lane'), { recursive: true })
        writeFileSync(join(worktree, '.lane', 'brief.md'), '# Brief: sandboxed lane\n')
        writeFileSync(join(worktree, '.lane', 'run.log'), 'working\n')
        const program = ['opencode', 'run', '--dir', worktree, '--model', 'openai/gpt-6-luna']
        const shell = ['/bin/sh', '-c', '"$@"', 'wt-lane-net', ...program]
        const sandbox = ['/usr/bin/bwrap', '--die-with-parent', '--dir', '/run/wt-lane/bin', '--', ...shell]
        for (const proc of [
          { pid: 700, ppid: 1, name: 'bwrap', args: sandbox },
          { pid: 701, ppid: 700, name: 'bwrap', args: sandbox },
          { pid: 702, ppid: 701, name: 'sh', args: shell },
          { pid: 703, ppid: 702, name: 'opencode', args: program },
        ]) writeProc(paths.procRoot, proc)
        const snapshot = await readSnapshot({ process: processCapability() }, paths)
        const lanes = JSON.stringify(snapshot.rows).match(/"worktree":"[^"]*sandboxed-lane"/g) || []
        expect(lanes).toHaveLength(1)
        expect(snapshot.rows.map((row: { processPid?: number }) => row.processPid).filter(Boolean)).toEqual([703])
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
