import { fixtureFs as fs, fixtureTmpdir } from './helpers/lot-memory-fs.js'
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = fs
import { EventEmitter } from 'node:events'
const os = { tmpdir: fixtureTmpdir }
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error The plugin's standalone executable has no declaration surface.
import type * as Verifier from '../../../../plugin/bin/wt-opencode-verify.mjs'
import { unitHost } from './helpers/unit-host.mjs'

let host: ReturnType<typeof unitHost>, verifier: typeof Verifier
const pending: (() => void)[] = [], timers = new Map<number, () => void>()
const process = { env: {} as NodeJS.ProcessEnv, platform: 'linux', execPath: '/fixture/node' }
let untrusted = false
const bwrapRefusal = 'untrusted bwrap at /fixture/bwrap'

async function runVerifier(options: object, dependencies: object) {
  const result = new Promise<{ code: number; output: string }>((resolve, reject) => {
    host.run('pendingVerifier.then(resolveVerifier, rejectVerifier)', {
      pendingVerifier: verifier.runVerifier(options, dependencies), resolveVerifier: resolve, rejectVerifier: reject,
    })
  })
  void result.catch(() => {})
  await drainVerifier()
  return result
}

async function drainVerifier() {
  for (let turn = 0; turn < 20; turn++) {
    host.run('')
    if (pending.length) pending.shift()!()
    else if (timers.size) { const callback = [...timers.values()][0]!; timers.clear(); callback() }
    await Promise.resolve()
  }
}

function sandboxPlan() {
  if (untrusted) throw new Error(bwrapRefusal)
  if (process.platform === 'linux' && process.env.WT_LANE_SANDBOX !== 'off') {
    const config = path.join(process.env.XDG_CONFIG_HOME!, 'opencode/opencode.json')
    if (fs.existsSync(config)) throw new Error('effective model is unresolvable with credential file references')
  }
  return { kind: 'none', line: `lane sandbox: none (bubblewrap sandbox is Linux-only; this host is ${process.platform})`,
    wrap: (bin: string, args: string[]) => [bin, args], dispose() {} }
}

function initializeHost(config: string) {
  host = unitHost({ nativeFs: fs, env: process.env })
  host.path = path; host.process.cwd = () => config
  Object.defineProperty(host.process, 'platform', { get: () => process.platform })
  const cache = (name: string, exports: object) => host.cache.set(path.join(ROOT, 'plugin/bin', name), { exports })
  cache('lib/node:process', { platform: 'linux' })
  cache('lib/host/admission.mjs', { boundedAdmission: () => { throw new Error('unexpected configured policy') }, formatAdmissionError: (error: Error) => error.message })
  cache('lib/host/admission-snapshot-copy.mjs', { copyBoundedSnapshot: () => { throw new Error('unexpected bounded snapshot') } })
  cache('lib/host/lane-sandbox.mjs', { resolveLaneSandbox: sandboxPlan, announceUnsandboxedLane() {}, announceDroppedBinds() {} })
  host.run('', { setTimeout: (callback: () => void) => { const id = timers.size + 1; timers.set(id, callback); return id }, clearTimeout: (id: number) => timers.delete(id) })
  verifier = host.load(ENTRY)
}

async function verifierCli(args: string[], env: NodeJS.ProcessEnv, denied = false) {
  Object.assign(process.env, env)
  host.process.argv = ['/node', ENTRY, ...args]
  host.spawn = (_bin: string, argv: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (argv[0] === '--version') return { status: 0, stdout: 'fixture-1', stderr: '' }
    if (argv[0] === '--pure') return { status: 0, stdout: '[{"name":"workflow-toolbox-allowed-sentinel"}]', stderr: '' }
    if (argv[0] === 'debug') return { status: 0, stdout: '[]', stderr: '' }
    if (argv[0] === 'providers') return { status: 0 }
    expect(argv[0]).toBe('run')
    if (env.WT_CALLS) writeFileSync(env.WT_CALLS, JSON.stringify(argv))
    if (env.WT_FENCE) writeFileSync(env.WT_FENCE, options.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS!)
    return childResult({ stdout: denied ? 'ungrounded verdict' : '{"part":{"type":"text","text":"VERDICT"}}\n', stderr: denied ? 'permission.external_directory auto-rejecting' : '' })
  }
  host.cache.delete(ENTRY); host.load(ENTRY)
  await drainVerifier()
  return { status: host.process.exitCode, stdout: host.stdout.join(''), stderr: host.stderr.join('') }
}
const configRoots: string[] = []
function credentialConfig(config: string) {
  const opencode = path.join(config, 'opencode')
  mkdirSync(opencode, { recursive: true })
  writeFileSync(path.join(opencode, 'opencode.json'), JSON.stringify({
    provider: { relay: { options: { apiKey: '{file:./fixture.key}' } } },
  }))
  writeFileSync(path.join(opencode, 'fixture.key'), 'fake-fixture-key')
}

beforeEach(() => {
  const config = mkdtempSync(path.join(os.tmpdir(), 'verifier-config-')); configRoots.push(config)
  const home = path.join(config, 'home')
  mkdirSync(home)
  process.env = { CLAUDE_CONFIG_DIR: config, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local', 'state') }
  process.platform = 'linux'; untrusted = false; pending.length = 0; timers.clear()
  initializeHost(config)
})
afterEach(() => {
  for (const root of configRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ROOT = path.join(__dirname, '..', '..', '..', '..')
const ENTRY = path.join(ROOT, 'plugin/bin/wt-opencode-verify.mjs')
{
  it('refuses the verifier before spawning its child when bwrap is untrusted inside a lane sandbox', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-refusal-'))
    const spawnFn = vi.fn(), providerAuthenticated = vi.fn(() => true)
    try {
      untrusted = true
      // Exercise real effective discovery with an explicit sandbox-plan adapter.
      const result = await runVerifier({ dir, id: 'refusal', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
        binary: 'opencode', skillFenceVerifier: () => ({ ok: true }), providerAuthenticated,
        readStdin: () => 'review', spawnFn,
      })
      expect(result.code).toBe(1)
      expect(result.output).toContain('Refused:')
      expect(result.output).toContain('untrusted bwrap')
      expect(result.output).toContain(bwrapRefusal)
      expect(spawnFn).not.toHaveBeenCalled()
      expect(providerAuthenticated).not.toHaveBeenCalled()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
}

function childResult({ stdout = '', stderr = '', code = 0, hangs = false }: { stdout?: string; stderr?: string; code?: number; hangs?: boolean }) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn(() => pending.push(() => child.emit('close', null, 'SIGKILL')))
  if (!hangs) {
    pending.push(() => {
      if (stdout) child.stdout.emit('data', stdout)
      if (stderr) child.stderr.emit('data', stderr)
      child.emit('close', code, null)
    })
  }
  return child
}

async function verifiesReadOnlyArguments() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const source = path.join(dir, 'task.md')
  const binDir = path.join(dir, 'bin')
  const work = path.join(dir, 'work'); mkdirSync(work) // --dir must not be an ancestor of HOME (H5)
  mkdirSync(path.join(dir, 'claude-config'))
  const calls = path.join(work, 'calls.json') // the fake writes here from inside the sandbox, so it must be under the writable worktree
  writeFileSync(source, 'review this')
  try {
    mkdirSync(binDir)
    writeFileSync(path.join(binDir, 'opencode'), `#!/usr/bin/env node\nconst fs=require('node:fs'); const args=process.argv.slice(2); if(args[0]==='--version') { console.log('fixture-1'); process.exit(0) }; if(args[0]==='--pure') { console.log('[{"name":"workflow-toolbox-allowed-sentinel"}]'); process.exit(0) }; if(args[0]==='debug' && args[1]==='skill') { console.log('[]'); process.exit(0) }; if(args[0]==='providers') process.exit(0); fs.writeFileSync(process.env.WT_CALLS, JSON.stringify(args)); fs.writeFileSync(process.env.WT_FENCE, process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS); process.stdout.write('{"part":{"type":"text","text":"VERDICT"}}\\n')\n`)
    writeFileSync(path.join(binDir, 'opencode.cmd'), '@node "%~dp0opencode" %*\r\n')
    chmodSync(path.join(binDir, 'opencode'), 0o755)
    const result = await verifierCli(['--dir', work, '--id', 'vote-123', '-m', 'openai/gpt-5.6-terra', '--fallback-model', 'openai/gpt-5.6-luna', '--variant', 'max', '--task-file', source], { PATH: binDir, WT_CALLS: calls, WT_FENCE: path.join(work, 'fence'), WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_CALLS,WT_FENCE', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'false' })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('VERDICT')
    expect(readFileSync(path.join(work, 'fence'), 'utf8')).toBe('true')
    const argv = JSON.parse(readFileSync(calls, 'utf8'))
    expect(argv.slice(0, -1)).toEqual(['run', 'Follow the instructions in the attached file and output ONLY what it asks for (e.g. the verdict JSON). Do not add commentary.', '--agent', 'plan', '--model', 'openai/gpt-5.6-terra', '--variant', 'max', '--dir', work, '--format', 'json', '-f'])
    expect(argv.at(-1).replaceAll('\\', '/')).toMatch(new RegExp(`^${work.replaceAll('\\', '/')}/\\.oc-verify-vote-123-\\d+\\.md$`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function refusesExternalDirectoryDenial() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const source = path.join(dir, 'task.md')
  const binDir = path.join(dir, 'bin')
  const work = path.join(dir, 'work'); mkdirSync(work) // --dir must not be an ancestor of HOME (H5)
  mkdirSync(path.join(dir, 'claude-config'))
  writeFileSync(source, 'review this')
  try {
    mkdirSync(binDir)
    writeFileSync(path.join(binDir, 'opencode'), `#!/usr/bin/env node\nconst args=process.argv.slice(2); if(args[0]==='--version') { console.log('fixture-1'); process.exit(0) }; if(args[0]==='--pure') { console.log('[{"name":"workflow-toolbox-allowed-sentinel"}]'); process.exit(0) }; if(args[0]==='debug' && args[1]==='skill') { console.log('[]'); process.exit(0) }; if(args[0]==='providers') process.exit(0); process.stdout.write('ungrounded verdict'); process.stderr.write('permission.external_directory auto-rejecting');\n`)
    writeFileSync(path.join(binDir, 'opencode.cmd'), '@node "%~dp0opencode" %*\r\n')
    chmodSync(path.join(binDir, 'opencode'), 0o755)
    const result = await verifierCli(['--dir', work, '--id', 'denied-read', '--task-file', source], { PATH: binDir }, true)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('OPENCODE_EXTERNAL_DIRECTORY: permission.external_directory auto-rejecting')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesStdinTaskCleanup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const spawnFn = vi.fn(() => childResult({ stdout: '{"part":{"type":"text","text":"VERDICT"}}\n' }))
  try {
    await expect(runVerifier({ dir, id: 'stdin', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review from stdin', spawnFn,
    })).resolves.toEqual({ code: 0, output: 'VERDICT' })
    const [, args, options] = spawnFn.mock.calls[0]! as unknown as [string, string[], { stdio: string[] }]
    expect(options.stdio[0]).toBe('ignore')
    expect(() => readFileSync(args.at(-1)!, 'utf8')).toThrow()
    expect(args.at(-1)).toMatch(/\.oc-verify-stdin-\d+\.md$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesDiscoverySpawnIdentity() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-identity-'))
  const spawnFn = vi.fn(() => childResult({ stdout: '{"part":{"type":"text","text":"VERDICT"}}\n' }))
  let discoveryOptions: { cwd?: string, env?: NodeJS.ProcessEnv } | undefined
  const inherited = { CLAUDE_CONFIG_DIR: path.join(dir, 'config'), OPENCODE_TEST_MARKER: 'same', OPENCODE_CONFIG: '/unsafe.json' }
  mkdirSync(inherited.CLAUDE_CONFIG_DIR)
  try {
    await runVerifier({ dir, id: 'identity', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }),
      skillDiscoveryVerifier: (_bin: string, options: typeof discoveryOptions) => { discoveryOptions = options; return { ok: true } },
      readStdin: () => 'review', spawnFn, env: inherited,
    })
    const spawnOptions = (spawnFn.mock.calls[0] as unknown as [string, string[], { cwd?: string, env?: NodeJS.ProcessEnv }])[2]
    expect(spawnOptions.cwd).toBe(dir)
    expect(spawnOptions.env).toEqual({ ...discoveryOptions?.env, OPENCODE_CONFIG_CONTENT: '{"instructions":["CLAUDE.md"]}' })
    expect(spawnOptions.env).toMatchObject({ OPENCODE_TEST_MARKER: 'same', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true' })
    expect(spawnOptions.env).not.toHaveProperty('OPENCODE_CONFIG')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesSelectedProviderCredential() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-provider-'))
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'config'), OPENAI_API_KEY: 'openai-provider-key', GOOGLE_GENERATIVE_AI_API_KEY: 'google-provider-key', ANTHROPIC_API_KEY: 'absolute-exclusion' }
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  const common = {
    binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review', env,
  }
  try {
    const openaiSpawn = vi.fn(() => childResult({ stdout: '{"part":{"type":"text","text":"OPENAI"}}\n' }))
    await runVerifier({ dir, id: 'openai', stdin: true, taskFile: null, model: 'openai/gpt-5.6-terra', fallbackModel: null, variant: null }, { ...common, spawnFn: openaiSpawn })
    const openaiEnv = (openaiSpawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
    expect(openaiEnv).toMatchObject({ OPENAI_API_KEY: 'openai-provider-key' })
    expect(openaiEnv).not.toHaveProperty('GOOGLE_GENERATIVE_AI_API_KEY')
    expect(openaiEnv).not.toHaveProperty('ANTHROPIC_API_KEY')

    const anthropicSpawn = vi.fn(() => childResult({ stdout: '{"part":{"type":"text","text":"ANTHROPIC"}}\n' }))
    await runVerifier({ dir, id: 'anthropic', stdin: true, taskFile: null, model: 'anthropic/claude-sonnet-4-5', fallbackModel: null, variant: null }, { ...common, spawnFn: anthropicSpawn })
    const anthropicEnv = (anthropicSpawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
    expect(anthropicEnv).not.toHaveProperty('OPENAI_API_KEY')
    expect(anthropicEnv).not.toHaveProperty('ANTHROPIC_API_KEY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesGoogleFallbackCredential() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-google-'))
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'config'), OPENAI_API_KEY: 'openai-provider-key', GOOGLE_GENERATIVE_AI_API_KEY: 'google-provider-key' }
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  const spawnFn = vi.fn()
  spawnFn.mockImplementationOnce(() => childResult({ stderr: '429 rate limit', code: 1 }))
  spawnFn.mockImplementationOnce(() => childResult({ stdout: '{"part":{"type":"text","text":"GOOGLE"}}\n' }))
  try {
    await runVerifier({ dir, id: 'google-fallback', stdin: true, taskFile: null, model: 'openai/gpt-5.6-sol', fallbackModel: 'google/gemini-2.5-pro', variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review', spawnFn, env,
    })
    const primaryEnv = (spawnFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
    const fallbackEnv = (spawnFn.mock.calls[1] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
    expect(primaryEnv).toMatchObject({ OPENAI_API_KEY: 'openai-provider-key' })
    expect(primaryEnv).not.toHaveProperty('GOOGLE_GENERATIVE_AI_API_KEY')
    expect(fallbackEnv).toMatchObject({ GOOGLE_GENERATIVE_AI_API_KEY: 'google-provider-key' })
    expect(fallbackEnv).not.toHaveProperty('OPENAI_API_KEY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesAzureCredentials() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-azure-'))
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'config'), OPENAI_API_KEY: 'unrelated-key', AZURE_API_KEY: 'azure-key', AZURE_RESOURCE_NAME: 'azure-resource' }
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  const spawnFn = vi.fn(() => childResult({ stdout: '{"part":{"type":"text","text":"AZURE"}}\n' }))
  try {
    await runVerifier({ dir, id: 'azure', stdin: true, taskFile: null, model: 'azure/gpt-5', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review', spawnFn, env,
    })
    const childEnv = (spawnFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
    expect(childEnv).toMatchObject({ AZURE_API_KEY: 'azure-key', AZURE_RESOURCE_NAME: 'azure-resource' })
    expect(childEnv).not.toHaveProperty('OPENAI_API_KEY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesDiscoveryProviderCredential() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-discovery-provider-'))
  mkdirSync(path.join(dir, 'config'))
  let discoveryEnv: NodeJS.ProcessEnv | undefined
  try {
    await runVerifier({ dir, id: 'discovery-provider', stdin: true, taskFile: null, model: 'openai/gpt-5.6-sol', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }),
      skillDiscoveryVerifier: (_bin: string, options: { env: NodeJS.ProcessEnv }) => { discoveryEnv = options.env; return { ok: true } },
      readStdin: () => 'review', spawnFn: () => childResult({ stdout: '{"part":{"type":"text","text":"OK"}}\n' }), env: { CLAUDE_CONFIG_DIR: path.join(dir, 'config'), OPENAI_API_KEY: 'openai-provider-key' },
    })
    expect(discoveryEnv).toMatchObject({ OPENAI_API_KEY: 'openai-provider-key' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesTimeoutCleanup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const child = childResult({ hangs: true })
  try {
    await expect(runVerifier({ dir, id: 'timeout', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review from stdin', spawnFn: () => child, timeoutSec: 0,
    })).resolves.toEqual({ code: 124, output: 'opencode exited 124' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verifiesFallbackVariant() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const spawnFn = vi.fn()
  spawnFn.mockImplementationOnce(() => childResult({ stderr: '429 rate limit', code: 1 }))
  spawnFn.mockImplementationOnce(() => childResult({ stdout: '{"part":{"type":"text","text":"FALLBACK"}}\n' }))
  try {
    await expect(runVerifier({ dir, id: 'retry', stdin: true, taskFile: null, model: 'primary', fallbackModel: 'fallback', variant: 'high' }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review from stdin', spawnFn,
    })).resolves.toEqual({ code: 0, output: 'FALLBACK' })
    expect(spawnFn).toHaveBeenCalledTimes(2)
    expect(spawnFn.mock.calls[1]![1]).toContain('--model')
    expect(spawnFn.mock.calls[1]![1]).toContain('fallback')
    expect(spawnFn.mock.calls[1]![1]).toContain('--variant')
    expect(spawnFn.mock.calls[1]![1]).toContain('high')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function refusesBareModelCredential() {
  credentialConfig(process.env.XDG_CONFIG_HOME!)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const spawnFn = vi.fn()
  try {
    await expect(runVerifier({ dir, id: 'bare-model', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review', spawnFn,
    })).rejects.toThrow('effective model is unresolvable with credential file references')
    expect(spawnFn).not.toHaveBeenCalled()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The refusal belongs to the sandbox's credential-withholding plan: an unsandboxed host withholds
// nothing, so there the run proceeds under a launch plan that names itself unsandboxed. The plan is
// read off the child (the stderr notice is printed once per process, so earlier tests may own it).
async function runsUnsandboxedBareModelCredential() {
  credentialConfig(process.env.XDG_CONFIG_HOME!)
   process.env.WT_LANE_SANDBOX = undefined
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-opencode-verify-'))
  const child = childResult({ stdout: '{"part":{"type":"text","text":"OK"}}\n' })
  const spawnFn = vi.fn<(bin: string, args: string[]) => typeof child>(() => child)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  try {
    await expect(runVerifier({ dir, id: 'bare-model-darwin', stdin: true, taskFile: null, model: 'primary', fallbackModel: null, variant: null }, {
      binary: 'opencode', providerAuthenticated: () => true, skillFenceVerifier: () => ({ ok: true }), skillDiscoveryVerifier: () => ({ ok: true }), readStdin: () => 'review', spawnFn,
    })).resolves.toEqual({ code: 0, output: 'OK' })
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(spawnFn.mock.calls[0]![0]).toBe('opencode')
    expect(spawnFn.mock.calls[0]![1]).toEqual(expect.arrayContaining(['--model', 'primary']))
    expect((child as unknown as { laneSandbox: { kind: string; line: string } }).laneSandbox).toMatchObject({
      kind: 'none', line: expect.stringContaining('lane sandbox: none (bubblewrap sandbox is Linux-only; this host is darwin)'),
    })
  } finally {
    Object.defineProperty(process, 'platform', platform)
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('wt-opencode-verify', () => {
  it('parses stable command arguments and builds the exact read-only opencode argv', verifiesReadOnlyArguments)
  it('refuses a successful run that denied an external-directory read', refusesExternalDirectoryDenial)
  it('owns copied stdin task cleanup and keeps the child stdin closed', verifiesStdinTaskCleanup)
  it('passes an equivalently rebuilt sanitized environment and the same cwd to discovery and spawn', verifiesDiscoverySpawnIdentity)
  it('passes only the selected provider credential to an external-model run', verifiesSelectedProviderCredential)
  it('passes the Google credential only for a selected Google model and fallback', verifiesGoogleFallbackCredential)
  it('passes only Azure credentials to an Azure verifier run', verifiesAzureCredentials)
  it('preserves the selected provider credential through effective discovery', verifiesDiscoveryProviderCredential)
  it('terminates a timed-out child and cleans up its task copy', verifiesTimeoutCleanup)
  it('retries one 429 with the fallback model and preserves the variant', verifiesFallbackVariant)
  // Only a sandboxed launch plans credential withholding; elsewhere the case below asserts the unsandboxed contract.
  it('refuses a bare model with a credential file reference before spawning', refusesBareModelCredential)
  it('runs a bare model with a credential file reference unsandboxed off Linux under a plan that says so', runsUnsandboxedBareModelCredential)
})
