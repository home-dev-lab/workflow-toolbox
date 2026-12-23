import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { moduleSandbox } from './helpers/module-sandbox.ts'

export function assertSuiteImportIdentity(mutate = source => source) {
  const entry = new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url)
  const source = mutate(readFileSync(entry, 'utf8'))
  const modules = Object.fromEntries([...source.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)].map(match => [match[1], {}]))
  const env = { WT_LAUNCHER_AGENT: 'fixture-launcher' }, completed = []
  modules['./lib/host/entry-guard.mjs'] = { isInvokedDirectly: () => false }
  modules['./lib/launcher-routing.mjs'] = { publishLauncherCompletion: event => completed.push(event) }
  // Module evaluation needs no host behavior: subcommands are exercised elsewhere.
  const loaded = moduleSandbox(modules, { process: { env } }, () => source).load(entry)
  assert.equal(typeof loaded.runSuiteLockCliEntrypoint, 'function')
  assert.equal(env.WT_LAUNCHER_AGENT, 'fixture-launcher', 'import must preserve the caller launcher identity')
  assert.deepEqual(completed, [])
}
