import { EventEmitter } from 'node:events'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
// @ts-expect-error test runtime module
import { scriptBoundary } from '../../../test-support/script-boundary.mjs'

it('R3 broker group kill unlinks logs before immediate broker death', async () => {
  const effects: string[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 42, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stdin: Object.assign(new EventEmitter(), { end() {} }),
  })
  const brokerDeath = new Error('immediate broker death')
  const kill = vi.fn(() => { effects.push('kill'); throw brokerDeath })
  const start = await scriptBoundary(new URL('../../../../plugin/bin/lib/host/suite-lock-offload-process.mjs', import.meta.url), {
    spawn: () => child, closeSync: () => {}, mkdtempSync: () => '/logs',
    rmSync: () => { effects.push('unlink') }, writeFileSync: () => {}, tmpdir: () => '/tmp', path,
    relayOffloadLog: () => ({ close() {}, finish: async () => {} }), offloadFrame: () => {},
    openOffloadDirectory: () => 3, process: { execPath: 'node', kill, stderr: { write() {} } },
    setTimeout: () => 1, clearTimeout: () => {},
  }, 'return startSuiteOffload')
  const offload = start({ env: {}, root: '/fixture' }, { deadlineS: 60 }, {}, vi.fn())
  offload.stop()
  expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL')
  expect(effects.slice(0, 2), 'broker must unlink logs before the group-kill/broker-death window').toEqual(['unlink', 'kill'])
})
