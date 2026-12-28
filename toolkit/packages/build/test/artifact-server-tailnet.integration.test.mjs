// integration: verifies worker isolation, real timeout termination, and binding an additional listener.
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import * as http from 'node:http'
import * as net from 'node:net'
import https from 'node:https'
import dns from 'node:dns'
import dgram from 'node:dgram'
import timers from 'node:timers'
import promiseTimers from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test as nodeTest } from 'node:test'
import { isInvokedDirectly } from '../../../../plugin/bin/lib/host/entry-guard.mjs'
import workerThreads from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { artifactStateDir, configuredRoots, checkArtifactUrl, detectTailscale } from '../../../../plugin/bin/lib/artifact-server.mjs'
import { ArtifactTailnetAdmission } from '../../../../plugin/bin/lib/artifact-tailnet-admission.mjs'
import { sealArtifactNetwork } from './helpers/artifact-network-seal.mjs'

const SERVER = fileURLToPath(new URL('../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url))
const WSL_TAILSCALE = '/mnt/c/Program Files/Tailscale/tailscale.exe'
const WSL_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const PORT = 48001
const DNS = 'fixture.tailnet.ts.net'
const absent = () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) }

const integrationCase = title => /^(the real resolver|a SIGTERM-ignoring|repeated partial recovery|local health completes)/.test(title)
const cases = []
function test(title, ...args) { cases.push([title, ...args]) }
export function registerTailnetTests(realDependencies) {
  for (const [title, ...args] of cases) if (integrationCase(title) === realDependencies) nodeTest(title, ...args)
}

function outputs(args) {
  if (args[0] === 'ip') return '127.0.0.1\n'
  if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: `${DNS}.` } })
  return `https://${DNS}\n|-- /artifacts proxy http://127.0.0.1:${PORT}\n`
}

function resolutionOptions(platform, exists = () => false, env = {}) {
  return { platform, wsl: platform === 'linux', exists, env, now: () => 0 }
}

test('resolves the WSL standard Tailscale install with an interop-free PATH', () => {
  const calls = []
  const run = (command, args) => {
    calls.push(command)
    return command === WSL_TAILSCALE ? outputs(args) : absent()
  }
  const result = detectTailscale(PORT, run, resolutionOptions('linux', (file) => file === WSL_TAILSCALE))
  assert.equal(result.detection.status, 'available', 'standard WSL install must be detected')
  assert.equal(result.via, 'windows-interop')
  assert.equal(result.binary, WSL_TAILSCALE)
  assert.deepEqual(calls.slice(0, 3), ['tailscale', 'tailscale.exe', WSL_TAILSCALE])
})

for (const [platform, command, env] of [
  ['darwin', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', {}],
  ['win32', 'D:\\Programs\\Tailscale\\tailscale.exe', { ProgramFiles: 'D:\\Programs' }],
]) {
  test(`resolves the standard install on ${platform}`, () => {
    const run = (candidate, args) => candidate === command ? outputs(args) : absent()
    const result = detectTailscale(PORT, run, resolutionOptions(platform, (file) => file === command, env))
    assert.equal(result.detection.status, 'available')
    assert.equal(result.via, 'native')
    assert.equal(result.binary, command)
  })
}

test('PATH wins over standard installs without probing their filesystem', () => {
  const options = resolutionOptions('linux', () => { throw new Error('must not probe fallback') })
  const result = detectTailscale(PORT, (_command, args) => outputs(args), options)
  assert.equal(result.binary, 'tailscale')
})

test('a configured binary stays authoritative and names its failure', () => {
  const calls = []
  const options = resolutionOptions('linux', () => true, { WT_ARTIFACT_SERVER_TAILSCALE_BINARY: '/chosen/tailscale' })
  const result = detectTailscale(PORT, (command) => { calls.push(command); return absent() }, options)
  assert.equal(result.detection.status, 'unavailable')
  assert.match(result.detection.reason, /configured tailscale binary failed/)
  assert.equal(calls[0], '/chosen/tailscale')
  assert.equal(new Set(calls).size, 1, 'no fallback may replace an explicit binary')
})

test('native Linux uses PATH only and reports unavailable when absent', () => {
  const calls = []
  const options = { ...resolutionOptions('linux', () => { throw new Error('no Linux install probes') }), wsl: false }
  const result = detectTailscale(PORT, (command) => { calls.push(command); return absent() }, options)
  assert.equal(result.detection.status, 'unavailable')
  assert.equal(result.remoteUrl, null)
  assert.deepEqual(calls, ['tailscale'])
})

test('remote checks resolve the WSL PowerShell absolute fallback', async () => {
  const calls = []
  const result = await checkArtifactUrl(`https://${DNS}/artifacts`, {
    remote: true, via: 'windows-interop', ...resolutionOptions('linux', (file) => file === WSL_POWERSHELL),
    run: (command) => { calls.push(command); return command === WSL_POWERSHELL ? 'STATUS=200\r\n' : absent() },
  })
  assert.deepEqual(result, { verdict: 'reachable', status: 200, from: 'windows' })
  assert.deepEqual(calls, ['powershell.exe', WSL_POWERSHELL])
})

test('PowerShell command discovery also uses its WSL absolute fallback', () => {
  const custom = '/mnt/c/Custom/tailscale.exe'
  const run = (command, args) => {
    if (command === WSL_POWERSHELL) return 'C:\\Custom\\tailscale.exe\r\n'
    if (command === 'wslpath') return `${custom}\n`
    return command === custom ? outputs(args) : absent()
  }
  const result = detectTailscale(PORT, run, resolutionOptions('linux', (file) => file === WSL_POWERSHELL))
  assert.equal(result.detection.status, 'available')
  assert.equal(result.binary, custom)
  assert.equal(result.via, 'windows-interop')
})

test('unreadable PowerShell degrades to an explicit unverified result', async () => {
  const result = await checkArtifactUrl(`https://${DNS}/artifacts`, {
    remote: true, via: 'windows-interop', ...resolutionOptions('linux'), run: absent,
  })
  assert.equal(result.verdict, 'unverified')
  assert.match(result.reason, /powershell.exe.*ENOENT/)
})

test('the real resolver checks an existing standard-install file', async (context) => {
  const { runArtifactBinary } = await import('../../../../plugin/bin/lib/host/artifact-binaries.mjs')
  const dir = mkdtempSync(path.join(tmpdir(), 'wt-tailnet-resolver-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'Tailscale'))
  const command = path.join(dir, 'Tailscale', 'tailscale.exe')
  // Use the real platform's path spelling for this filesystem test.
  const options = {
    platform: 'win32', env: { ProgramFiles: dir }, wsl: false, windowsPath: path, now: () => 0,
  }
  const calls = []
  const run = (candidate) => { calls.push(candidate); return candidate === command ? '127.0.0.1' : absent() }
  assert.throws(() => runArtifactBinary('tailscale', ['ip', '-4'], run, options),
    { code: 'ENOENT' }, 'a missing standard-install file must not be executed')
  assert.deepEqual(calls, ['tailscale', 'tailscale.exe'])
  writeFileSync(command, '')
  const result = runArtifactBinary('tailscale', ['ip', '-4'], run, options)
  assert.equal(result.command, command)
  assert.equal(calls.at(-1), command, 'the existing standard-install file must be executed')
})

test('failed detection retries immediately, then at most once per minute', async () => {
  const { createTailnetRetry } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  let clock = 0
  let attempts = 0
  const unavailable = { detection: { status: 'unavailable', reason: 'fixture' } }
  const retry = createTailnetRetry({ now: () => clock, detect: () => { attempts++; return unavailable } })
  assert.equal(retry(unavailable, PORT, undefined), null)
  assert.equal(retry(unavailable, PORT, 'evil.example'), null)
  assert.equal(retry(unavailable, PORT, `localhost:${PORT}`), null)
  assert.equal(await retry(unavailable, PORT, DNS), unavailable)
  for (clock = 1; clock < 60000; clock += 1000) assert.equal(retry(unavailable, PORT, DNS), null)
  clock = 60000
  assert.equal(await retry(unavailable, PORT, `100.64.0.1:${PORT}`), unavailable)
  assert.equal(attempts, 2)
  clock = 120000
  assert.equal(retry({ dnsName: DNS, detection: { status: 'available' } }, PORT, DNS), null)
  assert.equal(await retry({ detection: { status: 'no-tailnet' } }, PORT, DNS), unavailable)
})

test('status distinguishes unknown detection from unavailable detection without a known route', async () => {
  const { formatTailnetStatus } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  assert.match(formatTailnetStatus({}), /unknown \(server predates tailnet detection status\)/)
  const status = formatTailnetStatus({ tailnetDetection: { status: 'unavailable', reason: 'fixture unavailable' } })
  assert.match(status, /unavailable \(fixture unavailable\)/)
  assert.doesNotMatch(status, /will fail/)
})

test('status identifies a missing hostname without denying a usable native IP link', async () => {
  const { formatTailnetStatus } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  const status = formatTailnetStatus({
    tailnetDetection: { status: 'unavailable', reason: 'tailnet hostname unavailable: fixture' },
    remoteUrl: `http://100.64.0.1:${PORT}`, tailnetVia: 'native',
  })
  assert.match(status, /hostname unavailable/)
  assert.doesNotMatch(status, /remote links will fail/, 'a detected native IP link does not depend on hostname admission')
})

test('an in-flight detection is not duplicated after the minute throttle elapses', async () => {
  const { createTailnetRetry } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  let clock = 0
  let attempts = 0
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const retry = createTailnetRetry({ now: () => clock, detect: () => { attempts++; return pending } })
  const state = { dnsName: null, detection: { status: 'unavailable' } }
  const first = retry(state, PORT, DNS)
  await Promise.resolve()
  clock = 60001
  const concurrent = retry(state, PORT, DNS)
  release(state)
  await first
  assert.equal(concurrent, null, 'one in-flight attempt must cover concurrent requests even after one minute')
  assert.equal(attempts, 1)
  assert.equal(await retry(state, PORT, DNS), state, 'completion must release the in-flight guard')
})

test('a rejected detection releases the in-flight slot without bypassing the minute throttle', async () => {
  const { createTailnetRetry } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  const state = { dnsName: null, detection: { status: 'unavailable' } }
  for (const synchronous of [false, true]) {
    let clock = 0
    let attempts = 0
    const failure = new Error('fixture worker rejection')
    const retry = createTailnetRetry({ now: () => clock, detect: () => {
      if (++attempts > 1) return state
      if (synchronous) throw failure
      return Promise.reject(failure)
    } })
    await assert.rejects(retry(state, PORT, DNS), failure)
    clock = 59999
    assert.equal(retry(state, PORT, DNS), null, 'rejection must still charge the minute throttle')
    clock = 60000
    assert.equal(await retry(state, PORT, DNS), state, 'rejection must release the in-flight slot for the next eligible attempt')
    assert.equal(attempts, 2)
  }
})

test('a fully qualified tailnet Host triggers recovery with or without a port', async () => {
  const { createTailnetRetry } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  const state = { dnsName: null, detection: { status: 'unavailable' } }
  for (const host of [`${DNS}.`, `${DNS.toUpperCase()}.:${PORT}`]) {
    let attempts = 0
    const retry = createTailnetRetry({ now: () => 0, detect: () => { attempts++; return state } })
    assert.equal(await retry(state, PORT, host), state, 'a trailing DNS root dot must not prevent recovery')
    assert.equal(attempts, 1)
  }
})

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function waitFor(read, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = read()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`fixture did not become ready within ${timeout} ms`)
}

const WORKER_ATTEMPT_PRELOAD = `const Worker = threads.Worker
threads.Worker = class extends Worker {
  constructor(file, options) {
    super(file, options)
    if (options?.workerData?.artifactTailnetPort) fs.appendFileSync(dir + '/attempts', 'attempt\\n')
  }
}`

function fixturePreload(dir, pathResolution) {
  const file = path.join(dir, 'preload.cjs')
  writeFileSync(file, `
const fs = require('node:fs')
const net = require('node:net')
const cp = require('node:child_process')
const threads = require('node:worker_threads')
const { syncBuiltinESMExports } = require('node:module')
const dir = ${JSON.stringify(dir)}
const now = Date.now
Date.now = () => now() + Number(fs.readFileSync(dir + '/clock', 'utf8'))
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  if (args[1] !== '192.0.2.1') return listen.apply(this, args)
  fs.appendFileSync(dir + '/listeners', args[1] + '\\n')
  queueMicrotask(() => this.emit('error', Object.assign(new Error('fixture unowned address'), { code: 'EADDRNOTAVAIL' })))
  return this
}
// Unconditional seal: no mutation of detection may execute an installed host binary.
const run = cp.execFileSync
cp.execFileSync = (command, args, options) => {
  const allowed = ${Boolean(pathResolution)}
    ? command === 'tailscale' && fs.existsSync(dir + '/resolved')
    : command === process.execPath
  if (!allowed || !['ip', 'status', 'serve'].includes(args[0])) {
    throw Object.assign(new Error('fixture absent binary'), { code: 'ENOENT' })
  }
  try {
    return run(process.execPath, args, options)
  } catch (error) {
    fs.appendFileSync(dir + '/command-errors', JSON.stringify({ command: args[0], signal: error.signal, code: error.code }) + '\\n')
    throw error
  }
}
${WORKER_ATTEMPT_PRELOAD}
syncBuiltinESMExports()
`)
  return file
}

async function fixture(context, { pathResolution = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wt-tailnet-'))
  const port = await freePort()
  const env = {
    ...process.env, XDG_STATE_HOME: dir, WT_ARTIFACT_SERVER_PORT: String(port),
    WT_ARTIFACT_SERVER_TAILSCALE_BINARY: pathResolution ? '' : process.execPath, WT_ARTIFACT_SERVER_IDLE_GRACE_S: '600',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(fixturePreload(dir, pathResolution))}`,
  }
  writeFileSync(path.join(dir, 'clock'), '0')
  writeFileSync(path.join(dir, 'ip'), 'process.exitCode = 1\n')
  writeFileSync(path.join(dir, 'status'), `console.log(JSON.stringify({Self:{DNSName:'${DNS}.'}}))`)
  writeFileSync(path.join(dir, 'serve'), `console.log('https://${DNS}\\n|-- /artifacts proxy http://127.0.0.1:${port}\\n')`)
  const child = spawn(process.execPath, [SERVER, 'serve'], { env, cwd: dir, stdio: 'ignore' })
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close')
      child.kill('SIGTERM')
      await closed
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const stateFile = path.join(dir, 'wt-artifact-server', 'server.json')
  const read = () => { try { return JSON.parse(readFileSync(stateFile, 'utf8')) } catch { return null } }
  await waitFor(read)
  return { dir, port, env, stateFile, read }
}

function get(port, host, pathname = '/', connectHost = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const req = request({ host: connectHost, port, path: pathname, headers: { Host: host }, agent: false }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode))
    })
    req.once('error', reject)
    req.end()
  })
}

const DNS_QUERIES = ['lookup', 'resolve', 'resolve4', 'resolve6', 'reverse']

// Test-owned: the entry points a unit test must never reach, independent of the code under test.
function unitSealedEntryPoints() {
  return [
    [Date, ['now']], [performance, ['now', 'mark']], [process, ['uptime']], [process.hrtime, ['bigint']],
    [promiseTimers, ['setTimeout', 'setInterval', 'setImmediate']], [timers, ['setTimeout', 'setInterval']],
    [globalThis, ['setTimeout', 'setInterval', 'fetch']], [AbortSignal, ['timeout']],
    [childProcess.default, ['execSync', 'spawnSync', 'spawn', 'execFile', 'exec', 'fork']],
    [childProcess.ChildProcess.prototype, ['spawn']],
    [net.Socket.prototype, ['connect']], [net.Server.prototype, ['listen']],
    [http.default, ['request', 'get']], [https, ['request', 'get']],
    [dns, DNS_QUERIES], [dns.promises, DNS_QUERIES], [dns.Resolver.prototype, DNS_QUERIES.slice(1)],
    [dgram, ['createSocket']], [dgram.Socket.prototype, ['send', 'bind']],
  ]
}

function sealUnitDependencies(context, commandRunner, workerDouble) {
  const violations = []
  // A plain function, so `new Worker()` and other constructor calls are recorded rather than failing as TypeError.
  const forbidden = function forbidden() { violations.push('real dependency'); throw new Error('unit dependency seal: real clock, process or socket') }
  const mocks = []
  for (const [object, names] of unitSealedEntryPoints()) {
    for (const name of names) mocks.push(context.mock.method(object, name, forbidden))
  }
  const OriginalDate = Date
  mocks.push(context.mock.method(globalThis, 'Date', new Proxy(OriginalDate, {
    apply: forbidden,
    construct: (target, args) => args.length ? Reflect.construct(target, args) : forbidden(),
  })))
  mocks.push(context.mock.method(process, 'hrtime', Object.assign(forbidden, { bigint: forbidden })))
  mocks.push(context.mock.method(childProcess.default, 'execFileSync', commandRunner ?? forbidden))
  mocks.push(context.mock.method(workerThreads, 'Worker', workerDouble ?? forbidden))
  syncBuiltinESMExports()
  context.after(() => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
    assert.deepEqual(violations, [], 'unit tests must never attempt a real clock, process or socket, even if the error is caught')
  })
  return violations
}

test('the independent unit seal rejects the named clock, timer, process and network entry points', (context) => {
  const violations = sealUnitDependencies(context)
  const reads = [() => Date.now(), () => new Date(), () => Date(), () => performance.now(), () => performance.mark('x'),
    () => process.uptime(), () => setTimeout(() => {}, 0), () => setInterval(() => {}, 0),
    () => timers.setTimeout(() => {}, 0), () => timers.setInterval(() => {}, 0),
    () => process.hrtime(), () => process.hrtime.bigint(), () => AbortSignal.timeout(1),
    () => promiseTimers.setTimeout(0), () => promiseTimers.setInterval(0), () => promiseTimers.setImmediate(),
    () => childProcess.default.execFileSync('x'), () => new childProcess.ChildProcess().spawn({ file: 'x' }),
    () => new workerThreads.Worker('x'), () => fetch('http://127.0.0.1:1/'), () => https.request('https://127.0.0.1:1/'),
    () => dns.resolve4('fixture.invalid', () => {}), () => new dns.Resolver().resolve4('fixture.invalid', () => {}),
    () => dns.promises.lookup('fixture.invalid'), () => dgram.createSocket('udp4'),
    () => new net.Socket().connect(1, '127.0.0.1')]
  for (const read of reads) assert.throws(read, { message: /^unit dependency seal:/ })
  assert.equal(violations.length, reads.length)
  violations.length = 0
})

test('markdown regex and table control flow retain their existing matches and non-matches', { timeout: 2000 }, async () => {
  const { inlineMarkdown, renderMarkdown } = await import('../../../../plugin/bin/wt-artifact-server.mjs?unit')
  for (const [input, expected] of [['[label](url)', '<a href="url">label</a>'], ['[a b](x)', '<a href="x">a b</a>'],
    ['[x](a b)', '[x](a b)'], ['[](x)', '[](x)'], ['[x](y)z', '<a href="y">x</a>z']]) {
    assert.equal(inlineMarkdown(input), expected)
  }
  for (const [input, fragment] of [['- item', '<ul>\n<li>item</li>\n</ul>'], ['+ item', '<li>item</li>'],
    ['* item', '<li>item</li>'], ['# heading', '<h1>heading</h1>'], ['###### six', '<h6>six</h6>'],
    ['####### seven', '<p>####### seven</p>'], ['# ', '<p># </p>'], ['- ', '<p>- </p>']]) {
    assert.ok(renderMarkdown(input, 'fixture').html.includes(fragment), input)
  }
  const table = renderMarkdown('| a | b |\n| --- | --- |\n| c | d |\n# after', 'fixture').html
  assert.match(table, /<th>a<\/th><th>b<\/th>/)
  assert.match(table, /<td>c<\/td><td>d<\/td>/)
  assert.match(table, /<\/table><\/div>\n<h1>after<\/h1>/)
  assert.equal(inlineMarkdown('['.repeat(4000)), '['.repeat(4000))
  assert.match(renderMarkdown('- ' + ' '.repeat(4000), 'fixture').html, /<li>/)
  assert.match(renderMarkdown('# ' + ' '.repeat(4000), 'fixture').html, /<h1>/)
})

test('state directory precedence and project-name trimming retain existing behavior', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(artifactStateDir({ XDG_STATE_HOME: '/chosen' }, '/home', platform), path.join('/chosen', 'wt-artifact-server'))
  }
  assert.equal(artifactStateDir({}, '/home', 'darwin'), path.join('/home', 'Library', 'Application Support', 'wt-artifact-server'))
  assert.equal(artifactStateDir({ LOCALAPPDATA: '/local' }, '/home', 'win32'), path.join('/local', 'wt-artifact-server'))
  assert.equal(artifactStateDir({}, '/home', 'win32'), path.join('/home', 'AppData', 'Local', 'wt-artifact-server'))
  assert.equal(artifactStateDir({}, '/home', 'linux'), path.join('/home', '.local', 'state', 'wt-artifact-server'))
})

test('default project names preserve matches, non-matches and long hyphen runs', { timeout: 2000 }, (context) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wt-project-names-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { WT_ARTIFACT_SERVER_TEST_MODE: '1', WT_ARTIFACT_SERVER_TEST_GIT_ROOT: dir }
  mkdirSync(path.join(dir, '.claude', 'reports'), { recursive: true })
  const result = configuredRoots(env, dir)
  assert.equal(result[0].name, `${path.basename(dir)}-reports`)
  for (const [value, expected] of [['--name--', 'name'], ['a-b', 'a-b'], ['---', 'project'], ['-'.repeat(200) + 'x', 'x']]) {
    const root = path.join(dir, value)
    mkdirSync(path.join(root, '.claude', 'reports'), { recursive: true })
    assert.equal(configuredRoots({ ...env, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: root }, root)[0].name, `${expected}-reports`)
  }
})

function unitCommands(commands, calls, resolved) {
  return (command, args) => {
    calls.push([command, ...args])
    if (command !== 'tailscale' || !resolved()) return absent()
    const result = commands[args[0]]
    if (typeof result === 'number') throw Object.assign(new Error('fixture exit'), { status: result })
    assert.equal(typeof result, 'string', `unexpected fixture command ${args[0]}`)
    return result
  }
}

async function unitFixture(context, { pathResolution = false } = {}) {
  const { createArtifactTailnetAdmission } = await import('../../../../plugin/bin/wt-artifact-server.mjs?unit')
  sealUnitDependencies(context)
  let clock = 0, attempts = 0, resolved = !pathResolution
  const commands = { ip: 2, status: outputs(['status']), serve: outputs(['serve']) }
  const calls = [], listeners = [], writes = [], bound = new Set(['127.0.0.1'])
  const env = pathResolution ? {} : { WT_ARTIFACT_SERVER_TAILSCALE_BINARY: 'tailscale' }
  const options = { platform: 'linux', wsl: false, exists: () => false, env, now: () => clock }
  const run = unitCommands(commands, calls, () => resolved)
  const detect = () => detectTailscale(PORT, run, options)
  const initial = detect()
  const state = { port: PORT, pid: 123, baseUrl: `http://localhost:${PORT}`, roots: [] }
  const service = { requestedPort: PORT, discovery: state, shuttingDown: false,
    writeDiscovery: () => writes.push(structuredClone(state)),
    listen: async (address) => {
      if (bound.has(address)) return
      listeners.push(address)
      if (address === '192.0.2.1') throw Object.assign(new Error('fixture unowned address'), { code: 'EADDRNOTAVAIL' })
      bound.add(address)
    },
  }
  const admission = createArtifactTailnetAdmission(service, { tailscale: initial, now: () => clock,
    detect: () => { attempts++; return detect() } })
  admission.publish(initial)
  writes.length = 0
  return { port: PORT, commands, calls, listeners, writes, service, admission, read: () => structuredClone(state),
    attempts: () => attempts, resolve: () => { resolved = true }, advance: (value) => { clock = value },
    get: async (host) => { const result = admission.request(host); await result.recovery; return result.status },
  }
}

test('status names unavailable detection and a known route that will fail with 421', async (context) => {
  const { runArtifactServer } = await import('../../../../plugin/bin/wt-artifact-server.mjs?unit')
  const server = await unitFixture(context)
  let result = ''
  const code = await runArtifactServer(['status'], { readDiscovery: server.read,
    probe: async () => ({ kind: 'ours', health: { pid: 123 } }),
    stdout: { write: (text) => { result += text } } })
  assert.equal(code, 0, 'status command must exit successfully')
  assert.match(result, /tailnetDetection: unavailable/)
  assert.match(result, /remote links will fail \(421\)/)
})

test('first tailnet Host retries failed startup detection and publishes recovered state', async (context) => {
  const server = await unitFixture(context, { pathResolution: true })
  assert.equal(server.read().tailnetDetection.status, 'unavailable')
  assert.equal(server.read().tailnetBinary, null)
  server.commands.ip = '192.0.2.1'
  server.resolve()
  assert.equal(await server.get('evil.example'), 421)
  assert.equal(server.read().tailnetDetection.status, 'unavailable', 'unrelated hosts must not trigger recovery')
  await server.get(DNS)
  const state = server.read()
  assert.equal(server.writes.length, 1, 'each recovery must call the production discovery writer once')
  assert.deepEqual(server.writes.at(-1), state, 'the discovery writer must receive the recovered payload')
  assert.equal(await server.get(DNS), 200, 'the next tailnet Host must recover without restarting')
  assert.equal(state.tailnetDetection.status, 'available')
  assert.equal(state.remoteUrl, `https://${DNS}/artifacts`)
  const listeners = server.listeners
  await context.test('recovery listener wiring', () => {
    assert.deepEqual(listeners, ['192.0.2.1'], 'recovery must attempt the detected non-loopback listener')
  })
  await context.test('recovery execution side persistence', () => {
    assert.equal(state.tailnetVia, 'native', 'recovery must publish its execution side')
  })
  await context.test('recovery binary persistence', () => {
    assert.equal(state.tailnetBinary, 'tailscale', 'recovery must publish its resolved binary')
  })
  await context.test('recovery Serve route persistence', () => {
    assert.equal(state.tailnetServeUrl, `https://${DNS}/artifacts`, 'recovery must publish its Serve route')
  })
  assert.equal(await server.get('evil.example'), 421)
  assert.equal(await server.get('evil.ts.net'), 421, 'a tailnet-shaped Host is not automatically trusted')
})

test('fully qualified tailnet Hosts recover and admit only the detected hostname and port', async (context) => {
  const server = await unitFixture(context)
  server.commands.ip = '127.0.0.1'
  const dotted = `${DNS.toUpperCase()}.:${server.port}`
  assert.equal(await server.get(dotted), 421)
  const recovered = server.read().tailnetDetection.status === 'available'
  assert.ok(recovered, 'a fully qualified Host must trigger recovery after unavailable startup detection')
  for (const host of [dotted, `${DNS}.`, DNS, `${DNS}:${server.port}`]) {
    assert.equal(await server.get(host), 200, 'the detected hostname must admit its trailing-dot spelling')
  }
  for (const host of ['evil.ts.net.', `${DNS}.:1`, `${DNS}..`, `${DNS}.evil.example`]) {
    assert.equal(await server.get(host), 421, 'normalization must preserve hostname and port admission boundaries')
  }
})

// Ask each worker for its final network receipts, so attempts made after detection are not missed.
function auditWorker(worker, state) {
  return new Promise((resolve) => {
    const answer = (message) => { if (message?.audit) { state.audits++; state.violations.push(...message.audit); done() } }
    const done = () => { worker.off('message', answer); worker.off('exit', done); resolve() }
    worker.on('message', answer)
    worker.once('exit', done)
    worker.postMessage({ audit: true })
  })
}

function fixtureWorker(url, options, state, fixture) {
  const worker = new workerThreads.Worker(new URL('./helpers/artifact-tailnet-worker.mjs', import.meta.url), {
    workerData: { ...options.workerData, module: url.href, fixture },
    env: { ...process.env, WT_ARTIFACT_SERVER_TAILSCALE_BINARY: 'fixture-only' },
  })
  state.workers.push(worker)
  worker.on('message', (message) => {
    if (message.entered) state.entered.resolve()
    if (message.woke) state.woke = true
    if (message.error) state.errors.push(message.error)
    if (message.detection) { state.receipts++; state.violations.push(...message.violations) }
  })
  return { once: (event, callback) => {
    if (event !== 'message') worker.once(event, callback)
    else worker.on('message', (message) => { if (message.detection) callback(message) })
  } }
}

async function workerFixture(context, command, resistant = false) {
  const { createArtifactTailnetAdmission, ArtifactService } = await import('../../../../plugin/bin/wt-artifact-server.mjs?unit')
  const { detectTailnetInWorker } = await import('../../../../plugin/bin/lib/artifact-tailnet.mjs')
  const barrier = new SharedArrayBuffer(12)
  const state = { entered: Promise.withResolvers(), errors: [], workers: [], violations: [], receipts: 0, audits: 0, woke: false }
  const network = sealArtifactNetwork()
  let clock = 0, attempts = 0
  const service = Object.assign(Object.create(ArtifactService.prototype), {
    requestedPort: PORT, discovery: {}, shuttingDown: false, startToken: 'fixture', registrations: new Map(),
    listen: async () => {}, writeDiscovery: () => {}, healthIdentity: () => ({ status: 'unknown' }),
  })
  const createWorker = (url, options) => fixtureWorker(url, options, state, { command, resistant, barrier, dns: DNS, port: PORT })
  service.tailnetAdmission = createArtifactTailnetAdmission(service, {
    tailscale: { detection: { status: 'unavailable' } }, now: () => clock,
    detect: () => ++attempts === 1 ? detectTailnetInWorker(PORT, { createWorker }) : Promise.resolve(detectTailscale(PORT,
      (_binary, args) => outputs(args), resolutionOptions('linux'))),
  })
  context.after(async () => {
    Atomics.store(new Int32Array(barrier), 0, 1); Atomics.notify(new Int32Array(barrier), 0)
    await Promise.all(state.workers.map((worker) => auditWorker(worker, state)))
    await Promise.all(state.workers.map((worker) => worker.terminate()))
    network.restore()
    assert.deepEqual(network.violations, [], 'parent network receipts must be empty at teardown')
    assert.equal(state.receipts, state.workers.length, 'each worker must send its dependency receipts')
    assert.equal(state.audits, state.workers.length, 'each worker must answer the final network audit')
    assert.deepEqual(state.violations, [], 'worker network receipts must be empty at teardown')
  })
  return { service, admission: service.tailnetAdmission, entered: state.entered.promise, barrier, state, errors: state.errors,
    advance: () => { clock = 60000 }, attempts: () => attempts }
}

function timeoutAdmission(context, command, calls) {
  let failed = true, clock = 0
  sealUnitDependencies(context, (_binary, args, options) => {
    calls.push({ command: args[0], ...options })
    if (failed && args[0] === command) throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT', signal: options.killSignal })
    if (failed && args[0] === 'ip') throw Object.assign(new Error('fixture failed ip'), { status: 2 })
    return outputs(args)
  })
  // Failed address detection still probes status/serve for diagnostic routes.
  const detect = () => detectTailscale(PORT, undefined, { ...resolutionOptions('linux'), now: () => clock,
    env: { WT_ARTIFACT_SERVER_TAILSCALE_BINARY: 'fixture-only' } })
  const admission = new ArtifactTailnetAdmission({ port: PORT, tailscale: { detection: { status: 'unavailable' } },
    now: () => clock, detect, listen: async () => {}, publish: () => {} })
  return { admission, recover: () => { failed = false; clock = 60000 } }
}

for (const command of ['ip', 'status', 'serve']) {
  test(`the ${command} production runner receives a five-second SIGKILL budget and releases recovery`, async (context) => {
    const calls = [], server = timeoutAdmission(context, command, calls)
    const first = server.admission.request(DNS)
    assert.equal(first.status, 421)
    await first.recovery
    assert.ok(calls.some((call) => call.command === command), `the ${command} command must run through the production runner`)
    server.recover()
    await server.admission.request(DNS).recovery
    assert.equal(server.admission.request(DNS).status, 200)
    // Every invocation, including the successful recovery, must carry the budget.
    for (const call of calls) {
      assert.equal(call.timeout, 5000, `the production runner must receive the five-second budget (${call.command})`)
      assert.equal(call.killSignal, 'SIGKILL', `the production runner must forcibly terminate timed-out children (${call.command})`)
    }
  })
}

test('the default detector runs detection in a worker, never on the main thread', { timeout: 5000 }, async (context) => {
  const constructed = Promise.withResolvers(), workers = []
  class RecordingWorker extends EventEmitter {
    constructor(url, options) { super(); workers.push({ url: String(url), options, worker: this }); constructed.resolve() }
  }
  sealUnitDependencies(context, undefined, RecordingWorker)
  const admission = new ArtifactTailnetAdmission({ port: PORT, tailscale: { detection: { status: 'unavailable' } },
    now: () => 0, listen: async () => {} })
  const first = admission.request(DNS)
  assert.equal(first.status, 421, 'the main thread answers while detection is pending')
  // A main-thread detector settles recovery without constructing a worker; that must fail by assertion, not hang.
  await Promise.race([constructed.promise, first.recovery])
  assert.equal(workers.length, 1, 'the default detector must start exactly one worker')
  assert.match(workers[0].url, /\/artifact-tailnet\.mjs$/, 'the worker must run the tailnet detection module')
  assert.equal(workers[0].options.workerData.artifactTailnetPort, PORT, 'the worker must receive the served port')
  workers[0].worker.emit('message', { status: 'unavailable', reason: 'fixture' })
  await first.recovery
})

test('a SIGTERM-ignoring command is really killed within the timeout budget', { timeout: 12000 }, async (context) => {
    const server = await workerFixture(context, 'ip', true)
    const first = server.admission.request(DNS)
    assert.equal(first.status, 421)
    await first.recovery
    assert.equal(server.errors.length, 1, 'the resistant command must report its timeout')
    const { elapsed } = server.errors[0]
    assert.ok(elapsed < 6500, `the real kill must finish before 6500 ms (elapsed ${elapsed} ms)`)
    assert.equal(server.errors[0].signal, 'SIGKILL', 'ip must be forcibly killed, not released normally')
    assert.equal(server.errors[0].code, 'ETIMEDOUT')
    assert.throws(() => process.kill(server.errors[0].pid, 0), { code: 'ESRCH' }, 'the timed-out child must no longer exist')
    assert.match(server.admission.tailscale.detection.reason, /signal=SIGKILL/)
    assert.equal(server.admission.tailscale.dnsName, null, 'the failed address must keep recovery eligible')
    server.advance()
    await server.admission.request(DNS).recovery
    assert.equal(server.admission.tailscale.serveUrl, `https://${DNS}/artifacts`, 'timeout must release the recovery slot for a later attempt')
    assert.equal(server.admission.request(DNS).status, 200)
})

const PREVIOUS_RESULTS = [
  ['partial', '127.0.0.1', 2, (state) => state.remoteUrl?.startsWith('http://127.0.0.1:')],
  ['no-tailnet', '', null, (state) => state.tailnetDetection.status === 'no-tailnet'],
  ['error', 2, null, (state) => /exit=2/.test(state.tailnetDetection.reason)],
]

test('repeated partial recovery reuses the bound native tailnet listener', { skip: process.platform !== 'linux' }, async (context) => {
  const server = await fixture(context)
  const remoteUrl = `http://127.0.0.2:${server.port}`
  writeFileSync(path.join(server.dir, 'ip'), "console.log('127.0.0.2')")
  writeFileSync(path.join(server.dir, 'status'), 'process.exitCode = 2')
  writeFileSync(path.join(server.dir, 'serve'), "console.log('No serve config')")
  assert.equal(await get(server.port, DNS), 421)
  const partial = await waitFor(() => server.read()?.remoteUrl === remoteUrl && server.read())
  assert.equal(await get(server.port, `127.0.0.2:${server.port}`, '/', '127.0.0.2'), 200, 'the first recovery must really bind the additional address listener')
  writeFileSync(path.join(server.dir, 'status'), `console.log(JSON.stringify({Self:{DNSName:'${DNS}.'}}))`)
  writeFileSync(path.join(server.dir, 'clock'), '60001')
  await get(server.port, DNS)
  const recovered = await waitFor(() => server.read()?.tailnetDetection.reason !== partial.tailnetDetection.reason && server.read())
  assert.equal(recovered.remoteUrl, remoteUrl, 'recovering the hostname must retain the already-listening native IP URL')
  assert.equal(recovered.tailnetDetection.status, 'available')
  assert.equal(await get(server.port, DNS), 200)
})

for (const [shape, ip, status, matches] of PREVIOUS_RESULTS) {
  test(`a ${shape} result remains retryable after the minute throttle and later admits the Host`, async (context) => {
    const server = await unitFixture(context)
    server.commands.ip = ip
    if (status) server.commands.status = status
    assert.equal(await server.get(DNS), 421)
    assert.ok(matches(server.read()), `${shape} recovery must publish its unsuccessful result`)
    server.commands.ip = '127.0.0.1'
    server.commands.status = outputs(['status'])
    assert.equal(await server.get(DNS), 421, 'the minute throttle must survive an unsuccessful attempt')
    await context.test(`${shape} result does not launch another recovery worker before one minute`, async () => {
      assert.equal(await server.get(`localhost:${server.port}`), 200)
      assert.equal(server.attempts(), 1, `${shape} result must not start an early recovery worker`)
    })
    server.advance(59999)
    assert.equal(await server.get(DNS), 421, 'the full minute must elapse before recovery')
    assert.equal(server.attempts(), 1, 'the final millisecond must remain throttled')
    server.advance(60000)
    await server.get(DNS)
    const recovered = server.read().tailnetDetection.status === 'available' && server.read().tailnetServeUrl
    assert.ok(recovered, `${shape} results must remain eligible for a retry after one minute`)
    assert.equal(await server.get(DNS), 200, `${shape} recovery must admit the next matching Host`)
    assert.equal(server.attempts(), 2, 'exactly one attempt per eligible minute')
  })
}

test('recovery does not publish or bind after shutdown begins', async (context) => {
  const server = await unitFixture(context)
  let release
  let stopped = false
  const pending = new Promise((resolve) => { release = resolve })
  let listens = 0, publishes = 0
  const admission = new ArtifactTailnetAdmission({ port: PORT, tailscale: server.admission.tailscale,
    now: () => 0, detect: () => pending, stopped: () => stopped,
    listen: () => { listens++ }, publish: () => { publishes++ },
  })
  const first = admission.request(DNS)
  assert.equal(first.status, 421)
  stopped = true
  release({ ip: '192.0.2.1', dnsName: DNS, detection: { status: 'available' } })
  await first.recovery
  assert.equal(listens, 0, 'shutdown must not bind a listener')
  assert.equal(publishes, 0, 'shutdown must not publish recovery')
  assert.equal(admission.request(DNS).status, 421, 'shutdown must retain the last admission state')
})

test('shutdown during pending binding closes the late listener without publishing', async (context) => {
  const server = await unitFixture(context)
  const binding = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let closed = 0
  server.commands.ip = '192.0.2.2'
  server.service.listen = () => { entered.resolve(); return binding.promise }
  const first = server.admission.request(DNS)
  await entered.promise
  server.service.shuttingDown = true
  binding.resolve({ close: () => { closed++ } })
  await first.recovery
  assert.equal(server.writes.length, 0, 'shutdown during binding must not publish recovery')
  assert.equal(closed, 1, 'a listener resolving after shutdown must be closed')
})

function assertDetectionPending(server) {
  const cells = new Int32Array(server.barrier)
  assert.equal(Atomics.load(cells, 1), 0, 'the worker must not have returned from Atomics.wait during health')
  assert.equal(Atomics.load(cells, 2), 0, 'detection must not have completed during health')
  assert.equal(server.state.woke, false, 'no woke message may arrive during health')
  assert.equal(server.state.receipts, 0, 'no detection result may arrive during health')
}

async function releaseBlockedWorker(server) {
  const cells = new Int32Array(server.barrier)
  for (let turn = 0; turn < 10000; turn++) {
    assertDetectionPending(server)
    if (Atomics.notify(cells, 0, 1) === 1) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail('worker must register an actual blocking waiter before release')
}

for (const command of ['ip', 'status', 'serve']) {
  test(`local health completes while request recovery waits for the ${command} detection command`, { timeout: 10000 }, async (context) => {
    const server = await workerFixture(context, command)
    const triggering = server.admission.request(DNS)
    await server.entered
    try {
      assertDetectionPending(server)
      const completed = Promise.withResolvers()
      let status
      const response = { writeHead: (code) => { status = code }, end: () => completed.resolve() }
      await server.service.handler({ method: 'GET', headers: { host: `localhost:${PORT}` }, url: '/__wt-artifact-server/health' }, response)
      await completed.promise
      assert.equal(status, 200, 'a local health request must complete before the detection command is released')
      assertDetectionPending(server)
      server.advance()
      assert.equal(server.admission.request(DNS).status, 421, 'concurrent triggering requests use the current admission decision')
      assert.equal(server.attempts(), 1, 'concurrent requests must share one in-flight attempt even past the throttle')
      await releaseBlockedWorker(server)
    } finally {
      Atomics.store(new Int32Array(server.barrier), 0, 1)
      Atomics.notify(new Int32Array(server.barrier), 0)
      await triggering.recovery
    }
    assert.equal(server.state.woke, true, 'the worker must report returning from its blocking wait')
    assert.equal(server.admission.request(DNS).status, 200)
  })
}

if (isInvokedDirectly(import.meta.url)) registerTailnetTests(true)
