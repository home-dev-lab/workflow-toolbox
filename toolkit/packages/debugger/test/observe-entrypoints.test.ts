import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { main, scanRunsForPrune } from '../src/observe-cli.js'
import { readBootId, readProcStartStamp } from '../src/observe-identity.js'
import { serializeObservePidfile, type ObservePidfile } from '../src/observe-lifecycle.js'
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('../../build/test/helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})

const fixtureProcess = { platform: 'linux', pid: 4242 }
const made: string[] = []
let root: string
const servers: Server[] = []
const process = { ...globalThis.process, env: {} as NodeJS.ProcessEnv, ...fixtureProcess,
  cwd: () => root, stdout: { write: (text: string) => typeof text === 'string' },
  stderr: { write: (text: string) => typeof text === 'string' } }

const transport = vi.hoisted(() => ({
  handler: null as null | ((request: { url: string }, response: {
    statusCode: number; setHeader: () => void; end: (body?: string) => void
  }) => void),
  branch: 'main',
  calls: [] as string[],
}))

vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(), homedir: () => root,
  tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir,
}))

vi.mock('node:http', () => ({
  createServer: (handler: typeof transport.handler) => {
    transport.handler = handler
    return {
      address: () => ({ port: 43210 }),
      listen: (port: number, host: string, ready: () => void) => {
        expect([port, host]).toEqual([0, '127.0.0.1'])
        ready()
      },
      close: () => { transport.handler = null },
    }
  },
}))

function fakeGit(command: string, args: readonly string[], options: { cwd?: string; encoding?: string }): string {
  expect(command).toBe('git')
  expect(options.encoding).toBe('utf8')
  const rootPath = join(root, 'observatory')
  const allowed = [
    ['init', '--initial-branch=main', rootPath], ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'], ['config', 'commit.gpgSign', 'false'],
    ['add', '.'], ['commit', '-m', 'fixture'], ['switch', '-c', 'feature'],
    ['-C', rootPath, 'branch', '--show-current'], ['-C', rootPath, 'rev-parse', '--short', 'HEAD'],
  ]
  expect(allowed).toContainEqual(args)
  expect(options.cwd).toBe(args[0] === 'init' || args[0] === '-C' ? undefined : rootPath)
  transport.calls.push(JSON.stringify([command, args, options]))
  if (args[0] === 'switch') transport.branch = 'feature'
  if (args.includes('--show-current')) return `${transport.branch}\n`
  if (args.includes('rev-parse')) return 'abcdef1\n'
  return ''
}

vi.mock('node:child_process', () => ({
  spawnSync: (command: string, args: string[], options: { cwd?: string; encoding?: string }) => ({
    status: 0, stdout: fakeGit(command, args, options), stderr: '',
  }),
  execFileSync: (...args: Parameters<typeof fakeGit>) => fakeGit(...args),
  spawn: () => { throw new Error('unexpected process spawn') },
}))

vi.mock('../src/observe-identity.js', () => ({
  readBootId: () => 'fixture-boot',
  readProcStartStamp: (pid: number) => pid === 4242 ? 73 : null,
  pidState: (pf: ObservePidfile | null) => ({
    alive: pf?.pid === 4242,
    idMatch: pf?.pid === 4242 && pf.bootId === 'fixture-boot' && pf.procStartTicks === 73,
  }),
}))

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  expect(url.hostname).toBe('127.0.0.1')
  expect(['1', '43210']).toContain(url.port)
  transport.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
  if (transport.handler === null) throw Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } })
  let body = ''
  const response = { statusCode: 200, setHeader: () => {}, end: (text = '') => { body = text } }
  transport.handler({ url: url.pathname }, response)
  return new Response(response.statusCode === 204 ? null : body, { status: response.statusCode })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-observe-entry-'))
  made.push(root)
  process.env = {}
  vi.stubGlobal('process', process)
  vi.stubGlobal('fetch', fakeFetch)
  vi.useFakeTimers({ now: 1_700_000_000_000 })
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
  transport.branch = 'main'
  transport.calls = []
  process.env['XDG_STATE_HOME'] = join(root, 'state')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, '.claude')
  process.env['OBSERVE_UI_SERVER_PORT'] = '1'
  mkdirSync(join(root, '.claude', 'projects'), { recursive: true })
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) server.close()
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

function touch(path: string, body = '{}'): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

function runGit(args: string[], cwd?: string): void {
  // Fixture setup changes only the scripted Git state; it never launches Git.
  expect(fakeGit('git', args, { ...(cwd === undefined ? {} : { cwd }), encoding: 'utf8' })).toBe('')
}

function pidfile(overrides: Partial<ObservePidfile> = {}): ObservePidfile {
  return {
    pid: 2_147_483_647,
    port: 1,
    configDir: process.env['CLAUDE_CONFIG_DIR']!,
    bootId: 'not-this-boot',
    procStartTicks: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    sources: [process.env['CLAUDE_CONFIG_DIR']!],
    ...overrides,
  }
}

describe('wt-observe entry dispatch', () => {
  it('characterizes help, unknown commands, and config source/remote persistence', async () => {
    const source = join(root, 'source')
    mkdirSync(source)

    expect(await main(['--help'])).toBe(0)
    expect(await main(['-h'])).toBe(0)
    expect(await main(['launch', '--help'])).toBe(0)
    expect(await main(['launch', '-h'])).toBe(0)
    expect(await main(['constructor', '--help'])).toBe(2)
    expect(await main(['not-a-command'])).toBe(2)
    expect(await main(['config', 'not-an-action'])).toBe(2)
    expect(await main(['config', 'add-source', source])).toBe(0)
    expect(await main(['config', 'add-source', source])).toBe(0)
    expect(await main(['config'])).toBe(0)
    expect(await main(['config', 'show'])).toBe(0)
    expect(await main(['config', 'remove-source', source])).toBe(0)
    expect(await main(['config', 'remove-source', source])).toBe(0)
    expect(await main(['config', 'add-remote', 'https://example.test/', '--token-file', join(root, 'token')])).toBe(0)
    expect(await main(['config', 'add-remote', 'https://example.test/', '--token', 'secret', '--label', 'replaced'])).toBe(0)
    expect(await main(['config', 'add-remote', 'https://second.example.test/'])).toBe(0)
    expect(await main(['config', 'show'])).toBe(0)
    expect(await main(['config', 'remove-remote', 'https://example.test'])).toBe(0)
    expect(await main(['config', 'remove-remote', 'https://absent.example.test'])).toBe(0)
    expect(await main(['config', 'add-remote', 'file:///tmp/nope'])).toBe(1)
  })

  it('characterizes absent and stale pidfile status/stop behavior', async () => {
    expect(await main(['stop'])).toBe(0)
    expect(await main([])).toBe(0)
    expect(await main(['status'])).toBe(0)

    const path = join(process.env['XDG_STATE_HOME']!, 'wt-observe', 'server.json')
    touch(path, serializeObservePidfile(pidfile()))
    expect(await main(['status'])).toBe(0)
    expect(await main(['stop'])).toBe(0)
    expect(existsSync(path)).toBe(false)
  })

  it('prunes only completed matching runs and preserves live runs without JSON', async () => {
    const config = process.env['CLAUDE_CONFIG_DIR']!
    const session = join(config, 'projects', 'slug', 'session')
    const json = join(session, 'workflows', 'wf_characterized.json')
    const script = join(session, 'workflows', 'scripts', 'probe-characterized-wf_characterized.js')
    const liveScript = join(session, 'workflows', 'scripts', 'probe-live-wf_live.js')
    touch(json)
    touch(script, '// completed')
    touch(liveScript, '// live')

    expect(scanRunsForPrune([config, config])).toHaveLength(1)
    expect(await main(['prune', '--run', 'wf_characterized'])).toBe(0)
    expect(existsSync(json)).toBe(true)
    expect(await main(['prune', '--run', 'wf_characterized', '--yes'])).toBe(0)
    expect(existsSync(json)).toBe(false)
    expect(existsSync(liveScript)).toBe(true)
    expect(await main(['prune', '--older-than', 'nonsense'])).toBe(2)
    expect(await main(['prune', '--run', 'wf_absent'])).toBe(0)
  })

  it('drives launch, await, and resume against an identity-verified local server', async () => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const url = request.url ?? ''
      if (url === '/api/health') {
        response.end(JSON.stringify({
          app: 'observe-ui',
          pid: process.pid,
          port: (server.address() as { port: number }).port,
          configDir: process.env['CLAUDE_CONFIG_DIR'],
          startedAt: '2026-01-01T00:00:00.000Z',
          launchEnabled: true,
        }))
      } else if (url === '/api/launch') {
        response.end(JSON.stringify({ runId: 'wf_done' }))
      } else if (url === '/api/workflows') {
        response.end('[]')
      } else if (url === '/api/runs/live') {
        response.end(JSON.stringify([{ runId: 'wf_done', finished: true, status: 'completed' }]))
      } else if (url === '/api/runs/wf_done') {
        response.end(JSON.stringify({ status: 'completed', io: { result: { marker: 'characterized' } } }))
      } else if (url === '/api/runs/wf_done/recover') {
        response.end(JSON.stringify({ runId: 'wf_recovered' }))
      } else {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'missing' }))
      }
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const path = join(process.env['XDG_STATE_HOME']!, 'wt-observe', 'server.json')
    touch(path, serializeObservePidfile(pidfile({
      pid: process.pid,
      port,
      bootId: readBootId(),
      procStartTicks: readProcStartStamp(process.pid),
      token: 'characterization-token',
    })))

    expect(await main(['status'])).toBe(0)
    expect(await main(['launch', 'workflow.js', '--args', '{"perAgent":{"model":"sonnet"}}'])).toBe(0)
    expect(await main(['await', 'wf_done', '--poll-s', '0.001'])).toBe(0)
    expect(await main(['resume', 'wf_done'])).toBe(0)
  })

  it('fails launch inputs before contacting a server', async () => {
    expect(await main(['launch'])).toBe(1)
    expect(await main(['launch', 'workflow.js', '--args', '{'])).toBe(1)
    expect(await main(['launch', 'workflow.js', '--args', '{}'])).toBe(1)
    expect(await main(['launch', 'workflow.js', '--args', '{"perAgent":{"model":"sonnet"},"capabilities":7}'])).toBe(1)
    expect(await main(['await'])).toBe(1)
    expect(await main(['resume'])).toBe(1)
  })

  it('characterizes server-side launch refusals, failed await output, timeout, and recovery refusal', async () => {
    let mode = 'launch-404'
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const port = (server.address() as { port: number }).port
      const url = request.url ?? ''
      if (url === '/api/health') {
        response.end(JSON.stringify({ app: 'observe-ui', pid: process.pid, port, configDir: process.env['CLAUDE_CONFIG_DIR'], startedAt: '2026-01-01T00:00:00.000Z' }))
      } else if (url === '/api/workflows') {
        response.end(JSON.stringify([{ id: 'available.js' }]))
      } else if (url === '/api/launch' && mode === 'launch-404') {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'unknown workflow' }))
      } else if (url === '/api/launch' && mode === 'launch-disabled') {
        response.statusCode = 403
        response.end(JSON.stringify({ error: 'disabled', code: 'launch-disabled' }))
      } else if (url === '/api/launch' && mode === 'token-rejected') {
        response.statusCode = 403
        response.end(JSON.stringify({ error: 'forbidden' }))
      } else if (url === '/api/runs/live' && mode === 'await-failed') {
        response.end(JSON.stringify([{ runId: 'wf_failed', finished: true, status: 'failed' }]))
      } else if (url === '/api/runs/wf_failed' && mode === 'await-failed') {
        response.end(JSON.stringify({ status: 'failed', error: 'characterized failure' }))
      } else if (url === '/api/runs/live' && mode === 'await-timeout') {
        response.end('[]')
      } else if (url === '/api/runs/wf_missing' && mode === 'await-timeout') {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'missing' }))
      } else if (url.endsWith('/recover') && mode === 'recover-refused') {
        response.statusCode = 409
        response.end(JSON.stringify({ error: 'not recoverable', code: 'not-failed' }))
      } else {
        response.statusCode = 500
        response.end(JSON.stringify({ error: 'unexpected test route' }))
      }
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const path = join(process.env['XDG_STATE_HOME']!, 'wt-observe', 'server.json')
    touch(path, serializeObservePidfile(pidfile({
      pid: process.pid,
      port,
      bootId: readBootId(),
      procStartTicks: readProcStartStamp(process.pid),
      token: 'characterization-token',
    })))
    const launch = ['launch', 'workflow.js', '--args', '{"perAgent":{"model":"sonnet"}}']

    expect(await main(launch)).toBe(1)
    mode = 'launch-disabled'
    expect(await main(launch)).toBe(1)
    mode = 'token-rejected'
    expect(await main(launch)).toBe(1)
    mode = 'await-failed'
    expect(await main(['await', 'wf_failed', '--poll-s', '0.001'])).toBe(2)
    mode = 'await-timeout'
    expect(await main(['await', 'wf_missing', '--timeout-s', '-1', '--poll-s', '0.001'])).toBe(3)
    mode = 'recover-refused'
    expect(await main(['resume', 'wf_failed'])).toBe(2)
  })

  it('classifies malformed, foreign, timed-out, and multi-source health responses', async () => {
    let health: unknown = null
    let status = 200
    const server = createServer((_request, response) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(health))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    process.env['OBSERVE_UI_SERVER_PORT'] = String(port)

    expect(await main(['status'])).toBe(0)
    health = { app: 'other', pid: process.pid, port, configDir: root, startedAt: 'now' }
    expect(await main(['status'])).toBe(0)
    health = { app: 'observe-ui', pid: 'bad', port, configDir: root, startedAt: 'now' }
    expect(await main(['status'])).toBe(0)
    health = { app: 'observe-ui', pid: process.pid, port, startedAt: 'now' }
    expect(await main(['status'])).toBe(0)
    health = { app: 'observe-ui', pid: process.pid, port: port + 1, configDir: root, startedAt: 'now' }
    expect(await main(['status'])).toBe(0)
    health = { app: 'observe-ui', pid: process.pid, port, sources: [{ key: 'one', configDir: root }], startedAt: 'now', claude: null, claudeVersion: null, launchEnabled: false }
    expect(await main(['status'])).toBe(0)
    status = 503
    expect(await main(['status'])).toBe(0)
  })

  it('adopts a healthy server from a temporary main-branch Observatory checkout', async () => {
    const observeRoot = join(root, 'observatory')
    const app = join(observeRoot, 'apps', 'observe-ui')
    const source = join(root, 'source')
    const sourceTwo = join(root, 'source-two')
    mkdirSync(join(app, 'server'), { recursive: true })
    mkdirSync(join(app, 'dist', 'assets'), { recursive: true })
    mkdirSync(source)
    mkdirSync(sourceTwo)
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@workflow-toolbox/observe-ui' }))
    writeFileSync(join(app, 'server', 'dev-api.ts'), '// characterization fixture')
    writeFileSync(join(app, 'dist', 'assets', 'index-characterized.js'), '// fixture')
    runGit(['init', '--initial-branch=main', observeRoot])
    runGit(['config', 'user.name', 'Fixture'], observeRoot)
    runGit(['config', 'user.email', 'fixture@example.invalid'], observeRoot)
    runGit(['config', 'commit.gpgSign', 'false'], observeRoot)
    runGit(['add', '.'], observeRoot)
    runGit(['commit', '-m', 'fixture'], observeRoot)
    process.env['DWT_OBSERVE_ROOT'] = observeRoot

    let launchEnabled = true
    let multiSource = false
    const server = createServer((request, response) => {
      const port = (server.address() as { port: number }).port
      response.setHeader('content-type', 'application/json')
      if (request.url === '/api/health') {
        response.end(JSON.stringify({
          app: 'observe-ui',
          pid: process.pid,
          port,
          ...(multiSource
            ? { sources: [{ key: 'one', configDir: source }, { key: 'two', configDir: sourceTwo }] }
            : { configDir: source }),
          startedAt: '2026-01-01T00:00:00.000Z',
          launchEnabled,
        }))
      } else if (request.url === '/api/launch-enable') {
        response.statusCode = 204
        response.end()
      } else {
        response.statusCode = 404
        response.end('{}')
      }
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const path = join(process.env['XDG_STATE_HOME']!, 'wt-observe', 'server.json')
    touch(path, serializeObservePidfile(pidfile({
      pid: process.pid,
      port,
      configDir: source,
      sources: [source],
      bootId: readBootId(),
      procStartTicks: readProcStartStamp(process.pid),
      token: 'characterization-token',
    })))

    expect(await main(['start', '--source', source, '--watch', '--enable-launch', '--no-resume'])).toBe(0)
    expect(await main(['start', '--source', sourceTwo])).toBe(0)
    launchEnabled = false
    expect(await main(['start', '--source', source, '--enable-launch'])).toBe(0)
    multiSource = true
    expect(await main(['start', '--source', source, '--source', sourceTwo, '--enable-launch'])).toBe(0)
    runGit(['switch', '-c', 'feature'], observeRoot)
    expect(await main(['start', '--source', source])).toBe(1)
    expect(await main(['start', '--source', source, '--allow-branch'])).toBe(0)
    expect(await main(['start', '--source', join(root, 'absent'), '--allow-branch'])).toBe(1)
  })
})

it('records transport routes without opening a socket or spawning git', async () => {
  expect(await main(['status'])).toBe(0)
  expect(transport.calls).toEqual(['GET /api/health'])
})

it('persists config changes through the public dispatcher in the owned directory', async () => {
  const source = join(root, 'recorded-source')
  mkdirSync(source)
  expect(await main(['config', 'add-source', source])).toBe(0)
  const output = vi.spyOn(process.stdout, 'write')
  output.mockClear()
  expect(await main(['config', 'show'])).toBe(0)
  expect(output.mock.calls.map(([text]) => String(text)).join('')).toContain(source)
  expect(transport.calls).toEqual([])
})
