import { beforeEach, describe, it, expect, vi } from 'vitest'

// Importing the pure policy must not start esbuild or read an entry file.
const compiler = vi.hoisted(() => ({ build: vi.fn(), readFile: vi.fn() }))
vi.mock('esbuild', () => ({ build: compiler.build }))
vi.mock('node:fs/promises', () => ({ readFile: compiler.readFile }))
import { bundleWorkflow, SANDBOX_GLOBAL_NAMES, sizeWarnings } from '../src/bundle.js'

const syntheticIife = 'var __wt = { default: { meta: { name: "café-🦉", description: "fixture" }, run() {} } };\n'
beforeEach(() => {
  compiler.readFile.mockReset().mockImplementation(() => { throw new Error('unexpected filesystem dependency') })
  compiler.build.mockReset().mockImplementation(() => { throw new Error('unexpected compiler dependency') })
})
function syntheticCompiler(text = `"use strict";\n${syntheticIife}`) {
  compiler.readFile.mockResolvedValue('export default fixture')
  compiler.build.mockResolvedValue({ errors: [], outputFiles: [{ text }] })
}
const assemble = (minify = false) => bundleWorkflow({ entry: '/fixture/entry.workflow.ts', minify })

it('emits code where meta statement is the FIRST statement', async () => {
  syntheticCompiler()
  expect((await assemble()).code.trimStart()).toMatch(/^export const meta = \{/)
})
it('emitted code ends with the glue block', async () => {
  syntheticCompiler()
  expect((await assemble()).code.trimEnd()).toMatch(/return await __wt\.default\.run\(__rt,/)
})
it('bytes equals Buffer.byteLength(code), including Unicode', async () => {
  syntheticCompiler()
  const result = await assemble()
  expect(result.bytes).toBe(Buffer.byteLength(result.code))
  expect(result.bytes).toBeGreaterThan(result.code.length)
})
it('parts.metaStatement + parts.iife + parts.glue assembles to code', async () => {
  syntheticCompiler()
  const result = await assemble()
  expect(result.parts.metaStatement + '\n' + result.parts.iife + result.parts.glue).toBe(result.code)
  expect(result.parts.iife).toBe(syntheticIife)
})
it('parts.metaStatement starts with export const meta', async () => {
  syntheticCompiler()
  expect((await assemble()).parts.metaStatement.trimStart()).toMatch(/^export const meta = \{/)
})
it('parts.glue contains all SANDBOX_GLOBAL_NAMES names', async () => {
  syntheticCompiler()
  const { parts } = await assemble()
  for (const name of SANDBOX_GLOBAL_NAMES) expect(parts.glue).toContain(name)
})
it('rejects with actionable message about export default defineWorkflow', async () => {
  syntheticCompiler('var __wt = {};')
  await expect(assemble()).rejects.toThrow(/export default defineWorkflow/)
})
it('rejects an entry importing from the package root before compiling', async () => {
  compiler.readFile.mockResolvedValue("import { defineWorkflow } from '@workflow-toolbox/build'")
  await expect(assemble()).rejects.toThrow(/@workflow-toolbox\/build\/define/)
  expect(compiler.build).not.toHaveBeenCalled()
})
it('rejects a default export with meta but no run function', async () => {
  syntheticCompiler('var __wt = {default: {meta: {}}};')
  await expect(assemble()).rejects.toThrow(/export default defineWorkflow/)
})
it('minified output still has meta statement first', async () => {
  syntheticCompiler(`"use strict";${syntheticIife.trim()}`)
  expect((await assemble(true)).code.trimStart()).toMatch(/^export const meta = \{/)
})

describe('sizeWarnings — size policy boundary tests', () => {
  const WARN_THRESHOLD = 400 * 1024   // 409600
  const ERROR_THRESHOLD = 524288       // MAX_WORKFLOW_BYTES

  it('returns no warning/error for normal-sized artifacts', () => {
    const result = sizeWarnings(1000)
    expect(result.warning).toBeUndefined()
    expect(result.error).toBeUndefined()
  })

  it('returns no warning at exactly WARN_THRESHOLD - 1', () => {
    const result = sizeWarnings(WARN_THRESHOLD - 1)
    expect(result.warning).toBeUndefined()
    expect(result.error).toBeUndefined()
  })

  it('returns a warning at exactly WARN_THRESHOLD', () => {
    const result = sizeWarnings(WARN_THRESHOLD)
    expect(result.warning).toBeDefined()
    expect(result.error).toBeUndefined()
  })

  it('returns a warning at WARN_THRESHOLD + 1', () => {
    const result = sizeWarnings(WARN_THRESHOLD + 1)
    expect(result.warning).toBeDefined()
    expect(result.error).toBeUndefined()
  })

  it('returns no error at exactly ERROR_THRESHOLD - 1', () => {
    const result = sizeWarnings(ERROR_THRESHOLD - 1)
    expect(result.error).toBeUndefined()
  })

  it('returns an error at exactly ERROR_THRESHOLD', () => {
    const result = sizeWarnings(ERROR_THRESHOLD)
    expect(result.error).toBeDefined()
  })

  it('returns an error at ERROR_THRESHOLD + 1', () => {
    const result = sizeWarnings(ERROR_THRESHOLD + 1)
    expect(result.error).toBeDefined()
  })

  it('error message explains why (runtime silently excludes oversized)', () => {
    const result = sizeWarnings(ERROR_THRESHOLD + 100)
    expect(result.error).toMatch(/runtime|registry|disappears|silent/i)
  })

  it('warning message names the mitigation levers', () => {
    const result = sizeWarnings(WARN_THRESHOLD + 1)
    expect(result.warning).toMatch(/args|disk|split|minify/i)
  })
})
