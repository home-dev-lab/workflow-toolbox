import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { lanePrivateHost } from './helpers/lane-private-host.mjs'
import { runnerHost, windowsHost, type HostModel } from './helpers/host-model.mjs'

// The marker publication goes through an injected write/link/rename seam, so a test can cut a write
// short, let a concurrent writer publish first, or have the OS refuse a step, at an exact point.
type Step = (...args: unknown[]) => unknown
function markerFs(overrides: { writeFileSync?: Step, linkSync?: Step }) {
  return { writeFileSync: fs.writeFileSync, linkSync: fs.linkSync, openSync: fs.openSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync, ...overrides }
}
const failure = (code: string) => Object.assign(new Error(code), { code })

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// The private host gives WT_LANE_HOST_STATE=<root>/state, so a worktree's host directory is that root plus the first
// 32 hex digits of the SHA-256 of its canonical path (lowercased on a Windows or macOS host, as laneHostDir does for
// their case-insensitive file systems). The tmpdir is canonicalised as production does, by
// the native call that also expands a Windows short name (RUNNER~1), so the fixture's own worktree path is canonical.
function expectedHostDir(root: string, worktree: string, model: HostModel) {
  const key = ['win32', 'darwin'].includes(model.platform) ? worktree.toLowerCase() : worktree
  return join(root, 'state', createHash('sha256').update(key).digest('hex').slice(0, 32))
}

function fixture(name = 'worktree', model: HostModel = runnerHost()) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'lane-marker-publish-'))
  roots.push(root)
  const worktree = join(root, name)
  mkdirSync(worktree)
  const api = lanePrivateHost(root, {}, model).load('lib/host/lane-host-dir.mjs')
  const host = expectedHostDir(root, worktree, model)
  // The fixture host serves randomBytes(8) as eight bytes of its first serial number, 1.
  const staging = join(host, 'worktree.4242.0101010101010101.tmp')
  return { root, worktree, api, host, staging, marker: join(host, 'worktree'), staged: () => readdirSync(host).filter((entry) => entry !== 'worktree') }
}

function withEmptyMarker(f: ReturnType<typeof fixture>) {
  mkdirSync(f.host, { recursive: true, mode: 0o700 })
  writeFileSync(f.marker, '', { mode: 0o600 })
}

it('never leaves a marker without its path, nor a staging file, when the write is cut short', () => {
  const f = fixture()
  const cutShort = markerFs({ writeFileSync: (file: unknown) => {
    expect(file).toBe(f.staging)
    writeFileSync(f.staging, '', { flag: 'wx' })
    throw failure('ENOSPC')
  } })
  expect(() => f.api.ensureLaneHostDir!(f.worktree, { markerFs: cutShort })).toThrow('ENOSPC')
  expect(existsSync(f.marker)).toBe(false)
  expect(f.staged()).toEqual([])
})

it('keeps the marker a concurrent writer published first', () => {
  const f = fixture()
  const competitor = join(f.root, 'competitor')
  const linkSync = (from: unknown, to: unknown) => {
    expect([from, to]).toEqual([f.staging, f.marker])
    expect(readFileSync(f.staging, 'utf8')).toBe(`${realpathSync.native(f.worktree)}\n`)
    writeFileSync(f.marker, `${competitor}\n`, { flag: 'wx' })
    return fs.linkSync(f.staging, f.marker)
  }
  f.api.ensureLaneHostDir!(f.worktree, { markerFs: markerFs({ linkSync }) })
  expect(readFileSync(f.marker, 'utf8')).toBe(`${competitor}\n`)
})

it('keeps a first writer\'s marker where the file system refuses hard links, whatever the error', () => {
  const f = fixture()
  const competitor = join(f.root, 'competitor')
  const linkSync = (_from: unknown, to: unknown) => {
    expect(to).toBe(f.marker)
    writeFileSync(f.marker, `${competitor}\n`, { flag: 'wx' })
    throw failure('EISDIR')
  }
  f.api.ensureLaneHostDir!(f.worktree, { markerFs: markerFs({ linkSync }) })
  expect(readFileSync(f.marker, 'utf8')).toBe(`${competitor}\n`)
})

it('publishes the marker where the file system refuses hard links', () => {
  const f = fixture()
  f.api.ensureLaneHostDir!(f.worktree, { markerFs: markerFs({ linkSync: () => { throw failure('EINVAL') } }) })
  const marker = readFileSync(f.marker, 'utf8')
  expect(marker.endsWith('\n')).toBe(true)
  expect(isAbsolute(marker.slice(0, -1))).toBe(true)
  expect(realpathSync.native(marker.slice(0, -1))).toBe(realpathSync.native(f.worktree))
  expect(f.staged()).toEqual([])
})

// Node on Windows reports uid 0, mode 0o666 and no getuid; the marker still publishes under the host directory.
it('publishes the marker on a modelled Windows host', () => {
  const f = fixture('worktree', windowsHost())
  f.api.ensureLaneHostDir!(f.worktree)
  const marker = readFileSync(f.marker, 'utf8')
  expect(realpathSync.native(marker.slice(0, -1))).toBe(realpathSync.native(f.worktree))
  expect(f.staged()).toEqual([])
})

it('removes its own half-written marker when the fallback write fails', () => {
  const f = fixture()
  const writeFileSync = (file: unknown, ...rest: unknown[]) => {
    if (typeof file === 'number') {
      fs.writeSync(file, f.worktree.slice(0, 4))
      throw failure('ENOSPC')
    }
    return (fs.writeFileSync as Step)(file, ...rest)
  }
  const linkSync = () => { throw failure('EPERM') }
  expect(() => f.api.ensureLaneHostDir!(f.worktree, { markerFs: markerFs({ writeFileSync, linkSync }) })).toThrow('ENOSPC')
  expect(existsSync(f.marker)).toBe(false)
  expect(f.staged()).toEqual([])
})

it('leaves an invalid marker in place, never replacing what sits at the marker path, and still launches', () => {
  const f = fixture()
  withEmptyMarker(f)
  const refuse = () => { throw failure('unexpected publication') }
  expect(f.api.ensureLaneHostDir!(f.worktree, { markerFs: markerFs({ writeFileSync: refuse, linkSync: refuse }) })).toBe(f.host)
  expect(readFileSync(f.marker, 'utf8')).toBe('')
})

it.skipIf(process.platform === 'win32')('protects a worktree whose name contains a newline', () => {
  const f = fixture('lane\nworktree')
  f.api.ensureLaneHostDir!(f.worktree)
  const other = join(f.root, 'other')
  mkdirSync(other)
  expect(f.api.laneWritablePath!(other, join(f.worktree, 'run.log'))).toBe(true)
})
