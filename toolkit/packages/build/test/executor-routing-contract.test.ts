import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const repo = (path: string) => readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8')

type Resolve = (key: string, options: { env: Record<string, string>; settingsEnv: Record<string, string> }) => { value: string; source: string }

// The default of each model option with no plugin option, environment or settings value set.
async function unsetModelDefault(key: string) {
  const options = new URL('../../../../plugin/bin/lib/plugin-options.mjs', import.meta.url)
  const { resolveWorkflowToolboxOption } = (await import(options.href)) as { resolveWorkflowToolboxOption: Resolve }
  const env = { CLAUDE_CONFIG_DIR: fileURLToPath(new URL('./fixtures/no-such-config-dir', import.meta.url)) }
  return resolveWorkflowToolboxOption(key, { env, settingsEnv: {} })
}

it('keeps the volume envelope on Luna and the verifier on Sol, including both agent copies', async () => {
  const envelope = await unsetModelDefault('opencode_envelope_model')
  const fallback = await unsetModelDefault('opencode_envelope_fallback_model')
  const verifier = await unsetModelDefault('opencode_verify_model')
  expect(envelope).toEqual({ value: expect.stringMatching(/^openai\/gpt-[\d.]+-luna$/), source: 'default' })
  expect(fallback).toEqual(envelope)
  expect(verifier).toEqual({ value: expect.stringMatching(/^openai\/gpt-[\d.]+-sol$/), source: 'default' })
  const bridge = repo('plugin/bin/wt-opencode-envelope.mjs')
  expect(bridge).toContain("resolveWorkflowToolboxOption('opencode_envelope_model', { explicit: opts.model }).value")
  expect(bridge).toContain("resolveWorkflowToolboxOption('opencode_envelope_fallback_model', { explicit: opts.fallbackModel }).value")
  expect(repo('plugin/bin/wt-opencode-verify.mjs')).toContain("resolveWorkflowToolboxOption('opencode_verify_model', { env, explicit: options.model }).value")
  const canonical = repo('plugin/agents/opencode-envelope.md')
  expect(repo('plugin/launch-agents/agents/opencode-envelope.md')).toBe(canonical)
  expect(canonical).toContain(`default model \`${envelope.value}\``)
  expect(canonical).toContain(`script defaults to \`${envelope.value}\``)
})

it('documents override precedence, hard routing and per-model efforts without unsupported version attribution', () => {
  const changes = repo('plugin/CHANGELOG.md').split('## [0.188.1]')[0]!
  expect(changes).toContain('An effort explicitly saved in plugin options still wins over the new family bases.')
  expect(changes).toContain('Refutation moves from `xhigh` to `medium`')
  const runner = repo('plugin/autonomy/PILOT-RUNNER.md')
  expect(runner).toContain('hard critic, review and refutation use `openai/gpt-6-astra`')
  expect(runner).toContain('at `medium`, hard code `opus` at `medium`')
  const routing = repo('plugin/skills/workflow-composer/references/model-and-agent-routing.md')
  expect(routing).toContain('`openai/gpt-5.6-luna` accepts `none`…`xhigh`')
  expect(routing).toContain('`openai/gpt-6-astra` accept `none`…`max`')
  expect(routing).not.toContain('opencode 1.18.4')
})
