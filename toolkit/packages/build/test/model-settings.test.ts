import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error Standalone plugin module.
import { COMPONENT_MODEL_DEFAULTS } from '../../../../plugin/bin/lib/executor-defaults.mjs'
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
const plugin = resolve(import.meta.dirname, '../../../../plugin')
const provider = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) console.log('model-fixture')
else if (args.includes('--pure')) console.log('[{"name":"workflow-toolbox-allowed-sentinel"}]')
else if (args.includes('debug')) console.log('[]')
else if (args[0] === 'providers') console.log('authenticated')
else {
  const model = args[args.indexOf('--model') + 1]
  appendFileSync(process.env.WT_MODEL_CAPTURE, model + '\\n')
  if (process.env.WT_MODEL_RETRY && !existsSync(process.env.WT_MODEL_RETRY)) {
    writeFileSync(process.env.WT_MODEL_RETRY, 'retried'); console.error('429 rate limit'); process.exitCode = 1
  } else console.log(JSON.stringify({type:'text',part:{text:'{"status":"clean"}'}}))
}
`

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-model-options-')); roots.push(root)
  const bin = join(root, 'bin'); mkdirSync(bin)
  const config = join(root, 'config'); mkdirSync(config)
  const source = join(root, 'provider.mjs'); writeFileSync(source, provider)
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`)
  chmodSync(join(bin, 'opencode'), 0o755)
  writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${source}" %*\r\n`)
  const capture = join(root, 'models.log')
  const env = sealedPluginCliEnv(root, { CLAUDE_CONFIG_DIR: config, PATH: `${bin}${delimiter}${process.env.PATH}`,
    OPENCODE_MODEL: undefined, WT_LANE_SANDBOX: 'off', WT_LANE_SKILLS: '', WT_MODEL_CAPTURE: capture,
    WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_MODEL_CAPTURE,WT_MODEL_RETRY', WT_ENVELOPE_WORKDIR: join(root, 'output') })
  for (const key of Object.keys(COMPONENT_MODEL_DEFAULTS)) delete env[`WT_${key.toUpperCase()}`]
  return { root, config, capture, env }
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

function runCli(f: ReturnType<typeof fixture>, script: string, args: string[], input = '') {
  const result = spawnSync(process.execPath, [join(plugin, 'bin', script), ...args], {
    cwd: f.root, env: f.env, encoding: 'utf8', input,
  })
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  return readFileSync(f.capture, 'utf8').trim().split('\n')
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
    const models = runCli(f, 'wt-opencode-verify.mjs', ['--dir', f.root, '--id', 'model', '--stdin'], 'check facts')
    const oldModels = await historicalEntryPointModels({ CLAUDE_CONFIG_DIR: f.config })
    if (key.endsWith('fallback_model')) assertDeclaredSelection('verifier', oldModels.verifier, models[0])
    expect(models.at(-1)).toBe(expected)
  }
})

it.each(['default', 'env', 'plugin'])('uses configured envelope and retry models: %s', source => {
  for (const key of ['opencode_envelope_model', 'opencode_envelope_fallback_model']) {
    const f = fixture(), expected = configure(f, key, source)
    if (key.endsWith('fallback_model')) f.env.WT_MODEL_RETRY = join(f.root, 'retry')
    const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
    const models = runCli(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root])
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

it.each(['default', 'env', 'plugin'])('uses configured observer model: %s', source => {
  const f = fixture(), expected = configure(f, 'observer_model', source)
  expect(runCli(f, 'wt-observer.mjs', observerArgs(f))).toEqual([expected])
})

it.each(['default', 'env', 'plugin'])('uses configured interception model: %s', source => {
  const f = fixture(), expected = configure(f, 'envelope_intercept_model', source)
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: f.root,
    tool_input: { subagent_type: 'workflow-toolbox:opencode-verifier', prompt: 'check facts' } })
  expect(runCli(f, 'wt-envelope-intercept-hook.mjs', [], input)).toEqual([expected])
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

it('uses the retry setting when the envelope fallback argument has no value', () => {
  const f = fixture()
  f.env.WT_OPENCODE_ENVELOPE_MODEL = 'synthetic/primary'
  f.env.WT_OPENCODE_ENVELOPE_FALLBACK_MODEL = 'synthetic/retry'
  f.env.WT_MODEL_RETRY = join(f.root, 'retry')
  const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
  expect(runCli(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root, '--fallback-model'])).toEqual(['synthetic/primary', 'synthetic/retry'])
})

it('preserves an explicit fallback before a repeated trailing valueless fallback flag', () => {
  const f = fixture()
  f.env.WT_OPENCODE_ENVELOPE_MODEL = 'synthetic/primary'
  f.env.WT_OPENCODE_ENVELOPE_FALLBACK_MODEL = 'synthetic/configured-retry'
  f.env.WT_MODEL_RETRY = join(f.root, 'retry')
  const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check facts"}]')
  expect(runCli(f, 'wt-opencode-envelope.mjs', [tasks, '--dir', f.root, '--fallback-model', 'openai/custom', '--fallback-model']))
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

it('uses legacy environment over plugin and honours an explicit CLI override', () => {
  const f = fixture(); configure(f, 'opencode_verify_model', 'plugin')
  f.env.OPENCODE_MODEL = 'synthetic/legacy'
  f.env.WT_OPENCODE_VERIFY_MODEL = 'synthetic/environment'
  const args = ['--dir', f.root, '--id', 'model', '--stdin']
  expect(runCli(f, 'wt-opencode-verify.mjs', args, 'check')).toEqual(['synthetic/legacy'])
  expect(runCli(f, 'wt-opencode-verify.mjs', [...args, '--model', 'synthetic/cli'], 'check')).toEqual(['synthetic/legacy', 'synthetic/cli'])
})

it('uses legacy environment before the canonical verifier env without a plugin option', () => {
  const f = fixture()
  f.env.OPENCODE_MODEL = 'synthetic/legacy'
  f.env.WT_OPENCODE_VERIFY_MODEL = 'synthetic/environment'
  expect(runCli(f, 'wt-opencode-verify.mjs', ['--dir', f.root, '--id', 'model', '--stdin'], 'check'))
    .toEqual(['synthetic/legacy'])
})
