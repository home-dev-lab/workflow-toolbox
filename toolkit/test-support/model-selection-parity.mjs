import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { sourceFunctions } from './source-functions.mjs'
import { resolveWorkflowToolboxOption } from '../../plugin/bin/lib/plugin-options.mjs'
import { EXECUTOR_DEFAULTS } from '../../plugin/bin/lib/executor-defaults.mjs'

const fixture = new URL('../packages/build/test/fixtures/model-selection-before.mjs.txt', import.meta.url)
const source = readFileSync(fixture, 'utf8').replace(/from '([^']+)'/g, (_, specifier) => `from '${new URL(specifier, fixture).href}'`)
const before = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const variants = await import('../../plugin/bin/lib/lane-model-allowlist.mjs')
const verifier = await import('../../plugin/bin/wt-opencode-verify.mjs')

export const DECLARED_DEFAULT_CHANGES = Object.freeze({
  verifier: ['openai/gpt-6-sol', 'openai/gpt-6.1-sol'],
  verifierRetry: ['openai/gpt-6-sol', 'openai/gpt-6.1-sol'],
  observer: ['openai/gpt-5.4', 'openai/gpt-6-luna'],
  intercept: ['openai/gpt-5.4', 'openai/gpt-6-luna'],
  directoryProbe: ['openai/gpt-5', 'openai/gpt-6-luna'],
  secondOpinion: ['gpt-6-astra', 'gpt-6.3-astra'],
  executorHardCritic: ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  executorReview: ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  executorRefutation: ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
})

export function assertDeclaredSelection(site, oldValue, newValue) {
  const expected = DECLARED_DEFAULT_CHANGES[site]
  if (expected) assert.deepEqual([oldValue, newValue], expected, `${site}: default change must match its declaration`)
  else assert.equal(newValue, oldValue, `${site}: undeclared default change`)
}

function recorded(run) {
  const trace = []
  const watch = (value, label) => new Proxy(value, {
    get(target, key, receiver) { trace.push(`${label}:get:${String(key)}`); return Reflect.get(target, key, receiver) },
    getOwnPropertyDescriptor(target, key) { trace.push(`${label}:own:${String(key)}`); return Reflect.getOwnPropertyDescriptor(target, key) },
  })
  try { return { value: run(trace, watch), trace } }
  catch (error) { return { error: { name: error.name, message: error.message }, trace } }
}

function variantCase(run, role, model, plugin, envValue, settingsValue) {
  return recorded((trace, watch) => {
    const key = `WT_${role === 'code' || role === 'critic' || role === 'review' || role === 'refutation' ? `EXECUTOR_${role.toUpperCase()}` : 'PILOT'}_VARIANT`
    const bag = value => value === undefined ? {} : { [key]: value }
    return run(role, model, { env: watch(bag(envValue), 'env'), settingsEnv: watch(bag(settingsValue), 'settings'),
      readPluginOption(option) { trace.push(`plugin:${option}`); return watch(plugin, 'plugin') } })
  })
}

function compareVariants(current) {
  let count = 0
  for (const role of ['code', 'critic', 'review', 'refutation', 'pilot', 'unknown']) {
    for (const model of ['openai/gpt-5.6-sol', 'openai/gpt-5.6-luna', 'openai/custom', 'opus', '', null]) {
      for (const plugin of [{ present: false }, { present: true, value: 'medium' }, { present: true, value: '' }]) {
        for (const env of [undefined, '', 'high', 'max', 'invalid', 1]) {
          for (const settings of [undefined, 'low']) {
            assert.deepEqual(variantCase(current, role, model, plugin, env, settings), variantCase(before.resolveRoleVariant, role, model, plugin, env, settings), 'variant extraction must preserve outputs, errors and property-read order')
            count++
          }
        }
      }
    }
  }
  return count
}

function compareArgs(current, configDir) {
  const prefix = ['--dir', '/synthetic', '--id', 'one', '--stdin']
  const cases = [[], prefix, ['--dir'], ['--unknown'], [...prefix, '--task-file', 'task'], [...prefix, '--model'],
    ...['--dir', '--task-file', '--id', '-m', '--model', '--fallback-model', '--variant'].flatMap(flag => [
      [...prefix, flag, 'custom'], [...prefix, flag], [...prefix, flag, '', flag, 'second'],
    ])]
  let count = 0
  for (const argv of cases) {
    for (const model of [undefined, '', 'legacy']) {
      const run = fn => recorded((_trace, watch) => fn(watch(argv, 'argv'), watch({ CLAUDE_CONFIG_DIR: configDir, OPENCODE_MODEL: model }, 'env')))
      const oldResult = run(before.parseArgs), newResult = run(current)
      if (oldResult.value && newResult.value && usesVerifierDefault(argv, model)) {
        assertDeclaredSelection('verifier', oldResult.value.model, newResult.value.model)
        oldResult.value.model = newResult.value.model
      }
      // Resolution adds settings reads; compare parser outputs/errors separately from variant traces.
      assert.deepEqual({ value: newResult.value, error: newResult.error }, { value: oldResult.value, error: oldResult.error }, 'argument selection must preserve outputs and errors except declared defaults')
      count++
    }
  }
  return count
}

function usesVerifierDefault(argv, legacy) {
  if (legacy) return false
  return !argv.includes('-m') && !argv.includes('--model') || ['-m', '--model'].includes(argv.at(-1))
}

export function compareModelSelection(configDir, current = {}) {
  return { variants: compareVariants(current.resolveRoleVariant ?? variants.resolveRoleVariant),
    arguments: compareArgs(current.parseArgs ?? verifier.parseArgs, configDir) }
}

export function compareEntryPointDefaults(env) {
  const resolveOption = key => resolveWorkflowToolboxOption(key, { env })
  const plugin = relative => new URL(`../../plugin/bin/${relative}`, import.meta.url)
  const observer = readFileSync(plugin('wt-observer.mjs'), 'utf8').match(/^const observerModel = (.+)$/m)[1]
  assertDeclaredSelection('observer', 'openai/gpt-5.4', runInNewContext(observer, { resolveWorkflowToolboxOption: resolveOption }))
  const hook = sourceFunctions(plugin('wt-envelope-intercept-hook.mjs'), ['directive', 'chosenModel'], { resolveWorkflowToolboxOption: resolveOption })
  assertDeclaredSelection('intercept', 'openai/gpt-5.4', hook.chosenModel('check facts'))
  const probe = sourceFunctions(new URL('../../probes/host-platform/opencode-dir-spelling.mjs', import.meta.url), ['measure'], {
    isolatedEnv: () => ({}), runToFile: (_command, args) => ({ raw: args }), command: 'fixture', prefix: [],
    resolveWorkflowToolboxOption: resolveOption, join: (...parts) => parts.join('/'), root: '/synthetic',
    storeRows: () => ({}), pathReading: () => ({}), realpathSync: { native() {} }, directoryLogs: () => [],
  })
  const args = probe.measure('/synthetic', 0).output
  assertDeclaredSelection('directoryProbe', 'openai/gpt-5', args[args.indexOf('--model') + 1])
  assertDeclaredSelection('executorHardCritic', 'openai/gpt-6-astra', EXECUTOR_DEFAULTS['gpt-lane'].hard.critic)
  for (const tier of ['standard', 'hard']) {
    assertDeclaredSelection('executorReview', 'openai/gpt-6-astra', EXECUTOR_DEFAULTS['gpt-lane'][tier].review)
    assertDeclaredSelection('executorRefutation', 'openai/gpt-6-astra', EXECUTOR_DEFAULTS['gpt-lane'][tier].refutation)
    assertDeclaredSelection('implementation', 'openai/gpt-6.1-sol', EXECUTOR_DEFAULTS['gpt-lane'][tier].code)
  }
  return 10
}
