import { ChildProcess } from 'node:child_process'
import { posix, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { planJdtlsLaunch, runJdtlsLaunch, type JdtlsLaunchPlan } from '../../../../plugin/bin/lib/host/jdtls-java.mjs'

const processDouble = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn(() => { throw Error('unexpected version probe') }) }))
vi.mock('node:child_process', async original => ({ ...await original<object>(), ...processDouble }))
vi.mock('node:os', () => ({ homedir: () => '/fixture/home' }))
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(1_700_000_000_000)) })
afterEach(() => { vi.useRealTimers(); processDouble.spawn.mockReset() })

interface FakeTree {
  files: Record<string, string>
  directories: Record<string, string[]>
  links?: Record<string, string>
  commands?: Record<string, { status: number; stdout?: string; stderr?: string }>
}

// Every host read is served from `tree`. `calls` records each command run, so a test can assert what was NOT run.
function seams(platform: 'linux' | 'darwin' | 'win32', env: Record<string, string>, tree: FakeTree, calls: string[] = []) {
  return {
    platform,
    env,
    homeDirectory: platform === 'win32' ? 'C:\\Users\\dev' : '/home/dev',
    readText: (file: string) => tree.files[file],
    isFile: (file: string) => file in tree.files,
    listDirectory: (directory: string) => tree.directories[directory] ?? [],
    realpath: (file: string) => tree.links?.[file] ?? (file in tree.files ? file : undefined),
    run: (command: string, args: string[]) => {
      calls.push([command, ...args].join(' '))
      // A java that exists answers `-version` unless the test scripts otherwise.
      return tree.commands?.[[command, ...args].join(' ')] ?? (command in tree.files ? { status: 0, stdout: '', stderr: '' } : { status: 1, stdout: '', stderr: '' })
    },
  }
}

const release = (version: string) => `IMPLEMENTOR="Test"\nJAVA_VERSION="${version}"\n`

function posixJdk(tree: FakeTree, home: string, version: string | null) {
  tree.files[posix.join(home, 'bin', 'java')] = ''
  if (version !== null) tree.files[posix.join(home, 'release')] = release(version)
}

const SDK = '/home/dev/.sdkman/candidates/java'

// The upstream Eclipse JDT LS distribution: `bin/jdtls` with `bin/jdtls.py` beside it, and python3 on PATH.
function linuxTree(): FakeTree {
  const tree: FakeTree = {
    files: { '/opt/jdtls/bin/jdtls': '', '/opt/jdtls/bin/jdtls.py': '', '/usr/bin/python3': '' },
    directories: { [SDK]: ['17.0.9-tem', '21.0.4-amzn', '21.0.9-tem', '25-tem', 'current', '8.0.462-tem'], '/usr/lib/jvm': [] },
  }
  const installs: Array<[string, string]> = [['17.0.9-tem', '17.0.9'], ['21.0.4-amzn', '21.0.4'], ['21.0.9-tem', '21.0.9'], ['25-tem', '25'], ['current', '17.0.9'], ['8.0.462-tem', '1.8.0_462']]
  for (const [name, version] of installs) posixJdk(tree, `${SDK}/${name}`, version)
  return tree
}

const linuxEnv = { PATH: '/opt/jdtls/bin:/usr/bin', JAVA_HOME: `${SDK}/17.0.9-tem` }

function registerJvmChoiceCases() {
  it('runs the upstream jdtls script with an absolute python3 and passes a Java 21+ JAVA_HOME through --java-executable', () => {
    const plan = planJdtlsLaunch(['-data', '/w'], seams('linux', { ...linuxEnv, JAVA_HOME: `${SDK}/25-tem` }, linuxTree()))
    expect(plan).toEqual({
      status: 'launch',
      command: '/usr/bin/python3',
      args: ['/opt/jdtls/bin/jdtls', '--java-executable', `${SDK}/25-tem/bin/java`, '-data', '/w'],
      java: { executable: `${SDK}/25-tem/bin/java`, major: 25, source: 'JAVA_HOME' },
    })
  })

  it('keeps a Java 17 JAVA_HOME and picks the newest patch of the lowest installed major that is at least 21 (SDKMAN)', () => {
    const plan = planJdtlsLaunch([], seams('linux', linuxEnv, linuxTree()))
    expect(plan).toMatchObject({ status: 'launch', args: ['/opt/jdtls/bin/jdtls', '--java-executable', `${SDK}/21.0.9-tem/bin/java`], java: { major: 21, source: 'SDKMAN' } })
  })

  it('falls through to the next candidate when the chosen java does not run (L1)', () => {
    const tree = linuxTree()
    tree.commands = { [`${SDK}/21.0.9-tem/bin/java -version`]: { status: 126, stderr: 'cannot execute binary file' } }
    const plan = planJdtlsLaunch([], seams('linux', linuxEnv, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: `${SDK}/21.0.4-amzn/bin/java`, major: 21 } })
  })

}
function registerVersionCases() {
  it('reads an early-access version as its own major (22-ea qualifies)', () => {
    const tree = linuxTree()
    posixJdk(tree, '/opt/jdk-22ea', '22-ea')
    const plan = planJdtlsLaunch([], seams('linux', { ...linuxEnv, JAVA_HOME: '/opt/jdk-22ea' }, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: '/opt/jdk-22ea/bin/java', major: 22, source: 'JAVA_HOME' } })
  })

  it('honours SDKMAN_DIR and discovers /usr/lib/jvm installs, reading the version from `java -version` when release is absent', () => {
    const tree: FakeTree = {
      files: { '/opt/jdtls/bin/jdtls': '', '/opt/jdtls/bin/jdtls.py': '', '/usr/bin/python3': '' },
      directories: { '/sdk/candidates/java': ['17'], '/usr/lib/jvm': ['java-21-openjdk-amd64'] },
      commands: { '/usr/lib/jvm/java-21-openjdk-amd64/bin/java -version': { status: 0, stderr: 'openjdk version "21.0.3" 2024-04-16\n' } },
    }
    posixJdk(tree, '/sdk/candidates/java/17', '17.0.2')
    posixJdk(tree, '/usr/lib/jvm/java-21-openjdk-amd64', null)
    const plan = planJdtlsLaunch([], seams('linux', { PATH: '/opt/jdtls/bin:/usr/bin', SDKMAN_DIR: '/sdk' }, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: '/usr/lib/jvm/java-21-openjdk-amd64/bin/java', major: 21, source: '/usr/lib/jvm' } })
  })

  it('prefers a Java 21+ `java` first on PATH, reading its home release file instead of starting it to learn its version (L5)', () => {
    const tree = linuxTree()
    posixJdk(tree, '/usr/local/jdk22', '22.0.1')
    const calls: string[] = []
    const plan = planJdtlsLaunch([], seams('linux', { ...linuxEnv, PATH: '/opt/jdtls/bin:/usr/local/jdk22/bin:/usr/bin' }, tree, calls))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: '/usr/local/jdk22/bin/java', major: 22, source: 'PATH' } })
    // One JVM start in total: the final pick's own verification.
    expect(calls).toEqual(['/usr/local/jdk22/bin/java -version'])
  })

  it('does not probe the PATH java again when it is the JAVA_HOME java (L5)', () => {
    const tree = linuxTree()
    tree.links = { '/usr/bin/java': `${SDK}/17.0.9-tem/bin/java` }
    tree.files['/usr/bin/java'] = ''
    const calls: string[] = []
    planJdtlsLaunch([], seams('linux', linuxEnv, tree, calls))
    expect(calls.filter((call) => call.includes('17.0.9-tem') || call.startsWith('/usr/bin/java'))).toEqual([])
  })

}
function registerCallerAndDirectoryCases() {
  it('leaves a caller-supplied --java-executable untouched', () => {
    const plan = planJdtlsLaunch(['--java-executable=/x/java', '-data', '/w'], seams('linux', linuxEnv, linuxTree()))
    expect(plan).toEqual({ status: 'launch', command: '/usr/bin/python3', args: ['/opt/jdtls/bin/jdtls', '--java-executable=/x/java', '-data', '/w'], java: { executable: '/x/java', major: null, source: 'caller' } })
  })

  it('adds WT_JDTLS_JDK_DIRS to the built-in locations: the lowest qualifying major still wins (L2)', () => {
    const tree = linuxTree()
    tree.directories['/opt/jdks'] = ['corretto-23']
    posixJdk(tree, '/opt/jdks/corretto-23', '23.0.1')
    const plan = planJdtlsLaunch([], seams('linux', { ...linuxEnv, WT_JDTLS_JDK_DIRS: '/opt/jdks' }, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: `${SDK}/21.0.9-tem/bin/java`, source: 'SDKMAN' } })
  })

  it('accepts a JDK home itself in WT_JDTLS_JDK_DIRS, not only its parent (L2)', () => {
    const tree: FakeTree = { files: { '/opt/jdtls/bin/jdtls': '', '/opt/jdtls/bin/jdtls.py': '', '/usr/bin/python3': '' }, directories: {} }
    posixJdk(tree, '/opt/jdk-21', '21.0.2')
    const plan = planJdtlsLaunch([], seams('linux', { PATH: '/opt/jdtls/bin:/usr/bin', WT_JDTLS_JDK_DIRS: '/opt/jdk-21' }, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: '/opt/jdk-21/bin/java', major: 21, source: 'WT_JDTLS_JDK_DIRS' } })
  })

  it('applies the macOS Contents/Home suffix to WT_JDTLS_JDK_DIRS entries (L2)', () => {
    const home = '/jvms/temurin-21.jdk/Contents/Home'
    const tree: FakeTree = { files: { '/opt/homebrew/bin/jdtls': '', '/opt/homebrew/bin/jdtls.py': '', '/usr/bin/python3': '' }, directories: { '/jvms': ['temurin-21.jdk'] } }
    posixJdk(tree, home, '21.0.5')
    const plan = planJdtlsLaunch([], seams('darwin', { PATH: '/opt/homebrew/bin:/usr/bin', WT_JDTLS_JDK_DIRS: '/jvms' }, tree))
    expect(plan).toMatchObject({ status: 'launch', java: { executable: `${home}/bin/java`, source: 'WT_JDTLS_JDK_DIRS' } })
  })

  it('passes jdtls options through and refuses any other argument, including a spaced --jvm-arg jdtls itself rejects (L4)', () => {
    const passed = planJdtlsLaunch(['-data', '/w', '-configuration', '/c', '--jvm-arg=-Xmx2G', '--no-validate-java-version'], seams('linux', linuxEnv, linuxTree()))
    expect(passed).toMatchObject({ status: 'launch', args: ['/opt/jdtls/bin/jdtls', '--java-executable', `${SDK}/21.0.9-tem/bin/java`, '-data', '/w', '-configuration', '/c', '--jvm-arg=-Xmx2G', '--no-validate-java-version'] })
    expect(planJdtlsLaunch(['-data', '/w', '--bogus'], seams('linux', linuxEnv, linuxTree()))).toEqual({ status: 'usage-error', message: 'wt-jdtls: unknown argument --bogus; run `node wt-jdtls.mjs --help` for the options it passes to jdtls.' })
    expect(planJdtlsLaunch(['--jvm-arg', '-Xmx2G'], seams('linux', linuxEnv, linuxTree()))).toMatchObject({ status: 'usage-error', message: expect.stringContaining('unknown argument --jvm-arg') })
  })

}
function registerResolutionRefusalCases() {
  it('answers --help and -h with its own usage without looking for jdtls or a JVM', () => {
    for (const flag of ['--help', '-h']) {
      const plan = planJdtlsLaunch([flag], seams('linux', { PATH: '' }, { files: {}, directories: {} }))
      expect(plan.status).toBe('help')
      expect((plan as { text: string }).text).toContain('Usage: node wt-jdtls.mjs')
      expect((plan as { text: string }).text).toContain('WT_JDTLS_JDK_DIRS')
      expect((plan as { text: string }).text).not.toContain('starts nothing')
    }
  })

  it('refuses in ONE line naming the Java 21 requirement when no JDK 21+ exists', () => {
    const tree: FakeTree = { files: { '/opt/jdtls/bin/jdtls': '', '/opt/jdtls/bin/jdtls.py': '', '/usr/bin/python3': '' }, directories: { [SDK]: ['17.0.9-tem'] } }
    posixJdk(tree, `${SDK}/17.0.9-tem`, '17.0.9')
    const plan = planJdtlsLaunch([], seams('linux', linuxEnv, tree))
    expect(plan.status).toBe('refused')
    const message = (plan as { message: string }).message
    expect(message).not.toContain('\n')
    expect(message).toContain('needs Java 21 or newer')
    expect(message).toContain(`JAVA_HOME=${SDK}/17.0.9-tem is Java 17`)
    expect(message).toContain('SDKMAN')
    expect(message).toContain('set WT_JDTLS_JDK_DIRS to that JDK home')
  })

  it('refuses in one line when jdtls itself is not on PATH', () => {
    const plan = planJdtlsLaunch([], seams('linux', { ...linuxEnv, PATH: '/usr/bin' }, linuxTree()))
    expect(plan.status).toBe('refused')
    expect((plan as { message: string }).message).toMatch(/^wt-jdtls: Eclipse JDT LS \(`jdtls`\) was not found on PATH;[^\n]+$/)
  })

  it('refuses in one line when the upstream launcher has no python3 to run it (M1)', () => {
    const tree = linuxTree()
    delete tree.files['/usr/bin/python3']
    const plan = planJdtlsLaunch([], seams('linux', linuxEnv, tree))
    expect(plan).toEqual({ status: 'refused', message: expect.stringMatching(/^wt-jdtls: the Eclipse JDT LS launcher \/opt\/jdtls\/bin\/jdtls is a Python script and no `python3` was found on PATH;[^\n]+$/) })
  })

}
function registerMacCases() {
  it('asks macOS /usr/libexec/java_home for a JDK 21+', () => {
    const home = '/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home'
    const tree: FakeTree = {
      files: { '/opt/jdtls/bin/jdtls': '', '/opt/jdtls/bin/jdtls.py': '', '/usr/bin/python3': '' },
      directories: {},
      commands: { '/usr/libexec/java_home -v 21+': { status: 0, stdout: `${home}\n` } },
    }
    posixJdk(tree, home, '21.0.5')
    const plan = planJdtlsLaunch([], seams('darwin', { PATH: '/opt/jdtls/bin:/usr/bin' }, tree))
    expect(plan).toMatchObject({ status: 'launch', command: '/usr/bin/python3', java: { executable: `${home}/bin/java`, major: 21, source: '/usr/libexec/java_home' } })
  })
}
describe('jdtls JVM resolution (upstream launcher)', () => {
  registerJvmChoiceCases(); registerVersionCases(); registerCallerAndDirectoryCases(); registerResolutionRefusalCases(); registerMacCases()
})

describe('a jdtls that is not the upstream launcher runs unchanged (M3)', () => {
  it('runs a wrapper (no jdtls.py beside its real path) exactly as before: no JVM choice, arguments untouched', () => {
    const tree = linuxTree()
    tree.files['/home/dev/.local/bin/jdtls'] = ''
    tree.links = { '/home/dev/.local/bin/jdtls': '/home/dev/.local/share/jdtls-java21-wrapper/jdtls' }
    tree.files['/home/dev/.local/share/jdtls-java21-wrapper/jdtls'] = ''
    const calls: string[] = []
    const plan = planJdtlsLaunch(['-data', '/w'], seams('linux', { ...linuxEnv, PATH: '/home/dev/.local/bin:/opt/jdtls/bin:/usr/bin' }, tree, calls))
    expect(plan).toEqual({ status: 'launch', command: '/home/dev/.local/bin/jdtls', args: ['-data', '/w'], java: null })
    expect(calls).toEqual([])
  })

  it('treats a symlink whose real path has jdtls.py beside it as the upstream launcher', () => {
    const tree = linuxTree()
    tree.files['/home/dev/bin/jdtls'] = ''
    tree.links = { '/home/dev/bin/jdtls': '/opt/jdtls/bin/jdtls' }
    const plan = planJdtlsLaunch([], seams('linux', { ...linuxEnv, PATH: '/home/dev/bin:/usr/bin' }, tree))
    expect(plan).toMatchObject({ status: 'launch', command: '/usr/bin/python3', args: ['/home/dev/bin/jdtls', '--java-executable', `${SDK}/21.0.9-tem/bin/java`] })
  })
})

function registerWindowsCases() {
  const home = 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.5.11-hotspot'
  const windowsTree = (): FakeTree => ({
    files: {
      'C:\\jdtls\\bin\\jdtls': '',
      'C:\\jdtls\\bin\\jdtls.py': '',
      'C:\\jdtls\\bin\\jdtls.bat': '',
      'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe': '',
      'C:\\Python312\\python.exe': '',
      [win32.join(home, 'bin', 'java.exe')]: '',
      [win32.join(home, 'release')]: release('21.0.5'),
    },
    directories: { 'C:\\Program Files\\Eclipse Adoptium': ['jdk-21.0.5.11-hotspot'] },
  })
  const windowsEnv = { Path: 'C:\\jdtls\\bin;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Python312;C:\\Windows', ProgramFiles: 'C:\\Program Files' }

  it('runs the upstream jdtls script with an ABSOLUTE python.exe, skipping the Store alias, never the pausing .bat (M1, M2)', () => {
    const plan = planJdtlsLaunch(['-data', 'C:\\w'], seams('win32', windowsEnv, windowsTree()))
    expect(plan).toEqual({
      status: 'launch',
      command: 'C:\\Python312\\python.exe',
      args: ['C:\\jdtls\\bin\\jdtls', '--java-executable', win32.join(home, 'bin', 'java.exe'), '-data', 'C:\\w'],
      java: { executable: win32.join(home, 'bin', 'java.exe'), major: 21, source: 'Program Files' },
    })
  })

  it('refuses in one line when the only python.exe is the WindowsApps Store alias (M1)', () => {
    const tree = windowsTree()
    delete tree.files['C:\\Python312\\python.exe']
    const plan = planJdtlsLaunch([], seams('win32', windowsEnv, tree))
    expect(plan).toMatchObject({ status: 'refused', message: expect.stringContaining('the Microsoft Store alias') })
  })

}
describe('Windows', () => {
  registerWindowsCases()
  it('runs a packaged jdtls.cmd wrapper unchanged through cmd.exe (M3)', () => {
    const tree: FakeTree = { files: { 'C:\\scoop\\shims\\jdtls.cmd': '' }, directories: {} }
    const plan = planJdtlsLaunch(['-data', 'C:\\my ws'], seams('win32', { Path: 'C:\\scoop\\shims', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, tree))
    expect(plan).toEqual({
      status: 'launch',
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\scoop\\shims\\jdtls.cmd" "-data" "C:\\my ws""'],
      java: null,
      windowsVerbatimArguments: true,
    })
  })
})

// The refusal speaks the language-server protocol on injected streams, so every case runs in-process and fast.
function frame(message: object) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

function replies(text: string) {
  const out: Array<Record<string, unknown>> = []
  let rest = text
  while (rest.includes('\r\n\r\n')) {
    const length = Number(/Content-Length: (\d+)/.exec(rest)?.[1])
    const start = rest.indexOf('\r\n\r\n') + 4
    out.push(JSON.parse(rest.slice(start, start + length)))
    rest = rest.slice(start + length)
  }
  return out
}

function refusal(plan: JdtlsLaunchPlan, lingerMs = 5_000) {
  const input = new PassThrough()
  const output = new PassThrough()
  const stderr = new PassThrough()
  let stdout = ''
  let errors = ''
  output.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  stderr.on('data', (chunk: Buffer) => { errors += chunk.toString() })
  const exited = new Promise<{ code: number; at: number }>((resolve) => {
    runJdtlsLaunch(plan, { exit: (code: number) => resolve({ code, at: vi.getMockedSystemTime()!.getTime() }), stderr, input, output, lingerMs })
  })
  return { input, exited, stdout: () => stdout, stderr: () => errors }
}

const REFUSED = { status: 'refused', message: 'wt-jdtls: Eclipse JDT LS needs Java 21 or newer to run' } satisfies JdtlsLaunchPlan

function registerProtocolExitCases() {
  it('answers initialize with the one-line reason (retry: false), shutdown with null, and exits 1 on exit', async () => {
    const run = refusal(REFUSED)
    run.input.write(frame({ id: 0, method: 'initialize', params: {} }) + frame({ id: 1, method: 'shutdown' }) + frame({ method: 'exit' }))
    const { code } = await run.exited
    expect(code).toBe(1)
    const [initialize, shutdown] = replies(run.stdout())
    expect(initialize).toMatchObject({ id: 0, error: { message: REFUSED.message, data: { retry: false } } })
    expect(shutdown).toEqual({ jsonrpc: '2.0', id: 1, result: null })
    expect(run.stderr()).toBe(`${REFUSED.message}\n`)
  })

  it('exits on the exit notification while the input stays open, not only at end of input', async () => {
    const run = refusal(REFUSED, 60_000)
    const started = vi.getMockedSystemTime()!.getTime()
    run.input.write(frame({ method: 'exit' }))
    const { at, code } = await run.exited
    expect(at - started).toBe(0)
    expect(code).toBe(1)
  })

  it('exits at end of input', async () => {
    const run = refusal(REFUSED, 60_000)
    run.input.end()
    expect((await run.exited).code).toBe(1)
  })

  it('exits after the linger when the client sends nothing', async () => {
    const run = refusal(REFUSED, 50)
    let exited = false
    void run.exited.then(() => { exited = true })
    await vi.advanceTimersByTimeAsync(49)
    expect(exited).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await run.exited).code).toBe(1)
  })

}
function registerProtocolFrameCases() {
  it('reassembles a frame split across chunks', async () => {
    const run = refusal(REFUSED)
    const whole = frame({ id: 7, method: 'initialize', params: {} })
    run.input.write(whole.slice(0, 10))
    expect(run.stdout(), 'a partial header must not produce a response').toBe('')
    run.input.write(whole.slice(10) + frame({ method: 'exit' }))
    await run.exited
    expect(replies(run.stdout())[0]).toMatchObject({ id: 7, error: { message: REFUSED.message } })
  })

  it('answers a request that arrives before initialize, and skips a header block without Content-Length', async () => {
    const run = refusal(REFUSED)
    run.input.write('X-Junk: 1\r\n\r\n' + frame({ id: 3, method: 'textDocument/hover', params: {} }) + frame({ id: 4, method: 'initialize', params: {} }) + frame({ method: 'exit' }))
    await run.exited
    const [early, initialize] = replies(run.stdout())
    expect(early).toMatchObject({ id: 3, error: { code: -32002, message: REFUSED.message } })
    expect(initialize).toMatchObject({ id: 4, error: { message: REFUSED.message } })
  })

  it('refuses a usage error over the protocol with exit 2 (L4)', async () => {
    const run = refusal({ status: 'usage-error', message: 'wt-jdtls: unknown argument --bogus' })
    run.input.write(frame({ id: 0, method: 'initialize', params: {} }) + frame({ method: 'exit' }))
    expect((await run.exited).code).toBe(2)
    expect(replies(run.stdout())[0]).toMatchObject({ id: 0, error: { message: 'wt-jdtls: unknown argument --bogus' } })
  })

}
function registerProtocolSpawnCase() {
  it('refuses over the protocol when the planned command cannot be started (M1)', async () => {
    const child = new ChildProcess()
    processDouble.spawn.mockReturnValue(child)
    const run = refusal({ status: 'launch', command: '/fixture/wt-jdtls-no-such-python3', args: [], java: null })
    expect(processDouble.spawn.mock.calls).toEqual([['/fixture/wt-jdtls-no-such-python3', [], { stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: false }]])
    child.emit('error', new Error('spawn /fixture/wt-jdtls-no-such-python3 ENOENT'))
    run.input.write(frame({ id: 0, method: 'initialize', params: {} }) + frame({ method: 'exit' }))
    expect((await run.exited).code).toBe(1)
    expect(replies(run.stdout())[0]).toMatchObject({ id: 0, error: { message: expect.stringMatching(/^wt-jdtls: could not start .*wt-jdtls-no-such-python3: .*ENOENT/) } })
  })
}
function registerExactLingerBoundaries() {
  it.each([49, 50, 51])('observes the fifty-millisecond linger at %i', async milliseconds => {
    const run = refusal(REFUSED, 50)
    let code: number | undefined
    void run.exited.then(result => { code = result.code })
    await vi.advanceTimersByTimeAsync(milliseconds)
    expect(code).toBe(milliseconds < 50 ? undefined : 1)
    run.input.end(); await run.exited
  })
}
describe('the protocol refusal (L3)', () => {
  registerProtocolExitCases(); registerProtocolFrameCases(); registerProtocolSpawnCase(); registerExactLingerBoundaries()
})
