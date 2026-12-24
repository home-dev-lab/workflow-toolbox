import { expect, it } from 'vitest'
import { lintWorkflowSource } from '../src/lint.js'

it('rejects imports in a composer template without reading repository files', () => {
  const result = lintWorkflowSource('const meta = { name: "fixture" };\nimport fs from "node:fs";')
  expect(result.errors.length).toBeGreaterThan(0)
})
