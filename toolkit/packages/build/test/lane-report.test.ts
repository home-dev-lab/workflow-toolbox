import { files, process } from './helpers/hook-unit-host.mjs'
const { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = files
const tmpdir = () => '/tmp'
import { virtualFixturePaths } from '../../../test-support/fixture-paths.mjs'
const { join } = virtualFixturePaths
import { afterEach, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { unitHost } from './helpers/unit-host.mjs'
const { laneRunStartMs, resolveLaneReport, standardLaneReport } = unitHost({ fs: files }).load(
  fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-report.mjs', import.meta.url))) as {
    laneRunStartMs: (record: unknown) => number
    resolveLaneReport: (root: string, start: number) => unknown
    standardLaneReport: (root: string) => string | null
  }

// Whole seconds, so the exact-cutoff fixture survives the seconds-based utimes conversion.
const NOW = Date.UTC(2026, 0, 15, 12)
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) { chmodSync(join(root, '.lane'), 0o755); rmSync(root, { recursive: true, force: true }) } })

function worktree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lane-report-'))); roots.push(root)
  mkdirSync(join(root, '.lane'))
  return root
}
function laneFile(root: string, name: string, offsetMs: number) {
  const file = join(root, '.lane', name); const at = new Date(NOW + offsetMs)
  writeFileSync(file, 'report'); utimesSync(file, at, at)
  return file
}
const NONE = { status: 'none', searched: ['.lane/report.md', '.lane/*report*.md'], older: null }

describe('resolveLaneReport: candidate selection', () => {
  it('names the newest report by modification time, not by name', () => {
    const root = worktree(); laneFile(root, 'a-report-r9.md', -60_000); const newest = laneFile(root, 'a-report-r1.md', -10_000)
    expect(resolveLaneReport(root, NOW - 120_000)).toEqual({ status: 'present', path: newest })
  })
  it('keeps a report written within 2 s before launch and drops one written 2.5 s before', () => {
    const root = worktree(); const kept = laneFile(root, 'kept-report.md', -1_500)
    expect(resolveLaneReport(root, NOW)).toEqual({ status: 'present', path: kept })
    rmSync(kept); const dropped = laneFile(root, 'dropped-report.md', -2_500)
    expect(resolveLaneReport(root, NOW)).toEqual({ ...NONE, older: dropped })
  })
  it('counts a report modified exactly at the cutoff', () => {
    const root = worktree(); const file = laneFile(root, 'edge-report.md', -2_000)
    expect(resolveLaneReport(root, NOW)).toEqual({ status: 'present', path: file })
  })
  it('matches report names case-insensitively and skips dotfiles', () => {
    const root = worktree(); laneFile(root, '.hidden-report.md', -1_000); const upper = laneFile(root, 'X-REPORT.MD', -5_000)
    expect(resolveLaneReport(root, NOW - 60_000)).toEqual({ status: 'present', path: upper })
  })
  it.skipIf(process.platform === 'win32')('ignores a directory and a symbolic link named like a report', () => {
    const root = worktree(); mkdirSync(join(root, '.lane', 'dir-report.md'))
    const target = laneFile(root, 'target.txt', -1_000); symlinkSync(target, join(root, '.lane', 'link-report.md'))
    expect(resolveLaneReport(root, NOW - 60_000)).toEqual(NONE)
  })
})

describe('resolveLaneReport: precedence and directory states', () => {
  it('prefers a fresh .lane/report.md over a newer named report', () => {
    const root = worktree(); const standard = laneFile(root, 'report.md', -30_000); laneFile(root, 'x-report.md', -5_000)
    expect(resolveLaneReport(root, NOW - 60_000)).toEqual({ status: 'present', path: standard })
  })
  it('breaks an mtime tie toward the later round by numeric name order', () => {
    const root = worktree(); laneFile(root, 'a-report-r2.md', -5_000); const later = laneFile(root, 'a-report-r10.md', -5_000)
    expect(resolveLaneReport(root, NOW - 60_000)).toEqual({ status: 'present', path: later })
  })
  it('applies no cutoff when the start is unknown', () => {
    const root = worktree(); const old = laneFile(root, 'old-report.md', -3_600_000)
    expect(resolveLaneReport(root, Number.NaN)).toEqual({ status: 'present', path: old })
  })
  it('reads none when .lane does not exist', () => {
    const root = worktree()
    expect(resolveLaneReport(join(root, 'missing'), NOW)).toEqual(NONE)
  })
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reads unknown, never none, when .lane cannot be read', () => {
    const root = worktree(); laneFile(root, 'report.md', -1_000); chmodSync(join(root, '.lane'), 0o000)
    expect(resolveLaneReport(root, NOW - 60_000)).toMatchObject({ status: 'unknown', error: 'EACCES' })
    chmodSync(join(root, '.lane'), 0o444)
    expect(resolveLaneReport(root, NOW - 60_000)).toMatchObject({ status: 'unknown', error: 'EACCES' })
  })
})

describe('laneRunStartMs', () => {
  it('uses launchedAt, else the launch time in a <pid>-<ms> runId, else NaN', () => {
    expect(laneRunStartMs({ launchedAt: '2026-11-12T20:40:10.637Z', runId: '1-5' })).toBe(Date.parse('2026-11-12T20:40:10.637Z')) // float-exact: Date.parse yields integer milliseconds
    expect(laneRunStartMs({ launchedAt: 'not a date', runId: '1916911-1794515997264' })).toBe(1794515997264) // float-exact: parsed integer from the runId
    expect(laneRunStartMs({ runId: 'custom' })).toBeNaN()
    expect(laneRunStartMs(null)).toBeNaN()
  })
})

describe('standardLaneReport', () => {
  it.skipIf(process.platform === 'win32')('returns .lane/report.md whatever its age, and null for a link or a missing file', () => {
    const root = worktree(); expect(standardLaneReport(root)).toBeNull()
    const target = laneFile(root, 'target.txt', 0); symlinkSync(target, join(root, '.lane', 'report.md'))
    expect(standardLaneReport(root)).toBeNull()
    rmSync(join(root, '.lane', 'report.md')); const old = laneFile(root, 'report.md', -3_600_000)
    expect(standardLaneReport(root)).toBe(old)
  })
})

it.each([1768478400000, 1800014400000])('keeps cutoff equality and either side at synthetic instant %s', (now) => {
  const root = worktree()
  for (const offset of [-2001, -2000, -1999]) {
    const file = join(root, '.lane', 'edge-report.md')
    writeFileSync(file, 'report')
    const at = new Date(now + offset); utimesSync(file, at, at)
    expect(resolveLaneReport(root, now)).toEqual(offset < -2000 ? { ...NONE, older: file } : { status: 'present', path: file })
  }
})
