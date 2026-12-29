// Replay the committed hello artifact without invoking the bundler or a real timer.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { FakeRuntime } from '@workflow-toolbox/runtime'
import { SANDBOX_GLOBAL_NAMES } from '../src/bundle.js'

const artifact = readFileSync(new URL('./golden/wt-fixture-hello.js', import.meta.url), 'utf8')
const body = artifact.slice(artifact.indexOf('var __wt ='))
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...params: unknown[]) => Promise<unknown>

async function replay(arg: string, response: string) {
  const rt = new FakeRuntime({ responses: [response] })
  const fn = new AsyncFunction(...SANDBOX_GLOBAL_NAMES, 'args', body)
  const output = await fn(rt.agent, rt.parallel, rt.pipeline, rt.phase.bind(rt),
    rt.log.bind(rt), rt.budget, rt.workflow, JSON.stringify(arg))
  return { rt, output }
}

it('returns the committed hello workflow greeting', async () => {
  const { output } = await replay('world', 'Hello, world!')
  expect(output).toEqual({ greeting: 'Hello, world!' })
})

it('records exactly one agent call with label hello', async () => {
  const { rt } = await replay('test-input', 'Hi!')
  expect(rt.calls).toHaveLength(1)
  expect(rt.calls[0]?.opts?.label).toBe('hello')
})

it('decodes the JSON argument before building the prompt', async () => {
  const { rt } = await replay('sample-input', 'response')
  expect(rt.calls[0]?.prompt.endsWith('say hello to sample-input')).toBe(true)
  expect(rt.calls[0]?.prompt).not.toContain('"sample-input"')
})
