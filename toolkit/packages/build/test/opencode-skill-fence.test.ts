import crypto from 'node:crypto'
import { lotMemoryFiles } from './helpers/lot10-memory-files.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unitHost } from './helpers/unit-host.mjs'
import { EventEmitter } from 'node:events'
// @ts-expect-error shared committed function adapter
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
// @ts-expect-error Standalone plugin helper has no declaration surface.
import type * as Environment from '../../../../plugin/bin/lib/external-model-env.mjs'
// @ts-expect-error Standalone plugin helper has no declaration surface.
import type * as Fence from '../../../../plugin/bin/lib/opencode-skill-fence.mjs'

let host: ReturnType<typeof unitHost>
const fs = lotMemoryFiles(fileURLToPath(new URL('../../../..', import.meta.url)))
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } = fs
const os = { tmpdir: () => '/fixture/tmp' }
let fence: typeof Fence, environment: typeof Environment
const opencodeChildEnv = (...args: unknown[]) => fence.opencodeChildEnv(...args)
const spawnOpencode = (...args: unknown[]) => fence.spawnOpencode(...args)
const verifyOpencodeSkillFence = (...args: unknown[]) => fence.verifyOpencodeSkillFence(...args)
const verifyEffectiveOpencodeSkillDiscovery = (...args: unknown[]) => fence.verifyEffectiveOpencodeSkillDiscovery(...args)
const effectiveSkillDiscoveryRefusal = (...args: unknown[]) => fence.effectiveSkillDiscoveryRefusal(...args)
const pruneOpencodeSkillFenceCache = (...args: unknown[]) => fence.pruneOpencodeSkillFenceCache(...args)
const externalModelEnv = (...args: unknown[]) => environment.externalModelEnv(...args)
const providerCredentialNames = (...args: unknown[]) => environment.providerCredentialNames(...args)

const FENCE_MODULE = new URL('../../../../plugin/bin/lib/opencode-skill-fence.mjs', import.meta.url).href
const FAKE_SERVICE_SECRET = ['other', 'service', 'secret'].join('-')
const FAKE_USERINFO = ['other', ['sec', 'ret'].join('')].join(':')
const FAKE_SPACED_PASSWORD = ['other', 'spaced'].join(' ')
const FAKE_NUMERIC_AUTH = ['123', '456'].join('')
const FAKE_AUTH_HEADER = ['Authorization', ['Bearer', FAKE_SERVICE_SECRET].join(' ')].join('=')
const FAKE_CREDENTIAL_URL = `https://${[FAKE_USERINFO, 'api.example'].join('@')}/v1`
const FAKE_SPACED_URL = `https://${[['u', FAKE_SPACED_PASSWORD].join(':'), 'example.test'].join('@')}/v1`
const FAKE_CHILD_CREDENTIALS = {
  session: ['session', 'credential'].join(' '),
  api: ['api', 'credential'].join(' '),
  auth: ['auth', 'credential'].join(' '),
  unknown: ['unknown', 'secret'].join(' '),
  provider: ['provider', 'credential'].join(' '),
  organization: ['organization', 'credential'].join(' '),
  locale: ['locale-shaped', 'credential'].join(' '),
  configured: ['configured', 'credential'].join(' '),
  explicit: ['explicit', 'provider', 'credential'].join(' '),
  excluded: ['absolute', 'exclusion'].join(' '),
  excludedApi: ['absolute', 'api', 'exclusion'].join(' '),
  excludedAuth: ['absolute', 'auth', 'exclusion'].join(' '),
}
const EXPECTED_CHILD_FENCE = {
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true',
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true',
  OPENCODE_CONFIG_CONTENT: '{"instructions":["CLAUDE.md"]}',
}
type FenceSpawn = (bin: string, args: string[], options: { env: Record<string, string> }) => { status: number }

const roots: string[] = []
const probeModes = new Map<string, 'honor' | 'ignore' | 'invisible-allow'>()
// Launcher mechanics are exercised with a fake opencode the lane sandbox cannot see (by design);
// the sandbox itself is locked in lane-sandbox.test.ts.
beforeEach(() => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fence-host-')); roots.push(root)
  host = unitHost({ nativeFs: fs, env: { HOME: root, XDG_STATE_HOME: root, WT_LANE_SANDBOX: 'off' } })
  host.path = path
  const cache = (name: string, exports: object) => host.cache.set(fileURLToPath(new URL(`../../../../plugin/bin/${name}`, import.meta.url)), { exports })
  host.process.platform = 'linux'
  cache('lib/node:process', { platform: 'linux' })
  cache('lib/host/lane-sandbox.mjs', { resolveLaneSandbox: () => ({ kind: 'none', wrap: (bin: string, args: string[]) => [bin, args], dispose() {} }), announceUnsandboxedLane() {}, announceDroppedBinds() {} })
  host.run('', { console, Atomics: { wait: () => { host.clock.value += 10 } } })
  host.spawn = capabilityProbe
  fence = host.load(FENCE_MODULE)
  environment = host.load(new URL('../../../../plugin/bin/lib/external-model-env.mjs', import.meta.url).href)
})
afterEach(() => { vi.restoreAllMocks(); probeModes.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function stub(mode: 'honor' | 'ignore' | 'invisible-allow') {
  // The probe receives the canonical path (macOS: /var is a link), so the fixture is keyed by it.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wt-skill-fence-'))); roots.push(root)
  const bin = path.join(root, 'opencode')
  const calls = path.join(root, 'calls')
  writeFileSync(bin, 'synthetic binary identity', { mode: 0o755 })
  probeModes.set(bin, mode)
  return { root, bin, calls, stateDir: path.join(root, 'state') }
}

function capabilityProbe(bin: string, args: string[], options: { encoding: string; env: NodeJS.ProcessEnv }) {
  expect(options.encoding).toBe('utf8')
  if (args[0] === '--version') return { status: 0, stdout: '1.2.3\n', stderr: '' }
  expect(args).toEqual(['--pure', 'debug', 'skill'])
  fs.appendFileSync(path.join(path.dirname(bin), 'calls'), 'probe\n')
  expect(options.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS).toBe('true')
  const mode = probeModes.get(bin)
  expect(mode).toBeDefined()
  return { status: 0, stdout: mode === 'ignore' ? '[{"name":"workflow-toolbox-fence-sentinel"}]'
    : mode === 'invisible-allow' ? '[]' : '[{"name":"workflow-toolbox-allowed-sentinel"}]', stderr: '' }
}

function registerInstructionFenceCases() {
  it.each([undefined, 'false', '', '0', 'true'])('forces the Claude prompt fence over inherited %s', (value) => {
    expect(opencodeChildEnv({ OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: value }).OPENCODE_DISABLE_CLAUDE_CODE_PROMPT).toBe('true')
  })

  it.each([
    {},
    { OPENCODE_CONFIG_CONTENT: '{"instructions":["other.md"]}' },
    { OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'false', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'false', OPENCODE_CONFIG_CONTENT: '' },
    { OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '0' },
  ])('enforces the instruction and skill fence over a caller env %j', (env) => {
    const spawnFn = vi.fn<FenceSpawn>(() => ({ status: 0 }))
    spawnOpencode(spawnFn, 'opencode', [], { env: { PATH: '/bin', ...env } })
    expect(spawnFn.mock.calls[0]?.[2]).toEqual({ env: { PATH: '/bin', ...EXPECTED_CHILD_FENCE } })
  })

  it.each([{}, undefined])('enforces the instruction and skill fence without an env option %j', (options) => {
    host.process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = 'false'
    host.process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = ''
    host.process.env.OPENCODE_CONFIG_CONTENT = '{"instructions":["other.md"]}'
    const spawnFn = vi.fn<FenceSpawn>(() => ({ status: 0 }))
    spawnOpencode(spawnFn, 'opencode', [], options)
    expect(spawnFn.mock.calls[0]?.[2]).toEqual({ env: { HOME: host.process.env.HOME, XDG_STATE_HOME: host.process.env.XDG_STATE_HOME, ...EXPECTED_CHILD_FENCE } })
  })

}

function registerChildEnvironmentCases() {
  it('forces true after an inherited false value', () => {
    expect(opencodeChildEnv({ OPENCODE_CONFIG: '/unsafe.json', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'false', KEEP: 'secret', PATH: '/bin', HOME: '/home/test' })).toEqual({
      HOME: '/home/test', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true', PATH: '/bin',
    })
    expect(opencodeChildEnv({ OPENCODE_CONFIG: '/unsafe.json' })).not.toHaveProperty('OPENCODE_CONFIG')
  })

  it('keeps credentials and unknown exported secrets out of a real child environment', () => {
    const home = '/home/test'
    const childEnv = opencodeChildEnv({
      PATH: '/fixture/bin',
      HOME: home,
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_CHILD_CREDENTIALS.session,
      ANTHROPIC_API_KEY: FAKE_CHILD_CREDENTIALS.api,
      ANTHROPIC_AUTH_TOKEN: FAKE_CHILD_CREDENTIALS.auth,
      COMPANY_VAULT_SECRET: FAKE_CHILD_CREDENTIALS.unknown,
      OPENCODE_API_KEY: FAKE_CHILD_CREDENTIALS.provider,
      OPENAI_ORG_TOKEN: FAKE_CHILD_CREDENTIALS.organization,
      LC_SECRET: FAKE_CHILD_CREDENTIALS.locale,
      SSH_AUTH_SOCK: '/tmp/owner-agent.sock',
    })
    const result = { stdout: JSON.stringify(childEnv) }
    expect(childEnv).toMatchObject({ PATH: '/fixture/bin', HOME: home, OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true' })
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.session)
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.api)
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.auth)
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.unknown)
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.organization)
    expect(result.stdout).not.toContain(FAKE_CHILD_CREDENTIALS.locale)
    expect(result.stdout).not.toContain('owner-agent.sock')
  })

}

function registerExplicitEnvironmentCases() {
  it('allows an explicitly named lane variable without opening a prefix wildcard', () => {
    expect(opencodeChildEnv({ PATH: '/bin', LANE_DATABASE_URL: 'needed', LANE_OTHER_SECRET: 'blocked' }, ['LANE_DATABASE_URL'])).toEqual({
      LANE_DATABASE_URL: 'needed', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true', PATH: '/bin',
    })
    expect(opencodeChildEnv({ PATH: '/bin', WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_LANE_DATABASE_URL', WT_LANE_DATABASE_URL: 'needed' })).toEqual({
      WT_LANE_DATABASE_URL: 'needed', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true', PATH: '/bin', WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_LANE_DATABASE_URL',
    })
  })

  it('reserves credential-shaped extras for explicit code call sites', () => {
    const env = {
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'GITHUB_TOKEN,NODE_OPTIONS,WT_SAFE_MARKER',
      GITHUB_TOKEN: FAKE_CHILD_CREDENTIALS.configured,
      NODE_OPTIONS: '--require /tmp/hook.cjs',
      WT_SAFE_MARKER: 'configured safe value',
      OPENAI_API_KEY: FAKE_CHILD_CREDENTIALS.explicit,
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_CHILD_CREDENTIALS.excluded,
      ANTHROPIC_API_KEY: FAKE_CHILD_CREDENTIALS.excludedApi,
      ANTHROPIC_AUTH_TOKEN: FAKE_CHILD_CREDENTIALS.excludedAuth,
    }
    expect(externalModelEnv(env)).toEqual({ WT_SAFE_MARKER: 'configured safe value', WT_EXTERNAL_MODEL_ENV_ALLOW: 'GITHUB_TOKEN,NODE_OPTIONS,WT_SAFE_MARKER' })
    expect(externalModelEnv(env, ['OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])).toEqual({
      OPENAI_API_KEY: FAKE_CHILD_CREDENTIALS.explicit, WT_SAFE_MARKER: 'configured safe value', WT_EXTERNAL_MODEL_ENV_ALLOW: 'GITHUB_TOKEN,NODE_OPTIONS,WT_SAFE_MARKER',
    })
  })

}

function registerConfigurationEnvironmentCases() {
  it('does not let configured extras carry credentials into the child', () => {
    const env = {
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'MYSQL_PWD,GIT_CONFIG_PARAMETERS',
      MYSQL_PWD: ['owner', 'password'].join('-'),
      GIT_CONFIG_PARAMETERS: `'http.extraheader'='${['Authorization', ['Bearer', ['owner', 'token'].join('-')].join(' ')].join(': ')}'`,
    }
    expect(externalModelEnv(env)).toEqual({ WT_EXTERNAL_MODEL_ENV_ALLOW: 'MYSQL_PWD,GIT_CONFIG_PARAMETERS' })
  })

  it('drops inherited configuration channels that can embed unrelated credentials', () => {
    const env = {
      PATH: '/bin',
      OPENCODE_CONFIG: '/owner/opencode.json',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { headers: { Authorization: ['Bearer', FAKE_SERVICE_SECRET].join(' ') } } }),
      OPENCODE_CONFIG_DIR: '/owner/opencode',
      CODEX_HOME: '/owner/codex',
    }
    let observed: Record<string, string> | undefined
    spawnOpencode((_bin: string, _args: string[], options: { env: Record<string, string> }) => { observed = options.env }, 'opencode', [], { env })
    expect(observed).toEqual({ PATH: '/bin', ...EXPECTED_CHILD_FENCE })
    expect(observed?.OPENCODE_CONFIG_CONTENT).not.toBe(env.OPENCODE_CONFIG_CONTENT)
  })

}

function registerCredentialValueCases() {
  it('drops credential-bearing values through the real launcher path', checkCredentialValues)
}

function checkCredentialValues() {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const cases = [
    {
      env: {
        OPENAI_API_KEY: 'selected',
        GOOGLE_GENERATIVE_AI_API_KEY: 'unrelated',
        OPENAI_BASE_URL: FAKE_CREDENTIAL_URL,
      },
      expected: { OPENAI_API_KEY: 'selected' },
    },
    {
      env: {
        OPENAI_API_KEY: 'selected',
        WT_EXTERNAL_MODEL_ENV_ALLOW: 'OTEL_EXPORTER_OTLP_HEADERS',
        OTEL_EXPORTER_OTLP_HEADERS: FAKE_AUTH_HEADER,
      },
      expected: { OPENAI_API_KEY: 'selected', WT_EXTERNAL_MODEL_ENV_ALLOW: 'OTEL_EXPORTER_OTLP_HEADERS' },
    },
    // Review round 2: a numeric Authorization value and a userinfo holding a space reached the child.
    {
      env: { OPENAI_API_KEY: 'selected', CODEX_EXTRA: ['Authorization', FAKE_NUMERIC_AUTH].join(': ') },
      expected: { OPENAI_API_KEY: 'selected' },
    },
    {
      env: { OPENAI_API_KEY: 'selected', OPENAI_BASE_URL: FAKE_SPACED_URL },
      expected: { OPENAI_API_KEY: 'selected' },
    },
  ]

  for (const { env, expected } of cases) {
    let observed: Record<string, string> | undefined
    spawnOpencode((_bin: string, _args: string[], options: { env: Record<string, string> }) => { observed = options.env }, 'opencode', [], { env }, 'linux', ['OPENAI_API_KEY'])
    expect(observed).toEqual({ ...expected, ...EXPECTED_CHILD_FENCE })
  }
  expect(error).toHaveBeenCalledWith(expect.stringContaining('OTEL_EXPORTER_OTLP_HEADERS'))
  const printed = error.mock.calls.map((call) => String(call[0])).join('\n')
  expect(printed).not.toContain(FAKE_SERVICE_SECRET)
  expect(printed).not.toContain(FAKE_USERINFO)
  expect(printed).not.toContain(FAKE_NUMERIC_AUTH)
  expect(printed).not.toContain(FAKE_SPACED_PASSWORD)
}

function registerProviderEnvironmentCases() {
  it('admits a configured harmless variable without admitting credentials or execution hooks', () => {
    expect(externalModelEnv({
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'EDITOR,GITHUB_TOKEN,NODE_OPTIONS',
      EDITOR: 'vi',
      GITHUB_TOKEN: 'credential',
      NODE_OPTIONS: '--require /tmp/hook.cjs',
    })).toEqual({ EDITOR: 'vi', WT_EXTERNAL_MODEL_ENV_ALLOW: 'EDITOR,GITHUB_TOKEN,NODE_OPTIONS' })
  })

  it('selects provider credentials from one shared model rule', () => {
    expect(providerCredentialNames('openai/gpt-5.6-sol')).toEqual(['OPENAI_API_KEY'])
    expect(providerCredentialNames('google/gemini-2.5-pro')).toEqual(['GOOGLE_GENERATIVE_AI_API_KEY'])
    expect(providerCredentialNames('anthropic/claude-sonnet-4-5')).toEqual([])
  })

  it('derives an Azure provider environment from OpenCode definitions', () => {
    expect(providerCredentialNames('azure/gpt-5', { definitions: { azure: { env: ['AZURE_RESOURCE_NAME', 'AZURE_API_KEY'] } } })).toEqual([
      'AZURE_RESOURCE_NAME', 'AZURE_API_KEY',
    ])
  })

  it('never lets an OpenCode definition authorize a credential the known map assigns to a different provider', () => {
    expect(providerCredentialNames('azure/gpt-5', { definitions: { azure: { env: ['OPENAI_API_KEY'] } } })).toEqual([])
    expect(externalModelEnv({ PATH: '/bin', OPENAI_API_KEY: 'O' }, providerCredentialNames('azure/gpt-5', { definitions: { azure: { env: ['OPENAI_API_KEY'] } } }))).toEqual({ PATH: '/bin' })
  })

  it('strips a deny-listed credential from an OpenCode definition regardless of its letter case', () => {
    expect(providerCredentialNames('azure/gpt-5', {
      definitions: { azure: { env: ['anthropic_api_key', 'claude_code_oauth_token', 'anthropic_auth_token', 'AZURE_API_KEY'] } },
    })).toEqual(['AZURE_API_KEY'])
  })

  it('logs and uses the documented convention when provider definitions are unavailable', () => {
    const warnings: string[] = []
    expect(providerCredentialNames('azure/gpt-5', { definitions: null, warn: (message: string) => warnings.push(message) })).toEqual([
      'AZURE_API_KEY', 'AZURE_RESOURCE_NAME',
    ])
    expect(warnings).toEqual([expect.stringContaining('using fallback environment names AZURE_API_KEY, AZURE_RESOURCE_NAME')])
  })

}

function registerExecutionEnvironmentCases() {
  it('does not let a configured execution hook mint an excluded credential', () => {
    const env = externalModelEnv({
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'NODE_OPTIONS',
      NODE_OPTIONS: ['--import=data:text/javascript,process.env.CLAUDE_CODE_OAUTH_TOKEN', ['%22', 'synthetic', '%22'].join('')].join('='),
    })
    expect(env).not.toHaveProperty('NODE_OPTIONS')
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
  })

  it('treats configured credential-file selectors as credentials', () => {
    expect(externalModelEnv({
      WT_EXTERNAL_MODEL_ENV_ALLOW: 'AWS_CONFIG_FILE',
      AWS_CONFIG_FILE: '/owner/aws.conf',
    })).toEqual({ WT_EXTERNAL_MODEL_ENV_ALLOW: 'AWS_CONFIG_FILE' })
  })

  it('removes inherited OpenCode config case-insensitively on Windows', () => {
    expect(opencodeChildEnv({ PATH: 'C:\\bin', appdata: 'C:\\appdata', opencode_config: 'C:\\owner\\injected.json' }, [], 'win32')).toEqual({
      PATH: 'C:\\bin', appdata: 'C:\\appdata', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true',
    })
  })

}

function registerEnvironmentRebuildCases() {
  it('rebuilds an already-filtered environment after it is mutated', () => {
    const filtered = externalModelEnv({ PATH: '/bin' })
    filtered.CLAUDE_CODE_OAUTH_TOKEN = ['late', 'credential'].join(' ')
    let observed: Record<string, string> | undefined
    spawnOpencode((_bin: string, _args: string[], options: { env: Record<string, string> }) => { observed = options.env }, 'opencode', [], { env: filtered })
    expect(observed).toEqual({ PATH: '/bin', ...EXPECTED_CHILD_FENCE })
  })

  it('matches canonical environment names case-insensitively only on Windows', () => {
    const env = { Path: 'one', pAtH: 'two', AppData: 'three', OPENCODE_CONFIG_DIR: 'four', lc_messages: 'five' }
    expect(externalModelEnv(env, [], 'win32')).toEqual({ Path: 'one', pAtH: 'two', AppData: 'three', lc_messages: 'five' })
    expect(externalModelEnv(env, [], 'linux')).toEqual({ Path: 'one' })
  })

  it('admits only non-credential POSIX locale names through the LC prefix', () => {
    expect(externalModelEnv({ LC_ALL: 'one', LC_CTYPE: 'two', LC_CUSTOM: 'three', LC_123: 'four', LC_SECRET: 'five' })).toEqual({
      LC_ALL: 'one', LC_CTYPE: 'two', LC_CUSTOM: 'three',
    })
  })

  it('uses uncached effective discovery with the exact cwd, environment, and non-pure flags', () => {
    const calls: unknown[][] = []
    const spawnSyncFn = (...args: unknown[]) => {
      calls.push(args)
      return { status: 0, stdout: '[{"name":"allowed","location":"/allowed/SKILL.md"}]', stderr: '' }
    }
    const env = { OPENCODE_TEST_MARKER: 'same', OPENAI_API_KEY: ['selected', 'key'].join('-') }
    expect(verifyEffectiveOpencodeSkillDiscovery('/bin/opencode', { cwd: '/lane', env, spawnSyncFn, extraNames: ['OPENAI_API_KEY'] })).toMatchObject({ ok: true })
    expect(verifyEffectiveOpencodeSkillDiscovery('/bin/opencode', { cwd: '/lane', env, spawnSyncFn, extraNames: ['OPENAI_API_KEY'] })).toMatchObject({ ok: true })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.[1]).toEqual(['debug', 'skill'])
    expect(calls[0]?.[2]).toMatchObject({ cwd: '/lane', env })
  })

}

function registerRefusedDiscoveryCases() {
  it('refuses every discovered single-writer name with its reported location', () => {
    const stdout = JSON.stringify([
      { name: 'save-memory', location: '/one/SKILL.md' },
      { name: 'planka-tracking', location: '/two/SKILL.md' },
    ])
    const result = verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 0, stdout, stderr: '' }) })
    expect(result).toMatchObject({ ok: false, refused: expect.arrayContaining([expect.objectContaining({ name: 'save-memory', location: '/one/SKILL.md' })]) })
    expect(effectiveSkillDiscoveryRefusal(result)).toBe('wt-lane: Refused: effective OpenCode skill discovery found save-memory at /one/SKILL.md, planka-tracking at /two/SKILL.md; refusing to launch.')
  })

  it.each(['Save-Memory', 'save_memory', 'SAVE-MEMORY'])('refuses the OpenCode-visible %s identity variant', (name) => {
    const stdout = JSON.stringify([{ name, location: `/lane/${name}/SKILL.md` }])
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 0, stdout, stderr: '' }) })).toMatchObject({
      ok: false,
      refused: [{ name }],
    })
  })

  it('fails closed when effective discovery fails or returns invalid JSON', () => {
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 1, stdout: '', stderr: 'bad' }) })).toMatchObject({ ok: false, reason: expect.stringContaining('failed') })
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 0, stdout: 'nope', stderr: '' }) })).toMatchObject({ ok: false, reason: expect.stringContaining('invalid JSON') })
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 0, stdout: '{}', stderr: '' }) })).toMatchObject({ ok: false, reason: expect.stringContaining('unexpected shape') })
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => { throw 'string failure' } })).toMatchObject({ ok: false, reason: expect.stringContaining('string failure') })
    expect(verifyEffectiveOpencodeSkillDiscovery('opencode', { cwd: '/lane', env: {}, spawnSyncFn: () => ({ status: 0, stdout: '[{"name":"save-memory"}]', stderr: '' }) })).toMatchObject({ ok: false, refused: [{ name: 'save-memory', location: '<unknown location>' }] })
  })

  it('keeps the missing-binary discovery refusal legible', () => {
    const missing = Object.assign(new Error('spawnSync opencode ENOENT'), { code: 'ENOENT' })
    const result = verifyEffectiveOpencodeSkillDiscovery('opencode', {
      cwd: '/lane', env: {}, spawnSyncFn: () => ({ error: missing, status: null, stdout: '', stderr: '' }),
    })

    expect(effectiveSkillDiscoveryRefusal(result)).toBe('wt-lane: Refused: effective OpenCode skill discovery failed (spawnSync opencode ENOENT); refusing to launch.')
  })

}

function registerBinaryDiscoveryCases() {
  it('does not report a verified fence when bare-binary discovery itself fails', () => {
    const f = stub('honor')
    const discoveryError = Object.assign(new Error('simulated lookup I/O failure'), { code: 'EIO' })
    const result = verifyOpencodeSkillFence('opencode', {
      env: { PATH: f.root },
      stateDir: f.stateDir,
      platform: 'linux',
      accessSyncFn: () => { throw discoveryError },
      statSyncFn: () => { throw discoveryError },
    })

    expect(result).toMatchObject({ ok: false, allowOk: false, unavailable: true, reason: expect.stringContaining('simulated lookup I/O failure') })
  })

  it('keeps an exhaustive bare-binary miss distinct from unavailable discovery', () => {
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' })
    expect(verifyOpencodeSkillFence('opencode', {
      env: { PATH: '/nowhere' },
      accessSyncFn: () => { throw missing },
    })).toMatchObject({ ok: true, allowOk: true, missing: true })
  })

  it('splits a Windows-shaped PATH with the caller platform and reports a clean miss', () => {
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' })
    const result = verifyOpencodeSkillFence('opencode', {
      env: { PATH: 'C:\\a;C:\\b', PATHEXT: '.CMD' },
      platform: 'win32',
      statSyncFn: () => { throw missing },
    })

    expect(result).toMatchObject({ ok: true, allowOk: true, missing: true })
    expect(result).not.toHaveProperty('reason')
  })

}

function registerWindowsCommandCases() {
  it('quotes and cmd-spawns a resolved Windows command shim', () => {
    const f = stub('honor')
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' })
    const binary = 'C:\\Program Files\\nodejs\\opencode.CMD'
    let versionCommand = ''
    spawnOpencode((_command: string, args: string[]) => { versionCommand = args[3]! }, binary, ['--version'], undefined, 'win32')
    const spawnSyncFn = (command: string, args: string[], options: Record<string, unknown>) => {
      expect(command).toBe('cmd.exe')
      expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
      expect(args[3]).toContain('C:\\Program^ Files\\nodejs\\opencode.CMD ')
      expect(args[3]).toMatch(/^".*"$/)
      expect(options).toMatchObject({ windowsVerbatimArguments: true })
      expect(options).not.toHaveProperty('shell')
      return args[3] === versionCommand
        ? { status: 0, stdout: '1.2.3\n', stderr: '' }
        : { status: 0, stdout: '[{"name":"workflow-toolbox-allowed-sentinel"}]', stderr: '' }
    }
    const result = verifyOpencodeSkillFence('opencode', {
      env: { PATH: 'C:\\Program Files\\nodejs;C:\\other', PATHEXT: '.CMD' },
      stateDir: f.stateDir,
      platform: 'win32',
      statSyncFn: (candidate: string) => {
        if (candidate !== binary) throw missing
        return { isFile: () => true }
      },
      realpathSyncFn: (candidate: string) => candidate,
      spawnSyncFn,
    })

    expect(result, result.reason).toMatchObject({ ok: true, allowOk: true, binary })
  })

}

function registerWindowsProcessorCases() {
  it('uses the configured Windows command processor for a zero-argument shim', () => {
    const previous = host.process.env.ComSpec
    host.process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe'
    try {
      const spawnSyncFn = (command: string, args: string[], options: Record<string, unknown>) => {
        expect(command).toBe('C:\\Windows\\System32\\cmd.exe')
        expect(args).toEqual(['/d', '/s', '/c', '"C:\\tools\\opencode.cmd"'])
        expect(options).toMatchObject({ windowsVerbatimArguments: true, env: expect.any(Object) })
        return { status: 0 }
      }

      expect(spawnOpencode(spawnSyncFn, 'C:\\tools\\opencode.cmd', [], undefined, 'win32')).toEqual({ status: 0 })
    } finally {
      if (previous === undefined) delete host.process.env.ComSpec
      else host.process.env.ComSpec = previous
    }
  })

}

function registerEnvelopeOutputCases() {
  it('keeps the envelope detached only where process-group signaling preserves piped output', async () => {
    for (const platform of ['linux', 'win32']) await checkEnvelopeSpawn(platform)
  })

}

function checkEnvelopeSpawn(platform: string) {
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() })
  const launch = vi.fn<(...args: unknown[]) => typeof child>(() => child), reap = vi.fn<(pid: number) => null>(() => null)
  const fsDouble = { writeFileSync: vi.fn(), appendFileSync: vi.fn() }
  const { runOnceAsync, reapGroup } = sourceFunctions(new URL('../../../../plugin/bin/wt-opencode-envelope.mjs', import.meta.url).href,
    ['taskRunArgs', 'taskCompletion', 'reapGroup', 'runOnceAsync'], {
      process: { platform }, Date: { now: () => 1000 }, fs: fsDouble,
      uniqueStreamFile: () => '/fixture/stream', spawn: () => {}, spawnOpencode: launch,
      taskTimer: () => 1, clearTimeout: () => {}, reapProcessFamily: reap,
    })
  const completion = runOnceAsync({ bin: 'opencode', dir: '/lane', model: 'provider/model', timeoutSec: 5 })
  expect(launch.mock.calls[0]?.[3]).toEqual({ cwd: '/lane', stdio: ['ignore', 'pipe', 'pipe'], ...(platform === 'win32' ? {} : { detached: true }), env: undefined })
  child.stdout.emit('data', 'answer'); child.emit('close', 0)
  expect(reap).toHaveBeenCalledWith(4242)
  expect(reapGroup(4243)).toBeNull(); expect(reap).toHaveBeenCalledWith(4243)
  return completion
}

function registerWindowsExecutableCases() {
  it('resolves a bare Windows executable through Path and PATHEXT', () => {
    const f = stub('honor')
    const calls: string[] = []
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' })
    const binary = 'C:\\tools\\opencode.EXE'
    const spawnSyncFn = (command: string, args: string[]) => {
      expect(command).toBe(binary)
      return args[0] === '--version'
        ? { status: 0, stdout: '1.2.3\n', stderr: '' }
        : { status: 0, stdout: '[{"name":"workflow-toolbox-allowed-sentinel"}]', stderr: '' }
    }
    const result = verifyOpencodeSkillFence('opencode', {
      env: { Path: 'C:\\tools', PATHEXT: '.EXE;.CMD' },
      stateDir: f.stateDir,
      platform: 'win32',
      statSyncFn: (candidate: string) => {
        calls.push(candidate)
        if (candidate !== binary) throw missing
        return { isFile: () => true }
      },
      realpathSyncFn: (candidate: string) => candidate,
      spawnSyncFn,
    })

    expect(calls).toEqual([binary])
    expect(result).toMatchObject({ ok: true, allowOk: true, binary })
  })

}

function registerCapabilityCacheCases() {
  it('refuses a binary that still lists the synthetic Claude skill', () => {
    const f = stub('ignore')
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: false, reason: expect.stringContaining('still listed') })
  })

  it('accepts an honoring binary and skips the probe on a cache hit', () => {
    const f = stub('honor')
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: false })
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: true })
    expect(readFileSync(f.calls, 'utf8').trim().split('\n')).toEqual(['probe'])
  })

  it('refuses a binary that cannot expose the materialised allowed skill', () => {
    const f = stub('invisible-allow')
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, allowOk: false, allowReason: expect.stringContaining('allow-list half') })
  })

  it('does not treat a pre-allow-list cache entry as a hit', () => {
    const f = stub('honor')
    const oldKey = crypto.createHash('sha256').update(`${realpathSync(f.bin)}\0${'1.2.3'}\0opencode-config-skills-paths\0allow-list-v1`).digest('hex')
    // The legacy entry is deliberately stored under the old contract key.
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: false })
    for (const name of readdirSync(f.stateDir)) if (/^[a-f0-9]{64}\.json$/.test(name)) rmSync(path.join(f.stateDir, name))
    writeFileSync(path.join(f.stateDir, oldKey + '.json'), JSON.stringify({ ok: true, binary: realpathSync(f.bin), version: '1.2.3' }))
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, allowOk: true, cached: false })
  })

}

function registerCachePruningCases() {
  it('retains only the newest 64 capability results when writing a cache miss', () => {
    const f = stub('honor')
    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: false })
    const currentKey = crypto.createHash('sha256').update(`${realpathSync(f.bin)}\0${'1.2.3'}\0opencode-config-skills-paths\0allow-list-v2-two-half`).digest('hex')
    rmSync(path.join(f.stateDir, currentKey + '.json'))
    for (let index = 0; index < 80; index += 1) {
      const file = path.join(f.stateDir, `${index.toString(16).padStart(64, '0')}.json`)
      writeFileSync(file, '{}')
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, index))
      utimesSync(file, timestamp, timestamp)
    }
    writeFileSync(path.join(f.stateDir, 'keep.txt'), 'not a fence cache entry')

    expect(verifyOpencodeSkillFence(f.bin, { stateDir: f.stateDir })).toMatchObject({ ok: true, cached: false })

    const cacheFiles = readdirSync(f.stateDir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    expect(cacheFiles).toHaveLength(64)
    expect(cacheFiles).not.toContain(`${'0'.repeat(64)}.json`)
    expect(cacheFiles).toContain(`${(79).toString(16).padStart(64, '0')}.json`)
    expect(readFileSync(path.join(f.stateDir, 'keep.txt'), 'utf8')).toBe('not a fence cache entry')
  })

}

function registerUnmarkedCacheCases() {
  it('refuses to prune an unmarked directory and leaves an unrelated lock tree intact', () => {
    const f = stub('honor')
    const nested = path.join(f.stateDir, '.retention.lock', 'unrelated', 'data')
    mkdirSync(path.dirname(nested), { recursive: true })
    writeFileSync(nested, 'keep')

    expect(() => pruneOpencodeSkillFenceCache({ stateDir: f.stateDir })).toThrow(/refusing unowned/)
    expect(readFileSync(nested, 'utf8')).toBe('keep')
  })
}

describe('OpenCode Claude-skill fence', () => {
  registerInstructionFenceCases()
  registerChildEnvironmentCases()
  registerExplicitEnvironmentCases()
  registerConfigurationEnvironmentCases()
  registerCredentialValueCases()
  registerProviderEnvironmentCases()
  registerExecutionEnvironmentCases()
  registerEnvironmentRebuildCases()
  registerRefusedDiscoveryCases()
  registerBinaryDiscoveryCases()
  registerWindowsCommandCases()
  registerWindowsProcessorCases()
  registerEnvelopeOutputCases()
  registerWindowsExecutableCases()
  registerCapabilityCacheCases()
  registerCachePruningCases()
  registerUnmarkedCacheCases()
})

// The Windows task-tree kill moved behind the host adapter: the envelope reaps through it, and the
// adapter's real invocation runs taskkill from System32 with /T, forced on the reap path.
describe('OpenCode envelope reap on Windows', () => {
  it('runs taskkill from System32 as a tree kill in the adapter', () => {
    const calls: unknown[][] = []
    const { realInvocation } = sourceFunctions(new URL('../../../../plugin/bin/lib/host/adapter.mjs', import.meta.url).href, ['realInvocation'], {
      join: path.win32.join, process: { env: { SystemRoot: 'C:\\Windows' } },
      spawnSync: (...args: unknown[]) => { calls.push(args); return { status: 0 } },
    })
    expect(realInvocation().killTree(4242, true)).toEqual({ status: 'ended', kind: 'process_tree' })
    expect(calls).toEqual([['C:\\Windows\\System32\\taskkill.exe', ['/PID', '4242', '/T', '/F'], { encoding: 'utf8', windowsHide: true }]])
  })

  it('reaps a Windows envelope child as a forced task tree through the host adapter', async () => {
    // @ts-expect-error runtime .mjs helper
    const { createHostAdapter } = await import('../../../../plugin/bin/lib/host/adapter.mjs')
    // @ts-expect-error runtime .mjs helper
    const { reapProcessFamily } = await import('../../../../plugin/bin/lib/host/process-signal-boundary.mjs')
    const killTree = vi.fn(() => ({ status: 'ended', kind: 'process_tree' }))
    const host = createHostAdapter({ platform: 'win32', invoke: { killTree } })
    expect(reapProcessFamily(4242, host)).toBeNull()
    expect(killTree).toHaveBeenCalledWith(4242, true)
  })
})
