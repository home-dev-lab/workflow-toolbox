import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Standalone plugin helpers have no declaration surface.
import { describeWorkflowToolboxOptions, findOrphanedPluginConfigs, resolveWorkflowToolboxOption } from '../../../../plugin/bin/lib/plugin-options.mjs'
// @ts-expect-error Standalone plugin helpers have no declaration surface.
import { resolveExecutorProfile, resolvePilotModels } from '../../../../plugin/bin/lib/pilot-model-config.mjs'
// @ts-expect-error Standalone plugin helpers have no declaration surface.
import { DEFAULT_LANE_MODELS, laneModelRefusal, resolveLaneModelAllowlist } from '../../../../plugin/bin/lib/lane-model-allowlist.mjs'
// @ts-expect-error Standalone plugin helpers have no declaration surface.
import * as EXECUTOR_DEFAULTS_MODULE from '../../../../plugin/bin/lib/executor-defaults.mjs'
import manifest from '../../../../plugin/.claude-plugin/plugin.json'

// Fake credentials are assembled at runtime so no literal userinfo or token value sits in source.
const FAKE_USER = ['fake', 'user'].join('-')
const FAKE_PW = ['fake', 'pw'].join('-')
const FAKE_TOKEN_QUERY = ['to', 'ken'].join('') + '=' + ['fake', 'tok'].join('-')
const FAKE_URL_AUTHORITY = [[FAKE_USER, FAKE_PW].join(':'), 'example.test'].join('@')
const LOCAL_PLUGIN = ['workflow-toolbox', 'local'].join('@')
const SYNTHETIC_PLUGIN = ['workflow-toolbox', 'synthetic'].join('@')
const MARKET_PLUGIN = ['workflow-toolbox', 'market'].join('@')
const INSTALLED_PLUGIN = ['installed', 'market'].join('@')
const ORPHANED_PLUGIN = ['wt-what-is-running', 'inline'].join('@')
const roots: string[] = []
it('resolves the test-leftover wording from the single plugin default and user setting', () => {
  const f = fixture({})
  expect(resolveWorkflowToolboxOption('testLeftoverLabel', { env: f.env }).value).toBe(manifest.userConfig.testLeftoverLabel.default)
  writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ pluginConfigs: { [SYNTHETIC_PLUGIN]: { options: { testLeftoverLabel: 'reste de test' } } } }))
  expect(resolveWorkflowToolboxOption('testLeftoverLabel', { env: f.env })).toEqual({ value: 'reste de test', source: 'plugin option' })
})
it.each(['second_opinion', 'opencode_envelope', 'opencode_verify'])('displays the admission env-first precedence for %s', prefix => {
  const option = `${prefix}_admission`
  const envKey = `WT_${prefix.toUpperCase()}_ADMISSION`
  const f = fixture({ pluginConfigs: { [SYNTHETIC_PLUGIN]: { options: { [option]: '/plugin-policy.mjs' } } } })
  const env = { ...f.env, [envKey]: '' }
  expect(resolveWorkflowToolboxOption(option, { env })).toEqual({ value: '', source: 'env' })
  const rows = describeWorkflowToolboxOptions({ env, projectDir: f.project, manifest })
  expect(rows.find((row: { option: string }) => row.option === option)).toMatchObject({ effective: '', source: 'env' })
  expect(resolveWorkflowToolboxOption(option, { env: f.env })).toEqual({ value: '/plugin-policy.mjs', source: 'plugin option' })
})
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const cases = [
  { option: 'lane_skills', envKey: 'WT_LANE_SKILLS', optionValue: 'option-skill', envValue: 'env-skill', defaultValue: '' },
  { option: 'lane_models', envKey: 'WT_LANE_MODELS', optionValue: 'option/model', envValue: 'env/model', defaultValue: 'openai/gpt-5.6-luna,openai/gpt-5.6-terra,openai/gpt-5.6-sol,openai/gpt-6-luna,openai/gpt-6-sol,openai/gpt-6-astra,openai/gpt-6.3-astra,openai/gpt-6.1-sol' },
  { option: 'artifact_server', envKey: 'WT_ARTIFACT_SERVER', optionValue: false, envValue: '1', defaultValue: true },
  { option: 'artifact_server_roots', envKey: 'WT_ARTIFACT_SERVER_ROOTS', optionValue: 'option=/root', envValue: 'env=/root', defaultValue: null },
  { option: 'artifact_server_port', envKey: 'WT_ARTIFACT_SERVER_PORT', optionValue: 49123, envValue: '49124', defaultValue: null },
  { option: 'artifact_server_idle_grace_s', envKey: 'WT_ARTIFACT_SERVER_IDLE_GRACE_S', optionValue: 42, envValue: '43', defaultValue: 600 },
  { option: 'artifact_server_deny', envKey: 'WT_ARTIFACT_SERVER_DENY', optionValue: '*.option', envValue: '*.env', defaultValue: '' },
  { option: 'planka_mcp_url', envKey: 'WT_PLANKA_MCP_URL', optionValue: 'http://option:1/mcp', envValue: 'http://env:2/mcp', defaultValue: '' },
  { option: 'second_opinion_fable_max_pct', envKey: 'WT_SECOND_OPINION_FABLE_MAX_PCT', optionValue: 72, envValue: '73', defaultValue: 90 },
  { option: 'sdk_pilot_max_active', envKey: 'WT_SDK_PILOT_MAX_ACTIVE', optionValue: 4, envValue: '5', defaultValue: 3 },
  { option: 'release_branch', envKey: 'WT_RELEASE_BRANCH', optionValue: 'stable', envValue: 'release', defaultValue: '' },
  { option: 'adopt_refresh', envKey: 'WT_ADOPT_REFRESH', optionValue: 'notice-only', envValue: 'session', defaultValue: 'session' },
] as const

function fixture(settings?: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'wt-plugin-options-'))
  roots.push(root)
  const config = join(root, 'config')
  mkdirSync(config)
  if (settings !== undefined) writeFileSync(join(config, 'settings.json'), JSON.stringify(settings))
  const project = join(root, 'project')
  mkdirSync(join(project, '.claude'), { recursive: true })
  return { root, config, project, env: { CLAUDE_CONFIG_DIR: config, HOME: root } as NodeJS.ProcessEnv }
}

describe('workflow-toolbox plugin option resolver: lane model defaults', () => {
  it('admits GPT-6.1 Sol through every default lane allow-list while refusing an unknown model', () => {
    const f = fixture({})
    const expectedModels = [...EXECUTOR_DEFAULTS_MODULE.DEFAULT_LANE_MODELS as string[]]
    expect(new Set(expectedModels).size).toBe(expectedModels.length)
    expect(DEFAULT_LANE_MODELS).toEqual(expectedModels)
    expect(resolveLaneModelAllowlist({ env: f.env })).toEqual(DEFAULT_LANE_MODELS)
    expect(resolveLaneModelAllowlist({ env: { ...f.env, WT_LANE_MODELS: '' } })).toEqual(DEFAULT_LANE_MODELS)
    expect(manifest.userConfig.lane_models.default.split(',')).toEqual(DEFAULT_LANE_MODELS)
    expect(laneModelRefusal('openai/gpt-6.1-sol', { env: f.env })).toBeNull()
    expect(laneModelRefusal('unknown/model', { env: f.env })).toContain('is not in the lane model allow-list')
  })

  it('spells out the default lane model allow-list in exactly one plugin source file', () => {
    // Values alone cannot tell a derived copy from an identical literal: lock the mechanism.
    expect(DEFAULT_LANE_MODELS).toBe(EXECUTOR_DEFAULTS_MODULE.DEFAULT_LANE_MODELS)
    const pluginRoot = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
    const holders: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full) } else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) {
          const text = readFileSync(full, 'utf8')
          if ((DEFAULT_LANE_MODELS as string[]).every((model) => text.includes(model))) holders.push(relative(pluginRoot, full).split(sep).join('/'))
        }
      }
    }
    walk(pluginRoot)
    expect(holders).toEqual(['bin/lib/executor-defaults.mjs'])
  })

})

describe('workflow-toolbox plugin option resolver: executor model admission', () => {
  it('admits every default GPT executor role model through the default lane allow-list and the manifest default', () => {
    const f = fixture({})
    const manifestModels = manifest.userConfig.lane_models.default.split(',')
    const roleModels = Object.values(EXECUTOR_DEFAULTS_MODULE.EXECUTOR_DEFAULTS['gpt-lane'] as Record<string, Record<string, string>>).flatMap((roles) => Object.values(roles))
    expect(roleModels.length).toBeGreaterThan(0)
    for (const model of new Set(roleModels)) {
      expect(DEFAULT_LANE_MODELS, model).toContain(model)
      expect(manifestModels, model).toContain(model)
      expect(laneModelRefusal(model, { env: f.env }), model).toBeNull()
    }
  })

})

describe('workflow-toolbox plugin option resolver: option precedence', () => {
  it.each(cases)('$option: plugin option wins over env', ({ option, envKey, optionValue, envValue }) => {
    const f = fixture({ pluginConfigs: { [LOCAL_PLUGIN]: { options: { [option]: optionValue } } } })
    f.env[envKey] = envValue
    expect(resolveWorkflowToolboxOption(option, { env: f.env })).toEqual({ value: optionValue, source: 'plugin option' })
  })

  it.each(cases)('$option: env is used without a plugin option', ({ option, envKey, envValue }) => {
    const f = fixture({})
    f.env[envKey] = envValue
    const expected = option === 'artifact_server_port' || option === 'artifact_server_idle_grace_s' || option === 'second_opinion_fable_max_pct' || option === 'sdk_pilot_max_active'
      ? Number(envValue)
      : option === 'artifact_server'
        ? true
        : envValue
    expect(resolveWorkflowToolboxOption(option, { env: f.env })).toEqual({ value: expected, source: 'env' })
  })

  it.each(cases)('$option: default is used without option or env', ({ option, defaultValue }) => {
    const f = fixture({})
    expect(resolveWorkflowToolboxOption(option, { env: f.env })).toEqual({ value: defaultValue, source: 'default' })
  })

})

describe('workflow-toolbox plugin option resolver: settings and manifest fallbacks', () => {
  it('falls back to env when settings.json is invalid or unreadable', () => {
    const invalid = fixture()
    writeFileSync(join(invalid.config, 'settings.json'), '{')
    invalid.env.WT_LANE_MODELS = 'env/model'
    expect(resolveWorkflowToolboxOption('lane_models', { env: invalid.env })).toEqual({ value: 'env/model', source: 'env' })

    const unreadable = fixture()
    mkdirSync(join(unreadable.config, 'settings.json'))
    unreadable.env.WT_LANE_MODELS = 'env/model'
    expect(resolveWorkflowToolboxOption('lane_models', { env: unreadable.env })).toEqual({ value: 'env/model', source: 'env' })
  })

  it('keeps every manifest option and its resolver default in lockstep', () => {
    const f = fixture({})
    for (const [key, schema] of Object.entries(manifest.userConfig)) {
      const expected = 'default' in schema ? schema.default : null
      expect(resolveWorkflowToolboxOption(key, { env: f.env }), key).toEqual({ value: expected, source: 'default' })
    }
  })

  it('describes plugin option over env over default and redacts URL credentials and queries', () => {
    const f = fixture({ pluginConfigs: { [LOCAL_PLUGIN]: { options: { lane_skills: 'option', planka_mcp_url: `https://${FAKE_URL_AUTHORITY}/mcp?${FAKE_TOKEN_QUERY}` } } } })
    f.env.WT_LANE_SKILLS = 'env'
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    expect(rows.find((row: { option: string }) => row.option === 'lane_skills')).toMatchObject({ effective: 'option', source: 'plugin option', defaultValue: '' })
    expect(rows.find((row: { option: string }) => row.option === 'planka_mcp_url')).toMatchObject({ effective: 'https://example.test/mcp', source: 'plugin option' })
    expect(rows.find((row: { option: string }) => row.option === 'pollMs')).toMatchObject({ effective: 2000, source: 'default' })
  })

})

describe('workflow-toolbox plugin option resolver: dynamic executor model descriptions', () => {
  it('reads settings env fallbacks and treats empty executor options as dynamic defaults, not overrides', () => {
    const f = fixture({
      env: { WT_EXECUTOR_CODE_MODEL: 'fable', WT_PILOT_MODEL: 'haiku' },
      pluginConfigs: { [LOCAL_PLUGIN]: { options: { executor_code_model: '' } } },
    })
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    expect(rows.find((row: { option: string }) => row.option === 'pilot_model')).toMatchObject({ effective: 'haiku', source: 'settings' })
    expect(rows.find((row: { option: string }) => row.option === 'executor_code_model')).toMatchObject({ effective: 'fable', source: 'settings', defaultValue: '' })

    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ pluginConfigs: { [LOCAL_PLUGIN]: { options: { executor_code_model: '' } } } }))
    const defaultRow = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((row: { option: string }) => row.option === 'executor_code_model')
    expect(defaultRow).toMatchObject({ effective: 'claude-sdk sonnet / hard opus; gpt-lane openai/gpt-6.1-sol / hard openai/gpt-6.1-sol', source: 'default' })
  })

  it('describes every empty executor model option using the resolved standard and hard defaults', () => {
    const f = fixture({})
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    for (const role of ['critic', 'code', 'review', 'refutation'] as const) {
      const cells = ['claude-sdk', 'gpt-lane'].map((family) => [false, true].map((hard) => resolveExecutorProfile({
        worktree: f.project, route: 'FULL', hard, env: f.env, settingsEnv: {},
        resolveConsentImpl: () => ({ outcome: family === 'gpt-lane' ? 'true' : 'not_true' }),
      }).models[role]))
      expect(rows.find((row: { option: string }) => row.option === `executor_${role}_model`)).toMatchObject({
        effective: `claude-sdk ${cells[0]![0]} / hard ${cells[0]![1]}; gpt-lane ${cells[1]![0]} / hard ${cells[1]![1]}`,
        source: 'default',
      })
    }
  })

})

describe('workflow-toolbox plugin option resolver: executor effort descriptions', () => {
  it('describes both executor effort families when no variant override is set', () => {
    const f = fixture({ pluginConfigs: { [LOCAL_PLUGIN]: { options: { executor_critic_variant: '' } } } })
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    const profiles = ['not_true', 'true'].map((outcome) => resolveExecutorProfile({
      worktree: f.project, route: 'FULL', env: f.env, settingsEnv: {}, resolveConsentImpl: () => ({ outcome }),
    }))
    for (const role of ['critic', 'code', 'review', 'refutation'] as const) {
      expect(rows.find((row: { option: string }) => row.option === `executor_${role}_variant`)).toMatchObject({
        effective: `claude-sdk ${profiles[0].variants[role]}; gpt-lane ${profiles[1].variants[role]}${role === 'code' ? ' (GPT-5.6 Sol code uses xhigh)' : ''}`,
        source: 'default', defaultValue: '',
      })
    }
  })

  it('keeps every executor manifest description aligned with its derived default models and efforts', () => {
    const f = fixture({})
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    for (const [option, schema] of Object.entries(manifest.userConfig)) {
      if (!/^executor_.*_(model|variant)$/.test(option)) continue
      const derived = String(rows.find((row: { option: string }) => row.option === option)?.effective)
      // Manifest prose adds rationale and abbreviates repeated hard cells; names suffice.
      const words = new Set(derived.match(/(?:openai\/gpt-[\w.-]+|opus|sonnet|haiku|fable|xhigh|medium|high|max)/g) ?? [])
      for (const word of words) expect(schema.description, `${option}: missing ${word}`).toContain(word)
    }
  })

})

function emptyModelSettings() {
  return {
    WT_PILOT_MODEL: 'haiku',
    WT_PILOT_HARD_MODEL: 'opus',
    WT_ORCHESTRATOR_MODEL: 'fable',
    WT_SDK_PILOT_MODEL: 'sonnet',
    WT_SDK_PILOT_HARD_MODEL: 'haiku',
    WT_SDK_ORCHESTRATOR_MODEL: 'opus',
    WT_EXECUTOR_CRITIC_MODEL: 'fable',
    WT_EXECUTOR_CODE_MODEL: 'opus',
    WT_EXECUTOR_REVIEW_MODEL: 'sonnet',
    WT_EXECUTOR_REFUTATION_MODEL: 'haiku',
  }
}

function emptyModelOptions() {
  return {
    pilot_model: '',
    pilot_hard_model: ' ',
    orchestrator_model: '',
    sdk_pilot_model: ' ',
    sdk_pilot_hard_model: '',
    sdk_orchestrator_model: ' ',
    executor_critic_model: '',
    executor_code_model: ' ',
    executor_review_model: '',
    executor_refutation_model: ' ',
  }
}

function resolvedModelOptions(pilots: ReturnType<typeof resolvePilotModels>, executor: ReturnType<typeof resolveExecutorProfile>) {
  return {
    pilot_model: pilots.pilot,
    pilot_hard_model: pilots.pilotHard,
    orchestrator_model: pilots.orchestrator,
    sdk_pilot_model: pilots.sdkPilot,
    sdk_pilot_hard_model: pilots.sdkPilotHard,
    sdk_orchestrator_model: pilots.sdkOrchestrator,
    executor_critic_model: { value: executor.models.critic, source: executor.modelSources.critic },
    executor_code_model: { value: executor.models.code, source: executor.modelSources.code },
    executor_review_model: { value: executor.models.review, source: executor.modelSources.review },
    executor_refutation_model: { value: executor.models.refutation, source: executor.modelSources.refutation },
  }
}

describe('workflow-toolbox plugin option resolver: empty model fallback sources', () => {
  it('reports the same fallback source as both model resolvers for every empty model option', () => {
    const settingsEnv = emptyModelSettings()
    const options = emptyModelOptions()
    const f = fixture({ env: settingsEnv, pluginConfigs: { [LOCAL_PLUGIN]: { options } } })
    const rows = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest })
    const pilots = resolvePilotModels({ env: f.env, settingsEnv })
    const executor = resolveExecutorProfile({
      worktree: f.project,
      route: 'FULL',
      env: f.env,
      settingsEnv,
      resolveConsentImpl: () => ({ outcome: 'not_true' }),
    })
    const resolved = resolvedModelOptions(pilots, executor)
    for (const [option, model] of Object.entries(resolved)) {
      expect(rows.find((row: { option: string }) => row.option === option), option).toMatchObject({ effective: model.value, source: model.source })
    }
  })

})

describe('workflow-toolbox plugin option resolver: URL redaction and consent sources', () => {
  it.each([
    [`ftp://${FAKE_URL_AUTHORITY}/path?${FAKE_TOKEN_QUERY}`, 'ftp://example.test/path'],
    [`//${FAKE_URL_AUTHORITY}/path?${FAKE_TOKEN_QUERY}`, '//example.test/path'],
  ])('redacts URL userinfo and queries (row %#)', (url, redacted) => {
    const f = fixture({ pluginConfigs: { [LOCAL_PLUGIN]: { options: { planka_mcp_url: url } } } })
    const row = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((item: { option: string }) => item.option === 'planka_mcp_url')
    expect(row?.effective).toBe(redacted)
  })

  it('reports consent env and project narrowing sources without exposing unrelated env values', () => {
    const f = fixture({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } })
    let row = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((item: { option: string }) => item.option === 'executor_lane_consent')
    expect(row).toMatchObject({ effective: true, source: 'env var' })
    writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    row = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((item: { option: string }) => item.option === 'executor_lane_consent')
    expect(row).toMatchObject({ effective: false, source: 'project narrowing' })
  })

})

describe('workflow-toolbox plugin option resolver: fail-closed consent', () => {
  it('makes account consent disagreement visible while remaining fail-closed', () => {
    const f = fixture({
      env: { WT_EXECUTOR_LANE_CONSENT: 'true' },
      pluginConfigs: { [LOCAL_PLUGIN]: { options: { executor_lane_consent: false } } },
    })
    const row = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((item: { option: string }) => item.option === 'executor_lane_consent')
    expect(row).toMatchObject({ effective: 'false (account plugin option and env var disagree)', source: 'plugin option' })
  })

  it('reports unresolved project consent settings as fail-closed', () => {
    const f = fixture({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } })
    writeFileSync(join(f.project, '.claude', 'settings.local.json'), '{')
    const row = describeWorkflowToolboxOptions({ env: f.env, projectDir: f.project, manifest }).find((item: { option: string }) => item.option === 'executor_lane_consent')
    expect(row).toMatchObject({ effective: 'false (consent settings unresolved)', source: 'default' })
  })

})

describe('workflow-toolbox plugin option resolver: orphaned settings', () => {
  it('reports orphaned plugin configs with move targets and never modifies settings', () => {
    const settings = { pluginConfigs: {
      [ORPHANED_PLUGIN]: { options: { linkBase: 'http://localhost:8080', mystery: true } },
      [INSTALLED_PLUGIN]: { options: { anything: true } },
    } }
    const f = fixture(settings)
    const file = join(f.config, 'settings.json')
    const before = readFileSync(file)
    expect(findOrphanedPluginConfigs({
      settings,
      installed: { plugins: { [MARKET_PLUGIN]: [{}], [INSTALLED_PLUGIN]: [{}] } },
      manifest,
    })).toEqual([{ key: ORPHANED_PLUGIN, moves: [
      { option: 'linkBase', target: `${MARKET_PLUGIN}.options.linkBase` },
      { option: 'mystery', target: 'no installed plugin declares mystery' },
    ] }])
    expect(readFileSync(file)).toEqual(before)
  })

  it('does not claim settings are orphaned when the installed registry is unavailable', () => {
    expect(findOrphanedPluginConfigs({
      settings: { pluginConfigs: { [MARKET_PLUGIN]: { options: { lane_skills: 'x' } } } },
      installed: null,
      manifest,
    })).toEqual([])
  })
})
