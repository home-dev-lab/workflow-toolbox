import { expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

it('secret-guard bulk fixture isolation restores state and clock on success and failure', async () => {
  const cases: Array<{ name: string; run: () => Promise<void> }> = []
  let tokens = new Map<string, string>()
  const sandbox = moduleSandbox({
    'node:test': { test: (name: string, run: () => Promise<void>) => { cases.push({ name, run }) } },
    './token-vault.js': {
      testVaultSnapshot: () => ({ tokens: new Map(tokens) }),
      testRestoreVault: (snapshot: { tokens: Map<string, string> }) => { tokens = new Map(snapshot.tokens) },
      tokenize: (_kind: string, value: string) => { tokens.set(value, value); return value },
    },
  }, { Date })
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-15T12:00:00Z'))
  try {
    sandbox.load(join(root, 'toolkit/test-support/plugins/wt-secret-guard/hooks/selftest-isolation.test.mjs'))
    expect(cases).toHaveLength(8)
    for (const entry of cases) await entry.run()
  } finally { vi.useRealTimers() }
})
