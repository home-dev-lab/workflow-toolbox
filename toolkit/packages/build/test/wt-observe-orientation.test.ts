// wt-observe-orientation.test.ts — known-answer coverage for the checkout orientation and the
// non-main refusal of the shipped `wt-observe start`. The command runs in this process: git, the
// server child, its health answers and the process table are doubles; the checkout and the state
// directory are real files in an owned temporary folder. The real launch lives in the
// integration twin.
import { closeSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

interface ServerChild { pid: number; port: number; configDir: string }
interface SpawnOptions { cwd: string; env: Record<string, string | undefined>; stdio: [string, number, number] }

const world = vi.hoisted(() => ({
  root: '',
  home: '',
  /** null = the checkout is not a git repository. */
  branch: 'main' as string | null,
  server: null as ServerChild | null,
  launches: 0,
  serverPid: 424_242,
}))
const SERVER_PORT = 43_210
const realPlatform = process.platform

/** Answers like git: a newline ends every answer, and a directory without a repository fails. */
function gitDouble(command: string, args: readonly string[]): string {
  expect(command).toBe('git')
  expect(args.slice(0, 2)).toEqual(['-C', world.root])
  if (world.branch === null) throw Object.assign(new Error('fatal: not a git repository'), { status: 128 })
  const query = args.slice(2).join(' ')
  if (query === 'branch --show-current') return `${world.branch}\n`
  if (query === 'rev-parse --short HEAD') return 'abcdef1\n'
  throw new Error(`unscripted git call: ${query}`)
}

/** The server child: it listens where the environment it was HANDED says, and announces the port in its log. */
function serverDouble(command: string, args: readonly string[], options: SpawnOptions) {
  expect(command).toBe(process.execPath)
  expect(args[0]).toBe(realpathSync(join(world.root, 'node_modules/tsx/cli.mjs')))
  expect(args.slice(2)).toEqual(['--internal-serve', 'apps/observe-ui/server/dev-api.ts'])
  expect(options.cwd).toBe(world.root)
  const requested = Number(options.env['OBSERVE_UI_SERVER_PORT'])
  const port = requested === 0 ? SERVER_PORT : requested
  world.server = { pid: world.serverPid, port, configDir: String(options.env['CLAUDE_CONFIG_DIR']) }
  world.launches++
  writeSync(options.stdio[1], `[observe-ui] app + run discovery on http://127.0.0.1:${port}\n`)
  closeSync(options.stdio[1])
  return { pid: world.serverPid, once: () => {}, unref: () => {} }
}

vi.mock('node:child_process', () => ({
  execFileSync: (command: string, args: readonly string[]) => gitDouble(command, args),
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => serverDouble(command, args, options),
}))

vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), homedir: () => world.home }))

// Process identity is read from the kernel's process files; the fixture server has its own.
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const kernelFiles: Record<string, string> = {
    '/proc/sys/kernel/random/boot_id': 'fixture-boot\n',
    [`/proc/${world.serverPid}/stat`]: `${world.serverPid} (node) S ${'0 '.repeat(18)}73 0`,
  }
  const readFileSync = (path: string, encoding?: BufferEncoding) => kernelFiles[path] ?? real.readFileSync(path, encoding)
  return { ...real, readFileSync }
})

async function healthDouble(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input))
  expect([url.hostname, url.pathname]).toEqual(['127.0.0.1', '/api/health'])
  const { server } = world
  if (server === null || Number(url.port) !== server.port) {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  }
  return Response.json({ app: 'observe-ui', ...server, startedAt: '2026-01-01T00:00:00.000Z' })
}

function killDouble(pid: number, signal?: string | number): true {
  if (world.server?.pid !== pid) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  if (signal !== 0) world.server = null
  return true
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function writeCheckout(root: string): void {
  write(join(root, 'package.json'), '{}\n')
  write(join(root, 'apps/observe-ui/package.json'), '{"name":"@workflow-toolbox/observe-ui"}\n')
  write(join(root, 'apps/observe-ui/dist/assets/index-selftest.js'), 'selftest\n')
  write(join(root, 'apps/observe-ui/server/dev-api.ts'), '// served by the double\n')
  write(join(root, 'node_modules/tsx/package.json'), '{"name":"tsx","exports":{"./cli":"./cli.mjs"}}\n')
  write(join(root, 'node_modules/tsx/cli.mjs'), '// started by the double\n')
}

// The specifier is a value because the shipped bundle carries no type declarations.
const shippedCommand: string = new URL('../../../../plugin/bin/wt-observe.mjs', import.meta.url).href
const { main } = await import(shippedCommand) as { main: (argv: readonly string[]) => Promise<number> }

async function run(...args: string[]): Promise<{ status: number; text: string }> {
  let text = ''
  const capture = acceptingWrite(chunk => { text += chunk })
  const spies = [process.stdout, process.stderr].map((stream) => vi.spyOn(stream, 'write').mockImplementation(capture))
  try {
    return { status: await main(args), text }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), 'wt-observe-orientation-'))
  Object.assign(world, { root: join(directory, 'checkout'), home: join(directory, 'home'), branch: 'main', server: null, launches: 0 })
  writeCheckout(world.root)
  mkdirSync(world.home)
  vi.stubEnv('DWT_OBSERVE_ROOT', world.root)
  vi.stubEnv('OBSERVE_UI_SERVER_PORT', '0')
  vi.stubEnv('XDG_STATE_HOME', join(directory, 'state'))
  vi.stubEnv('XDG_CONFIG_HOME', join(directory, 'config'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(world.home, '.claude'))
  vi.stubEnv('WT_OBSERVE_HEALTH_TIMEOUT_MS', undefined)
  vi.stubGlobal('fetch', healthDouble)
  vi.useFakeTimers({ now: 1_700_000_000_000 })
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
  vi.spyOn(process, 'kill').mockImplementation(killDouble)
  Object.defineProperty(process, 'platform', { value: 'linux' })
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dirname(world.root), { recursive: true, force: true })
})

it('main proceeds and prints branch, head, and bundle', async () => {
  const { status, text } = await run('start')
  expect(status, text).toBe(0)
  expect(text).toMatch(/branch=main\b/)
  expect(text).toMatch(/head=[0-9a-f]{7}\b/)
  expect(text).toMatch(/bundle=apps\/observe-ui\/dist\/assets\/index-selftest\.js/)
  expect(world.launches).toBe(1)
})

it('status reads branch, head, and bundle from server.json', async () => {
  expect((await run('start')).status).toBe(0)
  const { status, text } = await run('status')
  expect(status, text).toBe(0)
  expect(text).toMatch(/branch\s+: main/)
  expect(text).toMatch(/head\s+: [0-9a-f]{7}/)
  expect(text).toMatch(/bundle\s+: apps\/observe-ui\/dist\/assets\/index-selftest\.js/)
})

it('branch is refused with checkout remedy', async () => {
  world.branch = 'selftest-branch'
  const { status, text } = await run('start')
  expect(status).not.toBe(0)
  expect(text).toContain(`git -C ${world.root} checkout main`)
  expect(text).toContain('pnpm ui:build')
  expect(world.launches).toBe(0)
})

it('allow-branch proceeds and prints a loud override', async () => {
  expect((await run('start')).status).toBe(0)
  world.branch = 'selftest-branch'
  const { status, text } = await run('start', '--allow-branch')
  expect(status, text).toBe(0)
  expect(text).toMatch(/ALLOW-BRANCH OVERRIDE/)
  expect(text).toMatch(/branch=selftest-branch\b/)
  expect(world.launches, 'the server already running is adopted').toBe(1)
})

it('a checkout git cannot describe is refused before any launch', async () => {
  world.branch = null
  const { status, text } = await run('start')
  expect(status).not.toBe(0)
  expect(text).toContain(`cannot identify the observe checkout at ${world.root}`)
  expect(world.launches).toBe(0)
})
import { acceptingWrite } from '../../../test-support/captured-output.mjs'
