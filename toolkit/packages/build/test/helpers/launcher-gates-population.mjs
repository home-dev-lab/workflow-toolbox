import { test as nodeTest } from 'node:test'

const integrations = new Set([
  'one-shot completion publishes while the reader journal is locked; same cwd runs stay distinct',
  'suite-lock publishes a child exit 75 and strips nested run-gate identity',
  'suite-lock actual park yields do not publish completions',
  'missing owner session is explicit and the CLI waiter still receives the event',
  'completed launcher gate events fall back to main through the existing orphan sweep',
  'suite-lock overlapping park state belongs to call 0',
  'suite-lock overlapping park state belongs to call 1',
])
let integration = false
export const launcherGateIntegrationMode = () => integration
export async function integrationCases() {
  integration = true
  await import('../launcher-gates.node.test.mjs')
}
export function test(title, ...args) {
  if (integrations.has(title) === integration) return nodeTest(title, ...args)
}
