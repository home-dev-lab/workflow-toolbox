import * as realFs from 'node:fs'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { fixtureKey } from './fixture-path.js'

function floorRunner(fs: typeof realFs | ReturnType<typeof memoryFiles>['fs'], Clock: { new(value?: string | number): Date; now(): number }, advance: () => void,
  identities: Map<number, { pid: number; argv: string[]; startTime: number }>, worktrees: Map<string, string[]>) {
  return function run(file: string, args: string[], env: Record<string, string | undefined>, count = 1) {
    let stdout = '', stderr = '', status = 0
    const exit = (code: number) => { status = code; throw exit }
    const process = { env, platform: 'linux', pid: 42, getuid: () => 1000, argv: ['node', file, ...args],
      cwd: () => '/fixture', stdout: { on: () => {}, write: (text: string) => { stdout += text } },
      stderr: { on: () => {}, write: (text: string) => { stderr += text } }, exit }
    const spawnSync = (binary: string, argv: string[], options: Record<string, unknown>) => {
      if (binary !== 'git' || JSON.stringify(argv.slice(2)) !== '["worktree","list","--porcelain","-z"]') throw new Error(`unexpected process ${binary} ${JSON.stringify(argv)}`)
      if (options.encoding !== 'utf8' || options.timeout !== 5000) throw new Error('unexpected git options')
      const project = argv[1]!
      return fixtureKey(env.PATH ?? '').endsWith('/empty-path') ? { status: null, error: { code: 'ENOENT' } }
        : { status: 0, stdout: (worktrees.get(fixtureKey(project)) ?? [project]).map(path => `worktree ${path}\0HEAD ${'1'.repeat(40)}\0\0`).join('') }
    }
    const modules = { 'node:fs': fs, 'node:os': fixtureOs(env),
      'node:child_process': { spawnSync } }
    const scheduled: number[] = []
    const globals = { process, Date: Clock, console, setTimeout: (_callback: unknown, ms: number) => { scheduled.push(ms); return 1 } }
    const sandbox = moduleSandbox(modules, globals)
    isolateHostPaths(sandbox, file, fixtureOs(env).homedir())
    const supervisor = sandbox.load(resolve(dirname(file), 'lib/lane-supervisor-core.mjs'))
    supervisor.inspectProcess = (pid: number) => identities.get(pid) ?? null
    const classifyLane = supervisor.classifyLane as (record: unknown, options: unknown) => unknown
    supervisor.classifyLane = (record: unknown) => classifyLane(record, {
      inspect: (pid: number) => identities.get(pid), platform: 'linux',
      processExists: (pid: number) => identities.has(pid), processState: () => 'S',
    })
    if (env.NODE_OPTIONS) {
      const inFlight = sandbox.load(resolve(dirname(file), 'lib/wake-floor-in-flight.mjs'))
      inFlight.sessionLaneInFlight = () => { throw new Error(`first\r\n${'x'.repeat(250)}`) }
    }
    const require = fixtureRequire(file, modules, sandbox.load)
    try {
      const iterator = entryGenerator(file)(require, {}, process, Clock, globals.setTimeout)
      advanceFloor(iterator, count, advance, scheduled)
    } catch (error) { if (error !== exit) throw error }
    return { stdout, stderr, status }
  }
}

function isolateHostPaths(sandbox: ReturnType<typeof moduleSandbox>, file: string, home: string) {
  const hostPaths = sandbox.load(resolve(dirname(file), 'lib/host/lane-host-dir.mjs'))
  const laneHostDir = hostPaths.laneHostDir as (worktree: string, options: unknown) => string
  hostPaths.laneHostDir = (worktree: string) => laneHostDir(worktree, { home, platform: 'linux', insideSandbox: false })
}

function fixtureOs(env: Record<string, string | undefined>) {
  const home = env.HOME || '/fixture/home'
  return { homedir: () => home, tmpdir: () => home, userInfo: () => ({ homedir: home }) }
}

function advanceFloor(iterator: Generator<unknown, unknown, unknown>, count: number, advance: () => void, scheduled: number[]) {
  let step = iterator.next()
  for (let index = 0; index < count && !step.done; index++) {
    const milliseconds = scheduled.shift()
    if (milliseconds !== 60) throw new Error(`unexpected floor cadence: ${milliseconds}`)
    advance(); step = iterator.next()
  }
  iterator.return(undefined)
}

function fixtureRequire(file: string, modules: Record<string, unknown>, load: (file: string) => unknown) {
  const local = createRequire(file)
  return (name: string) => name in modules ? modules[name] : name.startsWith('.') ? load(local.resolve(name)) : local(name)
}

export function wakeFloorFixture(fileSystem?: typeof realFs) {
  const memory = memoryFiles(), fs = fileSystem ?? memory.fs
  if (!fileSystem) fs.mkdirSync('/fixture')
  let ticks = 1_797_120_000_000
  class Clock extends globalThis.Date {
    constructor(value: string | number = ticks) { super(value) }
    static now() { return ticks }
  }
  const identities = new Map<number, { pid: number; argv: string[]; startTime: number }>()
  const worktrees = new Map<string, string[]>()
  return { ...memory, fs, Clock, identities, worktrees, run: floorRunner(fs, Clock, () => { ticks += 60 }, identities, worktrees) }
}

function entryGenerator(file: string) {
  const source = readFileSync(file, 'utf8').replace(/^#![^\n]*\n/, '')
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    transformers: { before: [context => {
      const visit: ts.Visitor = node => {
        if (ts.isAwaitExpression(node)) return context.factory.createYieldExpression(undefined, ts.visitNode(node.expression, visit) as ts.Expression)
        if (ts.isMetaProperty(node)) return context.factory.createObjectLiteralExpression([
          context.factory.createPropertyAssignment('url', context.factory.createStringLiteral(pathToFileURL(file).href)),
          context.factory.createPropertyAssignment('dirname', context.factory.createStringLiteral(dirname(file))),
        ])
        return ts.visitEachChild(node, visit, context)
      }
      return source => ts.visitNode(source, visit) as ts.SourceFile
    }] },
  }).outputText
  const Generator = Object.getPrototypeOf(function* () {}).constructor as new (...args: string[]) => (...args: unknown[]) => Generator<unknown, unknown, unknown>
  return new Generator('require', 'exports', 'process', 'Date', 'setTimeout', code)
}
