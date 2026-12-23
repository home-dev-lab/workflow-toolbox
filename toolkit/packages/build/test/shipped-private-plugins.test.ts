import { describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGINS = ['wt-secret-guard']
const PRIVATE_HOME_PATH = /\/home\/doublefx/
const PRIVATE_ID = /(?<!\d)\d{19}(?!\d)/

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield path
  }
}

describe('shipped private plugins', () => {
  it('contains no machine-specific home path or private 19-digit identifier', () => {
    const hits: string[] = []
    for (const plugin of PLUGINS) for (const file of files(join(REPO_ROOT, 'plugins', plugin))) {
      const text = readFileSync(file, 'utf8')
      if (PRIVATE_HOME_PATH.test(text) || PRIVATE_ID.test(text)) hits.push(relative(REPO_ROOT, file))
    }
    expect(hits).toEqual([])
  })
})

describe('shipped private plugin path derivation', () => {
  // On Windows a file URL's pathname retains a leading slash before the drive.
  it('derives file paths from import.meta.url with fileURLToPath, never URL.pathname', () => {
    const hits: string[] = []
    for (const plugin of PLUGINS) for (const file of files(join(REPO_ROOT, 'plugins', plugin))) {
      if (/import\.meta\.url\)\.pathname/.test(readFileSync(file, 'utf8'))) hits.push(relative(REPO_ROOT, file))
    }
    expect(hits).toEqual([])
  })
})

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
    sandbox.load(join(REPO_ROOT, 'plugins/wt-secret-guard/hooks/selftest-isolation.test.mjs'))
    expect(cases).toHaveLength(8)
    for (const entry of cases) await entry.run()
  } finally { vi.useRealTimers() }
})
