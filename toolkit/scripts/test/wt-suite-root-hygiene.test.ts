// Exercise the umbrella-root policy in a case-owned directory, never the operator's HOME.
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), statSync: vi.fn(actual.statSync) }
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ALLOWED = new Set([
  'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', 'docs', 'opencode', 'reports',
  'workflow-observatory', 'workflow-toolbox', 'worktrees',
])
const BACKUP_RE = /^CLAUDE(\.local)?\.md\.bak-\d{8}-\d{4}$/

function isAllowed(name: string): boolean {
  if (ALLOWED.has(name)) return true
  if (BACKUP_RE.test(name)) return true
  if (name.startsWith('.')) return true
  return false
}

function sweepRoot(root: string) {
  return readdirSync(root)
    .filter((name) => !isAllowed(name))
    .map((name) => ({ name, mtime: statSync(join(root, name)).mtime }))
}

function fixture(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'wt-root-hygiene-'))
  roots.push(root)
  for (const name of names) mkdirSync(join(root, name))
  return root
}

it('has no unexpected entries in a root containing every documented directory and instruction file', () => {
  const root = fixture(['docs', 'opencode', 'reports', 'workflow-observatory', 'workflow-toolbox', 'worktrees', '.idea', '.claude'])
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', '.gitignore', 'CLAUDE.md.bak-20260723-1356', 'CLAUDE.local.md.bak-20260723-1406']) {
    writeFileSync(join(root, name), 'fixture')
  }
  expect(sweepRoot(root)).toEqual([])
})

it.each(['wt-hygiene-guard-selftest', 'tsx-1000', 'node-compile-cache', 'prov-example', 'cap-reg-example'])(
  'flags a fabricated intruder directory and retains its exact timestamp: %s', name => {
    const root = fixture(['docs', name])
    utimesSync(join(root, name), 1_800_000_000, 1_800_000_000)
    expect(sweepRoot(root)).toEqual([{ name, mtime: new Date('2027-01-15T08:00:00.000Z') }])
  },
)

it.each(['CLAUDE.md.bak-20260723-1356', 'CLAUDE.local.md.bak-20260723-1406', '.hidden', 'docs'])(
  'accepts the exact backup grammar, hidden state, or a named directory: %s', name => {
    expect(sweepRoot(fixture([name]))).toEqual([])
  },
)

it.each(['xCLAUDE.md.bak-20260723-1356', 'CLAUDE.md.bak-20260723-1356x', 'CLAUDE.md.bak-2026072-1356', 'CLAUDE.md.bak-20260723-135', 'CLAUDE.other.md.bak-20260723-1356', 'docs-extra'])(
  'does not exempt near-matching names: %s', name => {
    expect(sweepRoot(fixture([name])).map(entry => entry.name)).toEqual([name])
  },
)
