import { constants } from 'node:fs'
import { expect, it } from 'vitest'
import { ownedLaneFixture } from './helpers/owned-lane-unit-fixture.js'

const candidates = [
  { source: '/fixture/refusing', args: ['30'], probeArgs: ['0'] },
  { source: '/fixture/shell', args: ['-c', 'loop'], probeArgs: ['-c', 'exit 0'] },
]

it('skips a candidate that refuses its new name and starts the next one under that name', () => {
  const f = ownedLaneFixture([{ status: 1, stderr: "unknown program 'opencode'" }, { status: 0 }])
  expect(f.prepare('/fixture', 'opencode', candidates)).toEqual({ executable: '/fixture/opencode', args: ['-c', 'loop'], source: '/fixture/shell' })
  expect(f.calls).toEqual([
    ['copy', '/fixture/refusing', '/fixture/opencode', constants.COPYFILE_FICLONE], ['chmod', '/fixture/opencode', 0o755],
    ['probe', '/fixture/opencode', ['0']], ['remove', '/fixture/opencode', { force: true }],
    ['copy', '/fixture/shell', '/fixture/opencode', constants.COPYFILE_FICLONE], ['chmod', '/fixture/opencode', 0o755],
    ['probe', '/fixture/opencode', ['-c', 'exit 0']],
  ])
})

it('refuses, naming every candidate, when none runs under the name', () => {
  const f = ownedLaneFixture([{ status: 1, stderr: "unknown program 'opencode'" }])
  expect(() => f.prepare('/fixture', 'opencode', [candidates[0], { source: '/fixture/missing', args: [], probeArgs: [] }]))
    .toThrow("no candidate runs under the name opencode: /fixture/refusing: exit 1 unknown program 'opencode'; /fixture/missing: ENOENT missing candidate")
  expect(f.files.has('/fixture/opencode')).toBe(false)
})

it('names the signal that killed a candidate, never an exit code it never had', () => {
  const f = ownedLaneFixture([{ status: null, signal: 'SIGKILL', stderr: '' }])
  expect(() => f.prepare('/fixture', 'opencode', [candidates[0]]))
    .toThrow('no candidate runs under the name opencode: /fixture/refusing: killed by signal SIGKILL')
})

it('keeps probe errors distinct from nonzero status and signals', () => {
  const f = ownedLaneFixture([{ status: 0, signal: 'SIGTERM', error: new Error('spawn ENOENT'), stderr: ' detail \n' }])
  expect(() => f.prepare('/fixture', 'opencode', [candidates[0]]))
    .toThrow('no candidate runs under the name opencode: /fixture/refusing: spawn ENOENT detail')
})

it('preserves exit statuses beyond zero and one', () => {
  const f = ownedLaneFixture([{ status: 73, stderr: ' denied \n' }])
  expect(() => f.prepare('/fixture', 'opencode', [candidates[0]]))
    .toThrow('no candidate runs under the name opencode: /fixture/refusing: exit 73 denied')
})

it('uses the default candidate list and default name when omitted', () => {
  const f = ownedLaneFixture([{ status: 0 }])
  expect(f.prepare('/fixture')).toEqual({ executable: '/fixture/opencode', args: ['30'], source: '/bin/sleep' })
  expect(f.calls[0]).toEqual(['copy', '/bin/sleep', '/fixture/opencode', constants.COPYFILE_FICLONE])
})
