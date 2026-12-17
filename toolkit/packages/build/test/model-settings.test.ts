import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error Standalone plugin module.
import { resolveWorkflowToolboxOption } from '../../../../plugin/bin/lib/plugin-options.mjs'
// @ts-expect-error Standalone plugin module.
import { createSecondOpinionDependencies, runSecondOpinion } from '../../../../plugin/bin/lib/second-opinion-core.mjs'
import manifest from '../../../../plugin/.claude-plugin/plugin.json'
// @ts-expect-error Standalone historical contract helper.
import { assertDeclaredSelection, COMPONENT_SELECTION_OPTIONS, historicalEntryPointModels } from '../../../test-support/model-selection-parity.mjs'
// @ts-expect-error Standalone executable selection adapter.
import { entryPointModels, selectionRuntime } from '../../../test-support/model-entry-selections.mjs'

const roots: string[] = []
const COMPONENT_MODEL_DEFAULTS: Record<string, string> = {
  second_opinion_model: 'gpt-6.3-astra', second_opinion_claude_model: 'opus',
  opencode_verify_model: 'openai/gpt-6.1-sol', opencode_verify_fallback_model: 'openai/gpt-6.1-sol',
  opencode_envelope_model: 'openai/gpt-6-luna', opencode_envelope_fallback_model: 'openai/gpt-6-luna',
  observer_model: 'openai/gpt-6-luna', envelope_intercept_model: 'openai/gpt-6-luna',
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-model-options-')); roots.push(root)
  const config = join(root, 'config'); mkdirSync(config)
  const env: NodeJS.ProcessEnv = { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: config }
  return { root, config, env, models: [] as string[] }
}

function configure(f: ReturnType<typeof fixture>, key: string, source: string) {
  const custom = key === 'second_opinion_claude_model' ? 'sonnet' : 'openai/synthetic-choice'
  const expected = source === 'default' ? COMPONENT_MODEL_DEFAULTS[key] : custom
  if (source === 'env') f.env[`WT_${key.toUpperCase()}`] = expected
  if (source === 'plugin') writeFileSync(join(f.config, 'settings.json'), JSON.stringify({
    pluginConfigs: { 'workflow-toolbox@fixture': { options: { [key]: expected } } },
  }))
  return expected
}

// Reuse the executed selection harness; provider launches are not the model policy under test.
async function selectedModels(f: ReturnType<typeof fixture>, script: string, args: string[], input = '') {
  const argv = script === 'wt-observer.mjs' ? [] : args.slice(script === 'wt-opencode-envelope.mjs' ? 3 : 5)
  const prompt = script === 'wt-envelope-intercept-hook.mjs' ? JSON.parse(input).tool_input.prompt : 'check'
  const selected = await entryPointModels(await selectionRuntime(false, f.env), { argv, prompt })
  const sites: Record<string, string[]> = {
    'wt-opencode-verify.mjs': ['verifier', 'verifierRetry'],
    'wt-opencode-envelope.mjs': ['envelope', 'envelopeRetry'],
    'wt-observer.mjs': ['observer'], 'wt-envelope-intercept-hook.mjs': ['intercept'],
  }
  const names = sites[script]!
  f.models.push(selected[names[0]!])
  if (f.env.WT_MODEL_RETRY) f.models.push(selected[names[1]!])
  return [...f.models]
}

it.each(Object.keys(COMPONENT_MODEL_DEFAULTS))('declares and resolves %s', key => {
  const f = fixture()
  const schema = manifest.userConfig[key as keyof typeof manifest.userConfig]
  expect(schema).toMatchObject({ default: COMPONENT_MODEL_DEFAULTS[key], type: 'string' })
  expect(schema.description).toContain(`WT_${key.toUpperCase()}`)
  expect(resolveWorkflowToolboxOption(key, { env: f.env }).value).toBe(COMPONENT_MODEL_DEFAULTS[key])
  f.env[`WT_${key.toUpperCase()}`] = 'synthetic/env'
  expect(resolveWorkflowToolboxOption(key, { env: f.env }).value).toBe('synthetic/env')
  writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ pluginConfigs: {
    'workflow-toolbox@fixture': { options: { [key]: 'synthetic/plugin' } },
  } }))
  expect(resolveWorkflowToolboxOption(key, { env: f.env }).value).toBe(key === 'observer_model' ? 'synthetic/env' : 'synthetic/plugin')
})

it.each(['default', 'env', 'plugin'])('uses configured verifier and retry models: %s', async source => {
  for (const key of ['opencode_verify_model', 'opencode_verify_fallback_model']) {
    const f = fixture(), expected = configure(f, key, source)
    if (key.endsWith('fallback_model')) f.env.WT_MODEL_RETRY = join(f.root, 'retry')
    const models = await selectedModels(f, 'wt-opencode-verify.mjs', ['--dir', f.root, '--id', 'model', '--stdin'], 'check facts')
    const oldModels = await historicalEntryPointModels({ CLAUDE_CONFIG_DIR: f.config })
    if (key.endsWith('fallback_model')) assertDeclaredSelection('verifier', oldModels.verifier, models[0])
    expect(models.at(-1)).toBe(expected)
  }
})

it.each(['default', 'env', 'plugin'])('uses configured envelope and retry models: %s', async source => {
  for (const key of ['opencode_envelope_model', 'opencode_envelope_fallback_model']) {
    const f = fixture(), expected = configure(f, key, source)
    if (key.endsWith('fallback_model')) f.env.WT_MODEL_RETRY = join(f.root, 'retry')
    const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
    const models = await selectedModels(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root])
    expect(models).toEqual(key.endsWith('fallback_model') ? [COMPONENT_MODEL_DEFAULTS.opencode_envelope_model, expected] : [expected])
  }
})

function observerArgs(f: ReturnType<typeof fixture>) {
  const session = join(f.config, 'projects', f.root.replace(/[^A-Za-z0-9-]/g, '-'))
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, 'model-session.jsonl'), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'check facts' }] } }) + '\n')
  const index = join(f.root, 'index.md'); writeFileSync(index, 'synthetic lesson: check facts\n')
  Object.assign(f.env, { CLAUDE_CODE_SESSION_ID: 'model-session', WT_OBSERVER_STATE_DIR: join(f.root, 'observer'),
    WT_QUEUE_GATE_DIR: join(f.root, 'queue'), WT_OBSERVER_COST_LOG: join(f.root, 'cost.jsonl') })
  return ['--once', '--project', f.root, '--index', index]
}

it.each(['default', 'env', 'plugin'])('uses configured observer model: %s', async source => {
  const f = fixture(), expected = configure(f, 'observer_model', source)
  expect(await selectedModels(f, 'wt-observer.mjs', observerArgs(f))).toEqual([expected])
})

it.each(['default', 'env', 'plugin'])('uses configured interception model: %s', async source => {
  const f = fixture(), expected = configure(f, 'envelope_intercept_model', source)
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: f.root,
    tool_input: { subagent_type: 'workflow-toolbox:opencode-verifier', prompt: 'check facts' } })
  expect(await selectedModels(f, 'wt-envelope-intercept-hook.mjs', [], input)).toEqual([expected])
})

it.each(['default', 'env', 'plugin'])('passes configured second-opinion model to the companion: %s', async source => {
  const f = fixture(), expected = configure(f, 'second_opinion_model', source)
  const seen: string[][] = []
  const adapter = { platform: 'linux', createCodexBrokerOwnership: () => ({ env: f.env, stop() {}, capture() {} }) }
  const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: ({ args }: { args: string[] }) => {
    seen.push(args); throw new Error('captured before spawn')
  } })
  expect(() => deps.runCodex({ companion: 'companion.mjs', cwd: f.root, effort: 'medium', request: 'check', env: f.env })).toThrow('captured before spawn')
  expect(seen[0]![seen[0]!.indexOf('--model') + 1]).toBe(expected)
})

it.each(['default', 'env', 'plugin'])('passes configured Claude opinion model to the SDK: %s', async source => {
  const f = fixture(), expected = configure(f, 'second_opinion_claude_model', source)
  const query = vi.fn(async function* () { yield { type: 'result', result: 'answer' } })
  const options = { repo: f.root, route: 'opus', requestText: 'check', requestRendered: true, out: join(f.root, 'opinion.log') }
  expect(await runSecondOpinion(options, { resolveSdkQuery: () => query }, f.env)).toBe(0)
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ model: expected, effort: 'xhigh' }) }))
})

it.each(Object.entries(COMPONENT_SELECTION_OPTIONS))('locks the executed historical default for %s', async (key, site) => {
  const f = fixture()
  const oldModels = await historicalEntryPointModels(f.env)
  const currentModels = await entryPointModels(await selectionRuntime(false, f.env))
  assertDeclaredSelection(site, oldModels[site], currentModels[site])
})

it('uses the retry setting when the envelope fallback argument has no value', async () => {
  const f = fixture()
  f.env.WT_OPENCODE_ENVELOPE_MODEL = 'synthetic/primary'
  f.env.WT_OPENCODE_ENVELOPE_FALLBACK_MODEL = 'synthetic/retry'
  f.env.WT_MODEL_RETRY = join(f.root, 'retry')
  const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
  expect(await selectedModels(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root, '--fallback-model'])).toEqual(['synthetic/primary', 'synthetic/retry'])
})

it('preserves an explicit fallback before a repeated trailing valueless fallback flag', async () => {
  const f = fixture()
  f.env.WT_OPENCODE_ENVELOPE_MODEL = 'synthetic/primary'
  f.env.WT_OPENCODE_ENVELOPE_FALLBACK_MODEL = 'synthetic/configured-retry'
  f.env.WT_MODEL_RETRY = join(f.root, 'retry')
  const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
  expect(await selectedModels(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root, '--fallback-model', 'openai/custom', '--fallback-model']))
    .toEqual(['synthetic/primary', 'openai/custom'])
})

it.each(['', '   ', ' openai/custom '])('normalizes component environment and plugin values: %j', value => {
  const f = fixture()
  f.env.WT_OBSERVER_MODEL = value
  expect(resolveWorkflowToolboxOption('observer_model', { env: f.env }).value).toBe(value.trim() || COMPONENT_MODEL_DEFAULTS.observer_model)
  writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ pluginConfigs: {
    'workflow-toolbox@fixture': { options: { observer_model: value } },
  } }))
  expect(resolveWorkflowToolboxOption('observer_model', { env: f.env }).value).toBe(value.trim() || COMPONENT_MODEL_DEFAULTS.observer_model)
})

it('uses legacy environment over plugin and honours an explicit CLI override', async () => {
  const f = fixture(); configure(f, 'opencode_verify_model', 'plugin')
  f.env.OPENCODE_MODEL = 'synthetic/legacy'
  f.env.WT_OPENCODE_VERIFY_MODEL = 'synthetic/environment'
  const args = ['--dir', f.root, '--id', 'model', '--stdin']
  expect(await selectedModels(f, 'wt-opencode-verify.mjs', args, 'check')).toEqual(['synthetic/legacy'])
  expect(await selectedModels(f, 'wt-opencode-verify.mjs', [...args, '--model', 'synthetic/cli'], 'check')).toEqual(['synthetic/legacy', 'synthetic/cli'])
})

it('uses legacy environment before the canonical verifier env without a plugin option', async () => {
  const f = fixture()
  f.env.OPENCODE_MODEL = 'synthetic/legacy'
  f.env.WT_OPENCODE_VERIFY_MODEL = 'synthetic/environment'
  expect(await selectedModels(f, 'wt-opencode-verify.mjs', ['--dir', f.root, '--id', 'model', '--stdin'], 'check'))
    .toEqual(['synthetic/legacy'])
})
