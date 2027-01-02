import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { lintWorkflowSource } from '../src/lint.js'

const guidePath = fileURLToPath(new URL('../../../../docs/public/assistants-and-workflows.md', import.meta.url))
const guide = existsSync(guidePath) ? readFileSync(guidePath, 'utf8') : ''
const sketches = [...guide.matchAll(/```js\n([\s\S]*?)```/g)].map(match => match[1]!)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) =>
  (...args: unknown[]) => Promise<unknown>

async function executeSketch(source: string, rejectAt = -1, missingAt = -1) {
  const calls: string[] = []
  const agent = async (prompt: string) => {
    calls.push(prompt)
    if (calls.length === missingAt) return null
    return calls.length % 2 === 0 ? { approved: calls.length !== rejectAt } : { draft: 'fixture' }
  }
  const run = new AsyncFunction('args', 'agent', source.replace('export const meta', 'const meta'))
  return { result: await run({ items: ['first', 'second'] }, agent), calls }
}

describe('public guide — assistants and workflows', () => {
  it('contains three executable workflow sketches', () => {
    expect(sketches, 'three worked examples must contain real workflow source').toHaveLength(3)
  })
  it('is linked from workflow-composer', () => {
    const skill = readFileSync(new URL('../../../../plugin/skills/workflow-composer/SKILL.md', import.meta.url), 'utf8')
    expect(skill).toContain('docs/public/assistants-and-workflows.md')
  })
  it.each(sketches.map((source, index) => ({ source, index })))('validates sketch $index', ({ source }) => {
    expect(lintWorkflowSource(source).errors).toEqual([])
  })
})

describe('guide sketches — checks gate every item', () => {
  it.each(sketches.map((source, index) => ({ source, index })))('checks both items in sketch $index', async ({ source }) => {
    const { result, calls } = await executeSketch(source)
    expect(calls).toHaveLength(4)
    expect(calls[1]).toContain('fixture')
    expect(calls[3]).toContain('fixture')
    expect(result).toEqual([{ draft: 'fixture' }, { draft: 'fixture' }])
  })
  it.each(sketches)('stops on a rejected check', async source => {
    await expect(executeSketch(source, 2)).rejects.toThrow('Check failed')
  })
  it.each(sketches)('stops on a missing draft or check', async source => {
    await expect(executeSketch(source, -1, 1)).rejects.toThrow('Missing draft')
    await expect(executeSketch(source, -1, 2)).rejects.toThrow('Check failed')
  })
})
