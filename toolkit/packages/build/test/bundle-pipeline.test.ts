import { beforeEach, expect, it, vi } from 'vitest'
import { bundlePipeline } from '../src/bundle-pipeline.js'

const dependencies = vi.hoisted(() => ({ readFile: vi.fn(), build: vi.fn() }))
vi.mock('node:fs/promises', () => ({ readFile: dependencies.readFile }))
vi.mock('esbuild', () => ({ build: dependencies.build }))
const spec = { goal: 'synthetic λ pipeline', projectDir: '/repo', stages: [{ name: 'plan', workflow: 'plan.js' }] }
beforeEach(() => {
  dependencies.readFile.mockReset().mockResolvedValue('export default pipeline')
  dependencies.build.mockReset().mockResolvedValue({ errors: [], outputFiles: [{ text: `var __wtp = { default: { spec: ${JSON.stringify(spec)} } }` }] })
})
it('emits pretty-printed JSON matching the extracted spec', async () => {
  const result = await bundlePipeline({ entry: '/fixture/pipeline.ts' })
  expect(JSON.parse(result.json)).toEqual(result.spec)
  expect(result.json).toBe(JSON.stringify(spec, null, 2))
})
it('bytes equals the UTF-8 byte length rather than the character count', async () => {
  const result = await bundlePipeline({ entry: '/fixture/pipeline.ts' })
  expect(result.bytes).toBe(Buffer.byteLength(result.json))
  expect(result.bytes).toBeGreaterThan(result.json.length)
})
it('serializes spec data without inventing module linkage', async () => {
  const result = await bundlePipeline({ entry: '/fixture/pipeline.ts' })
  expect(JSON.parse(result.json)).toEqual(spec)
  expect(Object.keys(JSON.parse(result.json))).toEqual(Object.keys(spec))
})
it('rejects a root definePipeline import before compiling', async () => {
  dependencies.readFile.mockResolvedValue("import { definePipeline } from '@workflow-toolbox/build'")
  await expect(bundlePipeline({ entry: '/fixture/pipeline.ts' })).rejects.toThrow(/define-pipeline/)
  expect(dependencies.build).not.toHaveBeenCalled()
})
it.each([['no default export', {}], ['default missing spec', { default: {} }]])('rejects %s', async (_name, value) => {
  dependencies.build.mockResolvedValue({ errors: [], outputFiles: [{ text: `var __wtp = ${JSON.stringify(value)}` }] })
  await expect(bundlePipeline({ entry: '/fixture/pipeline.ts' })).rejects.toThrow(/export default definePipeline/)
})
it('rejects a bare invalid spec default export through the real parser', async () => {
  dependencies.build.mockResolvedValue({ errors: [], outputFiles: [{ text: 'var __wtp = { default: { spec: { goal: 42, stages: [] } } }' }] })
  await expect(bundlePipeline({ entry: '/fixture/pipeline.ts' })).rejects.toThrow(/round-trip/)
})
