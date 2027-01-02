import './helpers/lot-memory-host.js'
import { EventEmitter } from 'node:events'
import * as privateFs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as privatePath from 'node:path'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOOK_SPAWN_TIMEOUT_MS } from '../../../test-support/bounded-hook-spawn.mjs'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import { processStateEnded } from '../../../../plugin/bin/lib/host/process-signals.mjs'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import { assignArtifactMounts, chooseRemoteUrl, deriveArtifactPort, detectTailscale, parseTailscaleServeUrl, parseWindowsCheck, windowsCheckScript } from '../../../../plugin/bin/lib/artifact-server.mjs'
import { artifactPageRequest, registerArtifactPage, resetArtifactPages } from './helpers/artifact-page.js'
import { isolatedModule } from './helpers/isolated-module.js'
import { FixtureDate } from '../../../test-support/async-script.js'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import * as scriptCheck from '../../../../plugin/bin/lib/artifact-script-check.mjs'
import * as controlHelpers from './helpers/artifact-server-control.js'
import type { ProcessIdentity } from './helpers/artifact-server-control.js'

const SERVER = fileURLToPath(new URL('../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url))
const ENSURE = fileURLToPath(new URL('../../../../plugin/bin/wt-artifact-server-ensure.mjs', import.meta.url))
const NODE = '/fixture/node'

async function statusFixture(evidence: { status: string; reason?: string }, kind = 'unknown', pid: unknown = 123) {
  const state = { pid: 123, port: 48001, baseUrl: 'http://localhost:48001', remoteUrl: null,
    roots: [{ name: 'reports', path: '/reports' }], processIdentity: { status: 'known', pid: 123, startIdentity: 'birth' } }
  const inspect = vi.fn(() => evidence)
  const lib = { artifactServerProcessStatus: inspect }
  const imports = { ...privateUrlImports(lib, privateFs),
    './lib/artifact-tailnet.mjs': { formatTailnetStatus: () => 'tailnet: unavailable' },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false } }
  const command = await isolatedModule(pathToFileURL(SERVER), imports, {
    process: { env: {}, exitCode: undefined }, Buffer, URL, Date: FixtureDate,
  }) as { runArtifactServer: (args: string[], options: object) => Promise<number> }
  let stdout = ''
  const code = await command.runArtifactServer(['status'], { readDiscovery: () => state,
    probe: async () => ({ kind, health: { pid } }), stdout: { write: (text: string) => { stdout += text } } })
  return { stdout, code, inspect, state }
}

describe('artifact status separates health reachability from process exit', () => {
  it.each(['unknown', 'free', 'foreign', 'ours'])('keeps unconfirmed exit unknown after health probe %s', async kind => {
    const run = await statusFixture({ status: 'unknown', reason: 'PROCESS_STATE_UNAVAILABLE on win32' }, kind, 456)
    expect(run.stdout, 'unconfirmed health must not declare the recorded process stopped').toMatch(/^artifact server: unknown /)
    expect(run.stdout).toContain(`health probe ${kind}`)
    expect(run.stdout).toContain('PROCESS_STATE_UNAVAILABLE on win32')
    expect(run.stdout).toContain('recorded state (not verified):\nport: 48001')
    expect(run.inspect).toHaveBeenCalledExactlyOnceWith(123, undefined, run.state.processIdentity)
    expect(run.code).toBe(0)
  })
  it('reports stale state only on confirmed exit, including recorded birth mismatch', async () => {
    expect((await statusFixture({ status: 'gone' }, 'free')).stdout).toBe('artifact server: stopped (stale state)\n')
  })
})

describe('artifact status healthy and mismatching answers', () => {
  it('keeps matching health running without consulting process liveness', async () => {
    const run = await statusFixture({ status: 'gone' }, 'ours')
    expect(run.stdout).toMatch(/^artifact server: running\nport: 48001\n/)
    expect(run.stdout).not.toContain('not verified')
    expect(run.inspect).not.toHaveBeenCalled()
  })
  it('names both mismatching PIDs and safely describes malformed answers', async () => {
    expect((await statusFixture({ status: 'running' }, 'ours', 456)).stdout).toContain('answering pid 456, recorded pid 123')
    expect((await statusFixture({ status: 'running' }, 'ours', {})).stdout).toContain('answering pid (invalid), recorded pid 123')
  })
})

const temporaryDirs: string[] = []
const URL_HOSTS = [
  { platform: 'linux', mode: 0o600, uid: 1000 },
  { platform: 'darwin', mode: 0o600, uid: 501 },
  { platform: 'win32', mode: 0o666, uid: null },
] as const
type UrlHost = (typeof URL_HOSTS)[number]

afterEach(() => {
  vi.useRealTimers()
  resetArtifactPages()
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temporaryDir(tag: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `wt-artifact-${tag}-`)))
  temporaryDirs.push(dir)
  return dir
}

function serverStateDir(root: string) { return join(root, 'wt-artifact-server') }
function statePath(root: string) { return join(serverStateDir(root), 'server.json') }

function hostFilesystem(host: UrlHost): typeof privateFs {
  const statSync = ((file: privateFs.PathLike, options?: privateFs.StatSyncOptions) => {
    const info = privateFs.statSync(file, options)
    if (!info) return info
    return Object.assign(Object.create(Object.getPrototypeOf(info) as object) as privateFs.Stats, info,
      { mode: (Number(info.mode) & ~0o777) | host.mode, uid: host.uid ?? 0 })
  }) as typeof privateFs.statSync
  return { ...privateFs, statSync }
}

async function privateUrlFixture(remoteUrl: string | null, host: UrlHost) {
  const root = temporaryDir('url-unit'), artifact = join(root, 'reports', 'plan.html')
  mkdirSync(join(root, 'reports')); writeFileSync(artifact, '<p>plan</p>')
  const env = { HOME: join(root, 'home'), XDG_STATE_HOME: root }
  const output = { code: 0, stdout: '', stderr: '' }, files = hostFilesystem(host), uid = host.uid
  const process = { env, platform: host.platform, pid: 123, ...(uid === null ? {} : { getuid: () => uid }),
    argv: ['node', SERVER], stdout: { write: (text: string) => { output.stdout += text } },
    stderr: { write: (text: string) => { output.stderr += text } },
    get exitCode() { return output.code }, set exitCode(code: number) { output.code = code } }
  const globals = { process, URL, Buffer, Date: FixtureDate }
  const lib = await isolatedModule(new URL('../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url), {
    'node:fs': files, 'node:child_process': {}, 'node:crypto': {}, 'node:path': privatePath,
    'node:os': { homedir: () => env.HOME }, './lane-supervisor-core.mjs': {},
    './host/process-signal-boundary.mjs': { retainProcessOwner: (pid: number) => { expect(pid).toBe(123); return true } },
    './plugin-options.mjs': {}, './host/artifact-binaries.mjs': {}, './host/adapter.mjs': {},
  }, globals)
  mkdirSync(serverStateDir(root))
  const file = statePath(root)
  writeFileSync(file, JSON.stringify({ version: 'x', pid: 123, port: 48001,
    baseUrl: 'http://localhost:48001', remoteUrl, roots: [{ name: 'reports', path: join(root, 'reports') }],
    startedAt: '2027-01-15T08:00:00.000Z' }), { mode: 0o600 })
  return { artifact, file, command: async (args: string[]) => {
    Object.assign(output, { code: 0, stdout: '', stderr: '' }); process.argv = ['node', SERVER, ...args]
    await isolatedModule(pathToFileURL(SERVER), privateUrlImports(lib, files), globals)
    return { ...output }
  } }
}

function privateUrlImports(lib: object, files: typeof privateFs) {
  return { 'node:child_process': {}, 'node:crypto': {}, 'node:http': {}, 'node:fs': files,
    './lib/host/artifact-media.mjs': {},
    './lib/artifact-script-check.mjs': scriptCheck,
    './lib/host/artifact-script-source.mjs': { readArtifactScriptSource: files.readFileSync },
    'node:fs/promises': {}, 'node:path': privatePath, 'node:url': { fileURLToPath },
    './lib/artifact-server.mjs': lib, './lib/cli-help.mjs': { handleHelpFlag: () => {} },
    './lib/artifact-markdown-title.mjs': {}, './lib/artifact-mermaid.mjs': {}, './lib/host/artifact-assets.mjs': {},
    './lib/artifact-tailnet.mjs': {}, './lib/artifact-tailnet-admission.mjs': {}, './lib/host/procfs.mjs': {},
    './lib/host/adapter.mjs': {}, './lib/host/artifact-control-claim.mjs': {}, './lib/plugin-options.mjs': {},
    './lib/host/process-signal-boundary.mjs': {}, './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true } }
}

it('keeps the canonical-root runner alive through both sequential containment waits', () => {
  const remainingAfterDiscovery = controlHelpers.CANONICAL_ROOT_TEST_BUDGET_MS - HOOK_SPAWN_TIMEOUT_MS
  expect(remainingAfterDiscovery, 'HTTP policy containment must finish before the runner deadline').toBeGreaterThan(HOOK_SPAWN_TIMEOUT_MS)
})

// The double exposes request/response events; the unchanged production parser and
// whole-budget timer run in an isolated module, without opening a socket.
async function probeFixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const request = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
  const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding: vi.fn() })
  let receive!: (value: typeof response) => void
  const http = { request: vi.fn((options: { port: number }, callback: typeof receive) => {
    if (options.port < 0) throw Object.assign(new Error('invalid port'), { code: 'ERR_SOCKET_BAD_PORT' })
    receive = callback
    return request
  }) }
  const lib = await isolatedModule(new URL('../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url), {
    'node:child_process': {}, 'node:crypto': {}, 'node:fs': privateFs, 'node:os': {}, 'node:path': privatePath,
    './lane-supervisor-core.mjs': {}, './host/process-signal-boundary.mjs': {}, './plugin-options.mjs': {},
    './host/artifact-binaries.mjs': {}, './host/adapter.mjs': {}, 'node:http': http,
  }, { process: { platform: 'linux', env: {}, getuid: () => 1000 }, Date: FixtureDate, URL, setTimeout, clearTimeout }) as {
    probeArtifactServer: (port: number, timeout: number, uid: string) => Promise<{ kind: string }>
  }
  return { request, response, http, probe: async (timeout: number, port = 48001) => {
    const pending = lib.probeArtifactServer(port, timeout, 'fixture-user')
    await Promise.resolve() // Complete the dynamic node:http import before delivering events.
    return { pending }
  }, reply: (body: string) => { receive(response); response.emit('data', body) } }
}

describe('health probe settles on a broken reply', () => {
  it('settles as unknown as soon as the server dies after sending headers and part of the body', async () => {
    const f = await probeFixture(), { pending } = await f.probe(2_000)
    f.reply('{"service":')
    f.response.emit('aborted')
    expect(await pending).toEqual({ kind: 'unknown' })
    expect(f.request.destroy).toHaveBeenCalledOnce()
    expect(vi.getTimerCount(), 'probe must clear its whole-budget timer').toBe(0)
  })

  it('settles as unknown within its timeout and closes the socket when the server trickles bytes without finishing', async () => {
    const f = await probeFixture(), { pending } = await f.probe(300)
    let bytes = 1
    f.reply(' ')
    for (let chunk = 0; chunk < 2; chunk++) {
      await vi.advanceTimersByTimeAsync(50)
      f.response.emit('data', ' '); bytes++
    }
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toEqual({ kind: 'unknown' })
    expect(bytes, 'the unfinished reply delivered all fixture chunks before the deadline').toBe(3)
    expect(f.request.destroy).toHaveBeenCalledOnce()
    expect(vi.getTimerCount(), 'probe must clear its whole-budget timer').toBe(0)
  })
})

describe('health probe budget', () => {
  it('honours the timeout as the whole budget: a complete slow reply reads within it, and unknown past it', async () => {
    for (const expire of [false, true]) {
      const f = await probeFixture(), { pending } = await f.probe(expire ? 200 : 1_000)
      f.reply('{')
      await vi.advanceTimersByTimeAsync(120)
      f.response.emit('data', '"service":"x"')
      if (expire) await vi.advanceTimersByTimeAsync(80)
      else { await vi.advanceTimersByTimeAsync(120); f.response.emit('data', '}'); f.response.emit('end') }
      expect(await pending).toEqual({ kind: expire ? 'unknown' : 'foreign' })
      expect(vi.getTimerCount(), 'probe must clear its whole-budget timer').toBe(0)
    }
  })

  it('settles as unknown when a connected server never answers', async () => {
    const f = await probeFixture(), { pending } = await f.probe(300)
    await vi.advanceTimersByTimeAsync(300)
    expect(await pending).toEqual({ kind: 'unknown' })
    expect(f.request.destroy).toHaveBeenCalledOnce()
    expect(vi.getTimerCount(), 'probe must clear its whole-budget timer').toBe(0)
  })

  it('rejects an invalid port at once and leaves no timer that throws or holds the process', async () => {
    const f = await probeFixture()
    const pending = f.probe(5000, -1)
    const { pending: result } = await pending
    await expect(result).rejects.toMatchObject({ code: 'ERR_SOCKET_BAD_PORT' })
    expect(vi.getTimerCount()).toBe(0)
    await vi.runAllTimersAsync()
    expect(vi.getTimerCount()).toBe(0)
  })
})

async function artifactPage(source: string, file = 'document.md') {
  const root = temporaryDir('page-title-root')
  writeFileSync(join(root, file), source)
  return registerArtifactPage(root, file)
}

describe('artifact page titles', () => {
  it.each([1, 2, 3, 4, 5, 6])('uses the first ATX heading at level %i', async (level) => {
    const { title } = await artifactPage(`Intro\n${'#'.repeat(level)} First heading\n# Later heading`)
    expect(title).toBe('First heading')
  })

  it('strips inline Markdown and closing hashes, then trims the heading', async () => {
    const { title } = await artifactPage('##   **bold** *em* _other_ __strong__ `code` [text](https://example.com)   ###  ')
    expect(title).toBe('bold em other strong code text')
  })

  it.each([
    'Just prose', '#hashtag', '```md\n# Code heading\n```\nMore prose',
    '~~~~\n# Code heading\n~~~\n## Still code\n~~~~',
  ])('falls back to the basename without a heading: %s', async (source) => {
    const { title } = await artifactPage(source, 'fallback.md')
    expect(title).toBe('fallback.md')
  })

  it('skips fenced headings before selecting the first real heading', async () => {
    const { title } = await artifactPage('```\n# Code heading\n```\n   ### Real heading ###')
    expect(title).toBe('Real heading')
  })

  it('escapes HTML-special characters exactly once', async () => {
    const { title } = await artifactPage('# A & B <tag> "quoted" \'single\'')
    expect(title).toBe('A &amp; B &lt;tag&gt; &quot;quoted&quot; &#39;single&#39;')
  })
})

describe('artifact page titles', () => {
  it('caps the trimmed title at 120 code points without splitting a surrogate pair', async () => {
    const { title } = await artifactPage(`# \`   ${'a'.repeat(119)}🚀Z   \`   ###`)
    expect(title).toBe(`${'a'.repeat(119)}🚀`)
    expect([...title!]).toHaveLength(120)
  })

  it.each(['txt', 'log', 'json'])('uses the basename for a %s file', async (extension) => {
    expect((await artifactPage('plain text', `notes.${extension}`)).title).toBe(`notes.${extension}`)
  })
})

describe('artifact directory titles', () => {
  it('puts the directory name before its path in a directory listing title', async () => {
    const { port } = await artifactPage('plain text')
    const response = await artifactPageRequest(port, '/artifacts/')
    expect(response!.status).toBe(200)
    expect(response!.body).toContain('<title>artifacts/ — /artifacts/</title>')
    expect(response!.body).toContain('<h1>Index of /artifacts/</h1>')
  })

  it('uses a slash as the root index title', async () => {
    const { port } = await artifactPage('plain text')
    const response = await artifactPageRequest(port, '/')
    expect(response!.status).toBe(200)
    expect(response!.body).toContain('<title>/</title>')
  })

  it('distinguishes differently named directories including a nested directory', async () => {
    const { port, root } = await artifactPage('plain text')
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    const titles = []
    for (const directory of ['a', 'a/b']) {
      const response = await artifactPageRequest(port, `/artifacts/${directory}/`)
      expect(response!.status).toBe(200)
      titles.push(response!.body.match(/<title>(.*?)<\/title>/)?.[1])
      expect(response!.body).toContain(`<h1>Index of /artifacts/${directory}/</h1>`)
    }
    expect(titles).toEqual(['a/ — /artifacts/a/', 'b/ — /artifacts/a/b/'])
  })
})

describe('owner decision 2: discovery and one instance', () => {
  it('[A-02] derives a stable per-user port outside Atrium range', () => {
    const username = 'fixture-user'
    expect(deriveArtifactPort(username)).toBe(deriveArtifactPort(username))
    expect(deriveArtifactPort(username)).toBeGreaterThanOrEqual(48_000)
    expect(deriveArtifactPort(username)).toBeLessThan(49_000)
    expect(deriveArtifactPort(`${username}-other`)).not.toBe(deriveArtifactPort(username))
  })
})

describe('review decisions: filesystem roots and URLs', () => {
  it('[V1] extends a colliding short hash instead of dropping a root', () => {
    const assignments = new Map<string, string>()
    const roots = assignArtifactMounts([
      { name: 'reports', canonical: '/projects/one/reports' },
      { name: 'reports', canonical: '/projects/two/reports' },
      { name: 'reports', canonical: '/projects/three/reports' },
    ], assignments, (canonical: string) => canonical.includes('/two/') ? 'abcdef1' : 'abcdef2')
    expect(roots.map((root: { name: string }) => root.name)).toEqual(['reports', 'reports-abcdef', 'reports-abcdef2'])
    expect(new Set(roots.map((root: { name: string }) => root.name)).size).toBe(3)
  })
})

it.each(['', '  ', '.', undefined])('reports the missing hostname in a native partial result (%j)', (dnsName) => {
  const result = detectTailscale(48001, (_command: string, args: string[]) => {
    if (args[0] === 'ip') return '100.64.0.1\n'
    if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: dnsName } })
    return 'No serve config'
  }, { platform: 'linux', wsl: false, env: {}, now: () => 1_800_000_000_000 })
  expect(result.ip).toBe('100.64.0.1')
  expect(result.dnsName).toBeNull()
  expect(result.remoteUrl).toBe('http://100.64.0.1:48001')
  expect(result.detection.status, 'an IP-only result must not claim hostname availability').toBe('unavailable')
  expect(result.detection.reason).toMatch(/hostname unavailable.*no DNS name/)
})

describe('owner decision 5: Tailscale access', () => {
  it('parses the URL token from the captured Tailscale Serve header', () => {
    const served = [
      'https://host.tailnet.ts.net (tailnet only)',
      '|-- /          proxy http://127.0.0.1:47375',
      '|-- /artifacts proxy http://127.0.0.1:48375',
    ].join('\n')
    expect(parseTailscaleServeUrl(served, 'host.tailnet.ts.net', 48375)).toBe('https://host.tailnet.ts.net/artifacts')
    expect(parseTailscaleServeUrl('https://% invalid\n|-- / proxy http://127.0.0.1:48375', 'host.tailnet.ts.net', 48375)).toBeNull()
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('chooses the remote URL from the serve route, then the route the host can offer', () => {
    expect(chooseRemoteUrl({ httpsUrl: 'https://h.ts.net/artifacts', ip: '100.1.2.3', port: 48375, via: 'windows-interop' }))
      .toEqual({ remoteUrl: 'https://h.ts.net/artifacts', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: 'https://h.ts.net', ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'https://h.ts.net', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'http://100.1.2.3:48375', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, readError: 'tailscale serve status (ETIMEDOUT)', ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'http://100.1.2.3:48375', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, readError: 'tailscale serve status (ETIMEDOUT)', ip: '100.1.2.3', port: 48375, via: 'windows-interop' }))
      .toEqual({ remoteUrl: null, status: 'unavailable', reason: 'could not read tailscale serve status (ETIMEDOUT); no URL offered' })
    expect(chooseRemoteUrl({ httpsUrl: null, ip: '100.1.2.3', port: 48375, via: 'windows-interop' })).toEqual({
      remoteUrl: null,
      status: 'no-serve-route',
      reason: 'tailscale runs on Windows and has no serve route to this server; tailnet peers do not reach the WSL listener on 100.1.2.3:48375 without a Windows-side forward. ' +
        'Create the route: tailscale serve --bg --set-path /artifacts http://127.0.0.1:48375, then restart the artifact server (wt-artifact-server restart --force)',
    })
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('quotes the checked URL as a PowerShell literal and reads the check result', () => {
    const script = windowsCheckScript("https://h.ts.net/a/it's\u2019.html", 8) as string
    expect(script).toContain("-Uri 'https://h.ts.net/a/it''s\u2019\u2019.html'")
    expect(script).toContain('-UseBasicParsing -TimeoutSec 8')
    expect(parseWindowsCheck('STATUS=200\r\n')).toEqual({ verdict: 'reachable', status: 200, from: 'windows' })
    expect(parseWindowsCheck('STATUS=404\r\n')).toEqual({ verdict: 'unreachable', reason: 'HTTP 404', from: 'windows' })
    expect(parseWindowsCheck('ERROR=The operation has timed out.\r\n')).toEqual({ verdict: 'unreachable', reason: 'The operation has timed out.', from: 'windows' })
    expect(parseWindowsCheck('')).toEqual({ verdict: 'unverified', reason: 'powershell.exe printed no check result' })
  })
})

describe.each(URL_HOSTS)('artifact URL tailnet-first handoff on a $platform host', (host) => {
  it('prints the tailnet URL by default when one exists', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('https://fixture.example/artifacts/reports/plan.html\n')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
  })

  it('falls back to local with exactly one recorded-reason note', async () => {
    const f = await privateUrlFixture(null, host), file = f.file
    const state = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...state, tailnetDetection: { status: 'no-tailnet', reason: 'tailscale reported no IPv4 address' } }))
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('artifact server has no remote URL: tailscale reported no IPv4 address; printed the local URL\n')
    expect(result.code).toBe(0)
  })

  it('treats an empty recorded remote URL as absent and falls back to local', async () => {
    const f = await privateUrlFixture('', host)
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('artifact server has no remote URL; printed the local URL\n')
    expect(result.code).toBe(0)
  })

  it('gives a generic fallback note for an older discovery state', async () => {
    const f = await privateUrlFixture(null, host)
    const result = await f.command(['url', f.artifact])
    expect(result.stderr).toBe('artifact server has no remote URL; printed the local URL\n')
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.code).toBe(0)
  })
})

describe.each(URL_HOSTS)('artifact URL explicit selection on a $platform host', (host) => {
  it('forces local without a fallback note when a tailnet URL exists', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact, '--local'])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
  })

  it('refuses conflicting local and remote flags as usage', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact, '--remote', '--local'])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('usage: wt-artifact-server url <path> [--remote | --local] [--check] [--allow-locked]\n')
  })
})

type Supervisor = {
  inspectProcess: (pid: number, options: object) => ProcessIdentity | null
  sameIdentity: (expected: ProcessIdentity, actual: ProcessIdentity | null) => boolean
}

async function supervisorFixture() {
  class UTCDate extends FixtureDate {
    static override parse(value: string) { return globalThis.Date.parse(/^[A-Z][a-z]{2} /.test(value) ? `${value} UTC` : value) }
  }
  return await isolatedModule(new URL('../../../../plugin/bin/lib/lane-supervisor-core.mjs', import.meta.url), {
    'node:fs': { realpathSync: (file: string) => { throw new Error(`no host path: ${file}`) } },
    'node:child_process': {}, 'node:path': privatePath, './host/lane-host-dir.mjs': {},
    './host/procfs.mjs': {}, './remedy-quote.mjs': {}, './host/process-signal-boundary.mjs': {},
    './host/lane-worktree-scan.mjs': {}, './host/lane-diagnostics.mjs': {},
    './host/process-signals.mjs': { processStateEnded },
  }, { process: { platform: 'linux', env: {} }, Date: UTCDate }) as Supervisor
}

function identityMatches(supervisor: Supervisor, expected: ProcessIdentity, actual: ProcessIdentity | null) {
  return controlHelpers.detachedIdentityMatches(expected, () => actual, supervisor.sameIdentity, () => [NODE, SERVER, 'serve'])
}

function darwinDetachedIdentity(supervisor: Supervisor, command: string, start = 'Fri Nov 27 07:00:00 2026') {
  const identity = supervisor.inspectProcess(123, { platform: 'darwin', captureCwd: false,
    spawnSync: () => ({ status: 0, stdout: `123 ${start} 123 S ${command}\n` }) })
  if (!identity) throw new Error('Darwin ps fixture must produce a process identity')
  return identity
}

describe('detached server title identity', () => {
  it('matches a detached server captured by Darwin ps before its title change', async () => {
    const s = await supervisorFixture()
    const captured = darwinDetachedIdentity(s, `${NODE} ${SERVER} serve`)
    const titled = darwinDetachedIdentity(s, 'wt-artifact-srv')
    expect(identityMatches(s, captured, titled), 'Darwin pre-title identity must authorize teardown after the server title changes').toBe(true)
  })

  it('preserves Darwin identity checks outside the exact server title transition', async () => {
    const s = await supervisorFixture()
    const captured = darwinDetachedIdentity(s, `${NODE} ${SERVER} serve`)
    const titled = darwinDetachedIdentity(s, 'wt-artifact-srv')
    const cases: Array<[ProcessIdentity, ProcessIdentity | null]> = [
      [captured, darwinDetachedIdentity(s, 'wt-artifact-srv', 'Fri Nov 27 07:00:01 2026')],
      [captured, { ...titled, pid: 124 }], [captured, null],
      [captured, darwinDetachedIdentity(s, 'wt-artifact-srv extra')],
      [captured, darwinDetachedIdentity(s, 'unrelated-server')],
      [darwinDetachedIdentity(s, `${NODE} ${ENSURE} serve`), titled],
      [darwinDetachedIdentity(s, `${NODE} ${SERVER} stop`), titled],
      [darwinDetachedIdentity(s, `${NODE} ${SERVER} serve extra`), titled],
    ]
    for (const [before, after] of cases) expect(identityMatches(s, before, after)).toBe(false)
  })
})

describe('detached server title identity', () => {
  const expected: ProcessIdentity = { pid: 123, argv: [NODE, SERVER, 'serve'], startTime: 10 }
  it('matches a detached server captured before its title change', async () => {
    expect(identityMatches(await supervisorFixture(), expected, { ...expected, argv: ['wt-artifact-srv'] })).toBe(true)
  })
  it('refuses a recycled detached PID even after the server title change', async () => {
    expect(identityMatches(await supervisorFixture(), expected, { ...expected, argv: ['wt-artifact-srv'], startTime: 11 })).toBe(false)
  })
  it('preserves identity checks outside the exact server title transition', async () => {
    const s = await supervisorFixture(), titled = { ...expected, argv: ['wt-artifact-srv'] }
    const cases: Array<[ProcessIdentity, ProcessIdentity | null]> = [
      [expected, { ...titled, pid: 124 }], [expected, null],
      [expected, { ...titled, argv: ['unrelated-server'] }], [expected, { ...titled, argv: ['wt-artifact-srv', 'extra'] }],
      [{ ...expected, argv: [NODE, ENSURE, 'serve'] }, titled],
      [{ ...expected, argv: [NODE, SERVER, 'stop'] }, titled],
      [{ ...expected, argv: [...expected.argv, 'extra'] }, titled],
      [{ ...expected, image: { name: 'node', path: null } }, titled],
      [{ ...expected, cwd: '/expected-cwd' }, { ...titled, cwd: '/different-cwd' }],
    ]
    for (const [captured, actual] of cases) expect(identityMatches(s, captured, actual)).toBe(false)
    expect(identityMatches(s, titled, titled)).toBe(true)
    expect(identityMatches(s, expected, expected)).toBe(true)
  })
})

describe('review test infrastructure', () => {
  it('[B-01] retries awaited async predicates', async () => {
    let calls = 0, now = 0
    const result = await controlHelpers.waitFor(async () => ++calls === 3 ? 'ready' : null,
      HOOK_SPAWN_TIMEOUT_MS, () => now, async (ms) => { now += ms })
    expect(result).toBe('ready')
    expect(calls).toBe(3)
  })
  it('refuses to stop a recycled detached PID', async () => {
    const expected: ProcessIdentity = { pid: 123, argv: ['node', SERVER, 'serve'], startTime: 10 }
    expect(identityMatches(await supervisorFixture(), expected, { ...expected, startTime: 11 })).toBe(false)
  })
  it('uses taskkill to stop the verified Windows process tree', () => {
    const calls: unknown[][] = []
    controlHelpers.killWindowsTree(123, (...args: unknown[]) => { calls.push(args) }, 'C:\\Windows', HOOK_SPAWN_TIMEOUT_MS)
    expect(calls).toEqual([[
      join('C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', '123', '/T', '/F'],
      { timeout: HOOK_SPAWN_TIMEOUT_MS, windowsHide: true, stdio: 'ignore' },
    ]])
  })
})

// Base implementations copied before extracting the host arguments. Differential
// cases compare observations and outgoing calls, not the source text.
function baseIdentityMatches(expected: ProcessIdentity, inspect: (pid: number) => ProcessIdentity | null,
  sameIdentity: Supervisor['sameIdentity'], serverCommand: () => string[]) {
  const actual = inspect(expected.pid)
  const serverArgv = serverCommand()
  const startedAsServer = JSON.stringify(expected.argv) === JSON.stringify(serverArgv) ||
    (expected.argv.length === 1 && expected.argv[0] === serverArgv.join(' '))
  const serverTitleChanged = startedAsServer && actual?.argv.length === 1 && actual.argv[0] === 'wt-artifact-srv'
  return sameIdentity(expected, serverTitleChanged ? { ...actual, argv: expected.argv } : actual)
}

function baseKillWindowsTree(pid: number, run: (command: string, args: string[], options: object) => unknown,
  systemRoot: string, timeout: number, includeTree = true) {
  const taskkill = join(systemRoot, 'System32', 'taskkill.exe')
  return run(taskkill, ['/PID', String(pid), ...(includeTree ? ['/T'] : []), '/F'],
    { timeout, windowsHide: true, stdio: 'ignore' })
}

async function baseWaitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs: number,
  now: () => number, delay: (ms: number) => Promise<void>): Promise<T> {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    const value = await read()
    if (value !== null) return value
    await delay(25)
  }
  throw new Error(`timed out waiting for condition; predicate=${JSON.stringify(read.toString())}`)
}

async function observeWait(run: typeof baseWaitFor, values: Array<string | null | Error>, timeout: number) {
  let now = 0
  const calls: unknown[] = []
  const read = async () => {
    calls.push('read')
    const value = values.shift() ?? null
    if (value instanceof Error) throw value
    return value
  }
  const clock = () => { calls.push(['now', now]); return now }
  const delay = async (ms: number) => { calls.push(['delay', ms]); now += ms }
  try { return { value: await run(read, timeout, clock, delay), calls } }
  catch (error) { return { error: String(error), calls } }
}

describe('artifact control helper base comparisons', () => {
  it('preserves identity results, exceptions and inspect/compare call order', () => {
    const argv = [NODE, SERVER, 'serve'], expected = { pid: 123, argv, startTime: 10 }
    const actuals = [null, expected, { ...expected, argv: ['wt-artifact-srv'] }, { ...expected, argv: ['other'] }]
    for (const actual of actuals) for (const throws of [false, true]) {
      const observe = (run: typeof baseIdentityMatches) => {
        const calls: unknown[] = []
        try {
          const value = run(expected, (pid) => { calls.push(['inspect', pid]); return actual }, (before, after) => {
            calls.push(['compare', before, after])
            if (throws) throw new Error('comparison failed')
            return after?.argv === before.argv
          }, () => { calls.push('server command'); return argv })
          return { value, calls }
        } catch (error) { return { error: String(error), calls } }
      }
      expect(observe(controlHelpers.detachedIdentityMatches)).toEqual(observe(baseIdentityMatches))
    }
  })

  it('preserves taskkill return values, thrown errors and exact command arguments', () => {
    for (const includeTree of [false, true]) for (const throws of [false, true]) {
      const observe = (run: typeof baseKillWindowsTree) => {
        const calls: unknown[] = []
        try {
          const value = run(123, (...args) => {
            calls.push(args)
            if (throws) throw new Error('spawn failed')
            return { status: 0 }
          }, 'C:\\Windows', HOOK_SPAWN_TIMEOUT_MS, includeTree)
          return { value, calls }
        } catch (error) { return { error: String(error), calls } }
      }
      expect(observe(controlHelpers.killWindowsTree)).toEqual(observe(baseKillWindowsTree))
    }
  })
})

describe('artifact control helper base comparisons', () => {
  it('preserves predicate, clock and delay evaluation through success, timeout and rejection', async () => {
    const cases = [
      { values: ['ready'], timeout: 100 }, { values: [null, null, 'ready'], timeout: 100 },
      { values: [null], timeout: 50 }, { values: [new Error('predicate failed')], timeout: 100 },
      { values: ['ready'], timeout: 0 },
    ]
    for (const { values, timeout } of cases) {
      expect(await observeWait(controlHelpers.waitFor, [...values], timeout))
        .toEqual(await observeWait(baseWaitFor, [...values], timeout))
    }
  })
})

async function registrationFixture() {
  const supervisor = await supervisorFixture()
  return await isolatedModule(new URL('../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url), {
    'node:fs': privateFs, 'node:child_process': {}, 'node:crypto': {}, 'node:path': privatePath, 'node:os': {},
    './lane-supervisor-core.mjs': supervisor, './host/process-signal-boundary.mjs': {},
    './plugin-options.mjs': {}, './host/artifact-binaries.mjs': {}, './host/adapter.mjs': {},
  }, { process: { env: {}, platform: 'linux' }, Date: FixtureDate, URL }) as {
    registrationPidStatus: (pid: number, options: object) => string
  }
}

function registrationIdentityCases(status: (pid: number, options: object) => string) {
  const identity = { pid: 123, argv: ['node', 'monitor'], startTime: 100 }
  expect(status(123, { platform: 'win32', signal: () => {}, expectedIdentity: identity,
    inspect: () => ({ ...identity, startTime: 101 }), processExists: () => true })).toBe('gone')
  expect(status(123, { platform: 'win32', signal: () => {}, expectedIdentity: identity,
    inspect: () => identity, processExists: () => true })).toBe('running')
  expect(status(123, { platform: 'win32', signal: () => {}, expectedIdentity: identity,
    inspect: () => null, processExists: () => null })).toBe('unknown')
  const approximateIdentity = { ...identity, startTimeApproximate: true, startTimeToleranceMs: 250 }
  expect(status(123, { platform: 'win32', signal: () => {}, expectedIdentity: approximateIdentity,
    inspect: () => ({ ...identity, startTime: 200 }), processExists: () => true })).toBe('running')
  expect(status(123, { platform: 'win32', signal: () => {}, expectedIdentity: approximateIdentity,
    inspect: () => ({ ...identity, startTime: 500 }), processExists: () => true })).toBe('gone')
}

describe('review test infrastructure', () => {
  it('classifies a Windows registration as gone only from conclusive absence evidence', async () => {
    const { registrationPidStatus: status } = await registrationFixture()
    expect(status(123, { platform: 'win32', signal: () => {}, inspect: () => null, processExists: () => false })).toBe('gone')
    expect(status(123, { platform: 'win32', signal: () => {}, inspect: () => null, processExists: () => null })).toBe('unknown')
    expect(status(123, { platform: 'win32', signal: () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }) },
      inspect: () => { throw new Error('must not query slower evidence after conclusive ESRCH') } })).toBe('gone')
    registrationIdentityCases(status)
  })
  it('allows the shared Windows process-read precision for approximate registration starts', async () => {
    const { registrationPidStatus } = await registrationFixture()
    const identity = { pid: 123, argv: ['node', 'monitor'], startTime: 100, startTimeApproximate: true }
    expect(registrationPidStatus(123, { platform: 'win32', signal: () => {}, expectedIdentity: identity,
      inspect: () => ({ ...identity, startTime: 1_600 }), processExists: () => true })).toBe('running')
  })
})
