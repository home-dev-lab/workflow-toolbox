import assert from 'node:assert/strict'
import { suiteEntrypointUnit } from './launcher-gates-suite-unit.mjs'

export async function assertSuiteImportIdentity(mutate = source => source) {
  const { loaded, process, completed } = suiteEntrypointUnit({
    env: { WT_LAUNCHER_AGENT: 'fixture-launcher' }, mutate, realRouting: true,
  })
  await loaded.evaluated
  assert.equal(typeof loaded.runSuiteLockCliEntrypoint, 'function')
  assert.equal(process.env.WT_LAUNCHER_AGENT, 'fixture-launcher', 'import must preserve the caller launcher identity')
  assert.deepEqual(completed, [])
}
