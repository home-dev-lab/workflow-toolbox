import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findJournal, scannedProjectDir } from '../src/source.js'

// Unit fixtures own a private temporary root and a fresh directory per case.
// Both configDir and cwd are explicit: literal-path resolution and project
// discovery never consult the operator's configuration or working directory.

const JOURNAL = JSON.stringify({ status: 'completed', agents: [] })

const fixtureRoot = mkdtempSync(join(tmpdir(), 'wt-source-test-'))
let configDir = fixtureRoot
let journalPath: string

function writeJournal(configDir: string): string {
  const wfDir = join(configDir, 'projects', '-some-project', 'sess-1', 'workflows')
  mkdirSync(wfDir, { recursive: true })
  const journalPath = join(wfDir, 'wf_pathtest.json')
  writeFileSync(journalPath, JOURNAL)
  return journalPath
}

beforeEach(() => {
  configDir = mkdtempSync(join(fixtureRoot, 'case-'))
  journalPath = writeJournal(configDir)
})

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true })
})

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

describe('findJournal — literal journal path', () => {
  it('resolves an existing wf_*.json path directly, bypassing project discovery', () => {
    const r = findJournal(journalPath, { configDir: join(configDir, 'missing-config'), cwd: configDir })
    expect(r).not.toBeNull()
    expect(r!.path).toBe(journalPath)
    expect(r!.runId).toBe('wf_pathtest')
    expect(r!.sessionId).toBe('sess-1')
    expect(r!.text).toBe(JOURNAL)
  })

  it('returns null for a path that does not exist', () => {
    const r = findJournal(join(configDir, 'missing', 'wf_nope.json'), { configDir, cwd: configDir })
    expect(r).toBeNull()
  })
})

describe('scannedProjectDir', () => {
  it('derives the project dir from cwd when no project is given', () => {
    const dir = scannedProjectDir({ configDir, cwd: '/some/project' })
    expect(dir).toBe(join(configDir, 'projects', '-some-project'))
  })

  it('uses the explicit project slug when given', () => {
    const dir = scannedProjectDir({ configDir, project: '-explicit-slug', cwd: configDir })
    expect(dir).toBe(join(configDir, 'projects', '-explicit-slug'))
  })
})
