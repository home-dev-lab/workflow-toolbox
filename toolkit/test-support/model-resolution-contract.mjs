import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { entryPointModels, envelopeOptions, selectionRuntime } from './model-entry-selections.mjs'
import { sourceFunctions } from './source-functions.mjs'
import { COMPONENT_SELECTION_OPTIONS } from './model-selection-parity.mjs'
import { describeWorkflowToolboxOptions, resolveWorkflowToolboxOption } from '../../plugin/bin/lib/plugin-options.mjs'
import { resolvePilotModels, resolveExecutorProfile } from '../../plugin/bin/lib/pilot-model-config.mjs'

const COMPONENT_OVERRIDE_SELECTIONS = {
  ...Object.fromEntries(Object.values(COMPONENT_SELECTION_OPTIONS).map(site => [site, 'synthetic/plugin'])),
  verifier: 'synthetic/legacy', observer: 'synthetic/environment',
}

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'model-resolution-contract-'))
  const env = { CLAUDE_CONFIG_DIR: root }
  const save = (options = {}, settingsEnv = {}) => writeFileSync(join(root, 'settings.json'), JSON.stringify({
    env: settingsEnv, pluginConfigs: { 'workflow-toolbox@fixture': { options } },
  }))
  return Promise.resolve().then(() => run({ env, save, root })).finally(() => rmSync(root, { recursive: true, force: true }))
}

async function componentContract(key, site) {
  return fixture(async ({ env, save }) => {
    const envKey = `WT_${key.toUpperCase()}`
    env[envKey] = 'synthetic/environment'
    if (site === 'verifier') env.OPENCODE_MODEL = 'synthetic/legacy'
    save({ [key]: 'synthetic/plugin' }, { [envKey]: 'synthetic/settings' })
    const models = await entryPointModels(await selectionRuntime(false, env))
    assert.equal(models[site], COMPONENT_OVERRIDE_SELECTIONS[site], `${site}: preserve legacy override before plugin fallback`)
    const manifest = { userConfig: { [key]: { type: 'string' } } }
    assert.equal(describeWorkflowToolboxOptions({ env, manifest })[0].effective, models[site], `${site}: displayed selection must equal execution`)
    delete env.OPENCODE_MODEL
    if (site === 'verifier') {
      save(); env.OPENCODE_MODEL = 'synthetic/legacy'
      assert.equal((await entryPointModels(await selectionRuntime(false, env)))[site], 'synthetic/legacy', 'legacy environment must beat canonical fallback')
      delete env[envKey]
      assert.equal((await entryPointModels(await selectionRuntime(false, env)))[site], 'synthetic/legacy')
      delete env.OPENCODE_MODEL; env[envKey] = 'synthetic/environment'
    }
    save({}, { [envKey]: 'synthetic/settings' })
    assert.equal((await entryPointModels(await selectionRuntime(false, env)))[site], 'synthetic/environment')
    delete env[envKey]
    assert.equal((await entryPointModels(await selectionRuntime(false, env)))[site], 'synthetic/settings', `${site}: execution must read settings environment`)
    for (const value of ['', '   ', 'unknown', ' synthetic/padded ']) {
      for (const source of ['plugin', 'env', 'settings']) {
        save(source === 'plugin' ? { [key]: value } : {}, source === 'settings' ? { [envKey]: value } : {})
        if (source === 'env') env[envKey] = value
        const run = async () => (await entryPointModels(await selectionRuntime(false, env)))[site]
        if (value === 'unknown') await assert.rejects(run, /invalid model/, `${site}: invalid ${source} must refuse`)
        else assert.equal(await run(), value.trim() || resolveWorkflowToolboxOption(key, { env: { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR + '/absent' } }).value)
        delete env[envKey]
      }
    }
  })
}

async function profileContract(key, role, executor) {
  return fixture(async ({ env, save, root }) => {
    const envKey = `WT_${key.toUpperCase()}`
    const selected = () => profileSelection(executor, root, env, role)
    save({ [key]: 'sonnet' }, { [envKey]: 'haiku' }); env[envKey] = 'opus'
    assert.equal(selected(), 'sonnet')
    save({}, { [envKey]: 'haiku' }); assert.equal(selected(), 'opus')
    delete env[envKey]; assert.equal(selected(), 'haiku', `${key}: settings environment must reach profile`)
    invalidProfileSources({ key, envKey, env, save, selected })
    for (const value of ['', '   ', ' sonnet ']) {
      for (const source of ['plugin', 'env', 'settings']) {
        save(source === 'plugin' ? { [key]: value } : {}, source === 'settings' ? { [envKey]: value } : {})
        if (source === 'env') env[envKey] = value
        if (value.trim()) assert.equal(selected(), 'sonnet', `${key}: padded ${source} must normalize`)
        else {
          const blank = selected()
          delete env[envKey]; save()
          assert.equal(blank, selected(), `${key}: blank ${source} must select the default`)
        }
        delete env[envKey]
      }
    }
  })
}

function invalidProfileSources({ key, envKey, env, save, selected }) {
  for (const source of ['plugin', 'env', 'settings']) {
    save(source === 'plugin' ? { [key]: 'unknown' } : {}, source === 'settings' ? { [envKey]: 'unknown' } : {})
    if (source === 'env') env[envKey] = 'unknown'
    assert.throws(selected, /invalid model/, `${key}: invalid ${source} must refuse`)
    delete env[envKey]
  }
}

function profileSelection(executor, root, env, role) {
  return executor
    ? resolveExecutorProfile({ worktree: root, route: 'FULL', env, resolveConsentImpl: () => ({ outcome: 'true' }) }).models[role]
    : resolvePilotModels({ env })[role].value
}

export const resolutionContracts = [
  ...Object.entries(COMPONENT_SELECTION_OPTIONS).map(([key, site]) => [site, () => componentContract(key, site)]),
  ...Object.entries({ pilot: 'pilot', pilot_hard: 'pilotHard', orchestrator: 'orchestrator', sdk_pilot: 'sdkPilot', sdk_pilot_hard: 'sdkPilotHard', sdk_orchestrator: 'sdkOrchestrator' })
    .map(([key, role]) => [key, () => profileContract(`${key}_model`, role, false)]),
  ...['critic', 'code', 'review', 'refutation'].map(role => [`executor ${role}`, () => profileContract(`executor_${role}_model`, role, true)]),
  ['explicit CLI and prompt', () => fixture(async ({ env, save }) => {
    save(Object.fromEntries(Object.keys(COMPONENT_SELECTION_OPTIONS).map(key => [key, 'synthetic/plugin'])))
    const models = await entryPointModels(await selectionRuntime(false, env), {
      argv: ['--model', ' synthetic/cli ', '--fallback-model', ' synthetic/retry '], prompt: 'OPENCODE_MODEL: synthetic/prompt',
    })
    for (const site of ['verifier', 'envelope']) assert.equal(models[site], 'synthetic/cli')
    for (const site of ['verifierRetry', 'envelopeRetry']) assert.equal(models[site], 'synthetic/retry')
    assert.equal(models.intercept, 'synthetic/prompt')
  })],
  ['task overrides', () => fixture(async ({ env }) => {
    const runtime = await selectionRuntime(false, env), models = []
    const options = await envelopeOptions(runtime, ['--model', 'synthetic/cli', '--fallback-model', 'synthetic/cli-retry'])
    const { runTask } = runtime.functions('wt-opencode-envelope.mjs', ['runTask'], {
      requireUnchangedRequest() {}, opencodeChildEnv: env => env, snapshotEnvironment: (_snapshot, env) => env,
      providerCredentialNames: () => [], isRateLimited: () => true, taskAnswer: () => null,
      runOnceAsync: async options => { models.push(options.model); return { exitCode: models.length % 2 ? 1 : 0 } },
    })
    await runTask({ id: 'one', model: ' synthetic/task ', fallbackModel: ' synthetic/task-retry ' },
      { ...options, pool: { signal: { throwIfAborted() {} }, abort(error) { throw error } } }, '/synthetic', {})
    assert.deepEqual(models, ['synthetic/task', 'synthetic/task-retry'])
    await runTask({ id: 'two', model: ' ', fallbackModel: '' },
      { ...options, pool: { signal: { throwIfAborted() {} }, abort(error) { throw error } } }, '/synthetic', {})
    assert.deepEqual(models.slice(2), ['synthetic/cli', 'synthetic/cli-retry'], 'blank task selections must fall through to explicit CLI selections')
  })],
  ['directory probe', () => fixture(async ({ env, save, root }) => {
    env.WT_OPENCODE_ENVELOPE_MODEL = 'synthetic/env'
    env.WT_OPENCODE_ENVELOPE_FALLBACK_MODEL = 'synthetic/wrong-retry'
    save({ opencode_envelope_model: 'synthetic/plugin' })
    const runtime = await selectionRuntime(false, env)
    const { measure } = sourceFunctions(new URL('../../probes/host-platform/opencode-dir-spelling.mjs', import.meta.url), ['measure'], {
      ...runtime.imports, isolatedEnv: () => ({}), runToFile: (_command, args) => ({ raw: args }), command: 'fixture', prefix: [],
      join, root, storeRows: () => ({}), pathReading: () => ({}), realpathSync: { native() {} }, directoryLogs: () => [],
    })
    const args = measure('/synthetic', 0).output
    assert.equal(args[args.indexOf('--model') + 1], 'synthetic/plugin')
  })],
  ['SDK wake settings', () => fixture(async ({ env, save, root }) => {
    env.WT_EXECUTOR_CODE_MODEL = 'synthetic/environment'
    save({ executor_code_model: 'synthetic/plugin' }, { WT_EXECUTOR_CODE_MODEL: 'synthetic/settings' })
    const { dependencies } = sourceFunctions(new URL('../scripts/sdk-parent-wake-e2e.mjs', import.meta.url), ['dependencies'], {
      process: { env }, resolvedAgentSdkCodePaths: () => [], join, createFixtureBoard: () => ({}), resolveExecutorProfile,
    })
    const selected = () => dependencies({ dir: root, root }, {}, {}, {}).resolveExecutorProfile().models.code
    assert.equal(selected(), 'synthetic/plugin')
    save({}, { WT_EXECUTOR_CODE_MODEL: 'synthetic/settings' }); assert.equal(selected(), 'synthetic/environment')
    delete env.WT_EXECUTOR_CODE_MODEL; assert.equal(selected(), 'synthetic/settings')
    save({ executor_code_model: 'unknown' }); assert.throws(selected, /invalid model/)
  })],
  ['burst probe settings', () => fixture(async ({ env, save }) => {
    env.WT_EXECUTOR_CODE_MODEL = 'synthetic/environment'
    save({ executor_code_model: 'synthetic/plugin' })
    let selected
    const { probe } = sourceFunctions(new URL('../scripts/lane-admission-burst-probe.mjs', import.meta.url), ['probe'], {
      process: { env }, mkdtempSync: () => env.CLAUDE_CONFIG_DIR, tmpdir, join, resolveExecutorProfile,
      environment(_root, model) { selected = model; throw new Error('captured selection') },
      LANE_LAUNCH_CAP: 4, rmSync() {},
    })
    await assert.rejects(() => probe([]), /captured selection/)
    assert.equal(selected, 'synthetic/plugin')
    save({ executor_code_model: 'unknown' })
    await assert.rejects(() => probe([]), /invalid model/)
  })],
]
