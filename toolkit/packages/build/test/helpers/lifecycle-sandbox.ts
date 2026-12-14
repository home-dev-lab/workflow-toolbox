import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { fixtureKey, fixtureRoot } from './fixture-path.js'

export function lifecycleSandbox() {
  const memory = memoryFiles()
  const { fs } = memory
  const root = resolve(fixtureRoot, 'work'), archiveRoot = resolve(fixtureRoot, 'archive')
  for (const directory of [root, archiveRoot, `${root}/.lane`, '/fixture/home']) fs.mkdirSync(directory, { recursive: true })
  const changelogSkillPath = '/fixture/changelog.md'
  fs.writeFileSync(changelogSkillPath, '---\nname: changelog\n---\nChangelog fixture instructions.\n')
  const require = createRequire(import.meta.url)
  const sdkRequire = Object.assign((specifier: string) => require(specifier), { resolve: require.resolve })
  const git = (command: string, args: string[], options: Record<string, unknown>): string => {
    expect(command).toBe('git')
    expect(fixtureKey(String(options.cwd))).toMatch(/^\/fixture\//)
    expect(fs.statSync(String(options.cwd)).isDirectory()).toBe(true)
    if (JSON.stringify(args) === '["rev-parse","HEAD"]') return '0123456789abcdef0123456789abcdef01234567\n'
    if (JSON.stringify(args) === '["check-ignore","--no-index",".claude/reports/archive"]') return ''
    if (args.includes('ls-files')) return ''
    if (args.includes('show')) throw Object.assign(new Error('missing committed instructions'), { status: 128 })
    throw new Error(`unscripted git: ${JSON.stringify(args)}`)
  }
  let instant = 1_797_120_000_000
  class Clock extends globalThis.Date {
    constructor(value: number | string = instant) { super(value) }
    static now() { return instant++ }
  }
  const process = { env: { HOME: '/fixture/home', WT_LANE_SANDBOX: 'off' }, pid: 42, execPath: '/runtime/node', platform: 'linux', getuid: () => 1000,
    cwd: () => root, stdout: { write: () => {} }, stderr: { on: () => {}, write: () => {} } }
  const childProcess = { execFileSync: git, spawn: fakeSpawn(fs, process) }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:child_process': childProcess,
    'node:os': { homedir: () => '/fixture/home', tmpdir: () => '/fixture', userInfo: () => ({ homedir: '/fixture/home' }) } },
  { process, console, Date: Clock, structuredClone,
    setTimeout: (callback: () => void, ms: number) => { instant += ms; queueMicrotask(callback); return 1 }, clearTimeout: () => {} })
  const file = resolve(import.meta.dirname, '../../../../../plugin/bin/lib/sdk-pilot-lifecycle-server.mjs')
  const createLifecycleServer = sandbox.load(file).createLifecycleServer as (options: Record<string, unknown>) => unknown
  return { ...memory, root, archiveRoot, load: sandbox.load, childProcess, Clock, process, git, createLifecycleServer: (options: Record<string, unknown>) =>
    createLifecycleServer({ ...options, git, now: () => 1_800_000_000_000, sdkRequire, executorEnv: {}, testFramework: 'vitest', changelogSkillPath }) }
}

function fakeSpawn(fs: ReturnType<typeof memoryFiles>['fs'], process: Record<string, unknown>) {
  return (program: string, args: string[], options: { env: Record<string, string>; stdio: [string, number, number] }) => {
    expect(program).toBe('/runtime/node')
    const child = new EventEmitter()
    queueMicrotask(() => {
      let signal: string | null = null
      const childContext = { ...process, argv: [program, ...args], env: options.env, exitCode: 0,
        stdout: { write: (text: string) => fs.writeFileSync(options.stdio[1], text) },
        stderr: { write: (text: string) => fs.writeFileSync(options.stdio[2], text) },
        kill: (_pid: number, value: string) => { signal = value } }
      try {
        moduleSandbox({ 'node:fs': fs }, { process: childContext },
          (file) => String(fs.readFileSync(file, 'utf8'))).load(args[0]!)
        child.emit('close', childContext.exitCode, signal)
      } catch (error) { child.emit('error', error) }
    })
    return child
  }
}
