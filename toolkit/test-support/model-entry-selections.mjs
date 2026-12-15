import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { sourceFunctions } from './source-functions.mjs'
import { historicalModule, historicalSource } from './model-selection-history.mjs'
import * as currentOptions from '../../plugin/bin/lib/plugin-options.mjs'
import * as currentProfiles from '../../plugin/bin/lib/pilot-model-config.mjs'
import { DEFAULT_MAX_TASKS } from '../../plugin/bin/lib/opencode-envelope-tasks.mjs'
import * as currentDefaults from '../../plugin/bin/lib/executor-defaults.mjs'
import { modelSettingValue } from '../../plugin/bin/lib/model-setting-value.mjs'

const plugin = relative => new URL(`../../plugin/bin/${relative}`, import.meta.url)

// Execute the exact initializer from the selected source, never an assumed historical value.
function binding(source, name, imports) {
  const file = ts.createSourceFile('selection.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    const declaration = statement.declarationList.declarations.find(item => item.name.getText(file) === name)
    if (declaration?.initializer) return runInNewContext(`(${declaration.initializer.getText(file)})`, imports)
  }
  throw new Error(`selection binding unavailable: ${name}`)
}

export async function selectionRuntime(historical, env) {
  const options = historical ? await historicalModule('lib/plugin-options.mjs') : currentOptions
  const profiles = historical ? await historicalModule('lib/pilot-model-config.mjs') : currentProfiles
  const source = relative => historical ? historicalSource(relative) : readFileSync(plugin(relative), 'utf8')
  const defaults = historical ? await historicalModule('lib/executor-defaults.mjs') : currentDefaults
  const imports = { ...defaults, modelSettingValue, process: { env }, resolveWorkflowToolboxOption: (key, overrides) => options.resolveWorkflowToolboxOption(key, { env, ...overrides }) }
  const functions = (relative, names, extra = {}) => sourceFunctions(plugin(relative), names, { ...imports, ...extra }, source(relative))
  return { source, imports, functions, profiles, env }
}

async function verifierModels(runtime, argv) {
  const file = 'wt-opencode-verify.mjs', models = []
  const DEFAULT_MODEL = runtime.source(file).includes('export const DEFAULT_MODEL')
    ? binding(runtime.source(file), 'DEFAULT_MODEL', runtime.imports) : undefined
  const { parseArgs, runVerifierTask } = runtime.functions(file, ['parseArgs', 'readVerifierArgs', 'setVerifierArgument', 'runVerifierTask'].filter(name => runtime.source(file).includes(`function ${name}(`)), {
    DEFAULT_MODEL, fs: { writeFileSync() {} }, verifierTaskPath: () => 'task', snapshotEnvironment: (_snapshot, env) => env,
    OpencodeAdmissionRefusal: class extends Error {},
    requestDigest() {}, freezeOpencodeSnapshot() {}, opencodeAdmission: async () => null, requireUnchangedRequest() {},
    buildRunArgs: options => options, providerCredentialNames: () => [], opencodeChildEnv: env => env,
    rateLimited: () => true, verifierResult: value => value, cleanupTaskCopy() {},
    runOnce: async (_spawn, _bin, options) => { models.push(options.model); return { code: models.length === 1 ? 1 : 0 } },
  })
  await runVerifierTask(parseArgs(['--dir', '/synthetic', '--id', 'one', '--stdin', ...argv], runtime.env), { env: runtime.env }, {}, 'check')
  return { verifier: models[0], verifierRetry: models[1] }
}

export async function envelopeOptions(runtime, argv = []) {
  const file = 'wt-opencode-envelope.mjs', imports = { ...runtime.imports, DEFAULT_MAX_TASKS }
  for (const name of ['DEFAULT_MODEL', 'DEFAULT_AGENT', 'DEFAULT_TIMEOUT_SEC', 'DEFAULT_CONCURRENCY', 'DEFAULT_MAX_REDUCE_CHARS']) {
    imports[name] = binding(runtime.source(file), name, imports)
  }
  const functions = runtime.functions(file, ['parseArgs', 'main'], {
    ...imports, process: { env: runtime.env, argv: ['node', 'envelope', 'tasks.json', '--dir', '/synthetic', ...argv] },
    helpRequested: () => false, resolveOpencodeAdmission: () => null, executeEnvelope: options => options,
  })
  return functions.main()
}

async function envelopeModels(runtime, argv) {
  const models = [], options = await envelopeOptions(runtime, argv)
  const { runTask } = runtime.functions('wt-opencode-envelope.mjs', ['runTask'], {
    requireUnchangedRequest() {}, opencodeChildEnv: env => env, snapshotEnvironment: (_snapshot, env) => env,
    providerCredentialNames: () => [], isRateLimited: () => true, taskAnswer: () => null,
    runOnceAsync: async options => { models.push(options.model); return { exitCode: models.length === 1 ? 1 : 0 } },
  })
  await runTask({ id: 'one' }, { ...options, pool: { signal: { throwIfAborted() {} }, abort(error) { throw error } } }, '/synthetic', {})
  return { envelope: models[0], envelopeRetry: models[1] }
}

function opinionModels(runtime) {
  let secondOpinion
  const { runCodex, opusStream } = runtime.functions('lib/second-opinion-core.mjs', ['runCodex', 'opusStream'], {
    CODEX_OUTPUT_LIMIT_BYTES: 1, OPUS_EFFORT: binding(runtime.source('lib/second-opinion-core.mjs'), 'OPUS_EFFORT', runtime.imports), resolveLaneSandbox() {}, codexLifecycle: () => ({}),
    launchCodex: (_state, { companionArgs }) => { secondOpinion = companionArgs[companionArgs.indexOf('--model') + 1]; return true },
    codexLaunchError: (_state, error) => { throw error }, secondOpinionPrompt: () => 'check',
  })
  runCodex({ env: runtime.env, adapter: { createCodexBrokerOwnership: () => ({}) } })
  const claude = opusStream(request => request.options, {}, 'check', runtime.env)
  return { secondOpinion, claudeOpinion: claude.model, claudeEffort: claude.effort }
}

function hookAndObserver(runtime, prompt) {
  const file = 'wt-envelope-intercept-hook.mjs'
  const DEFAULT_MODEL = runtime.source(file).includes('const DEFAULT_MODEL') ? binding(runtime.source(file), 'DEFAULT_MODEL', runtime.imports) : undefined
  const { chosenModel } = runtime.functions(file, ['directive', 'chosenModel'], { DEFAULT_MODEL })
  return { observer: binding(runtime.source('wt-observer.mjs'), 'observerModel', runtime.imports), intercept: chosenModel(prompt) }
}

export async function entryPointModels(runtime, { argv = [], prompt = 'check' } = {}) {
  return { ...await verifierModels(runtime, argv), ...await envelopeModels(runtime, argv),
    ...hookAndObserver(runtime, prompt), ...opinionModels(runtime) }
}

export function profileModels(runtime) {
  const result = {}
  for (const consent of ['true', 'false']) {
    for (const hard of [false, true]) {
      const profile = runtime.profiles.resolveExecutorProfile({ worktree: '/synthetic', route: 'FULL', hard,
        env: runtime.env, resolveConsentImpl: () => ({ outcome: consent }) })
      for (const [role, model] of Object.entries(profile.models)) result[`${consent}.${hard}.${role}`] = model
      for (const field of ['executor', 'executors', 'modelSources', 'variants', 'variantOrigins']) result[`${consent}.${hard}.${field}`] = profile[field]
    }
  }
  for (const [role, model] of Object.entries(runtime.profiles.resolvePilotModels({ env: runtime.env }))) {
    result[role] = model.value
    result[`${role}.details`] = Object.fromEntries(Object.entries(model).filter(([key]) => key !== 'value'))
  }
  return result
}
