import { EventEmitter } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

it('R3 broker group kill unlinks logs before immediate broker death', async () => {
  const effects: string[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 42, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stdin: Object.assign(new EventEmitter(), { end() {} }),
  })
  const brokerDeath = new Error('immediate broker death')
  const kill = vi.fn(() => { effects.push('kill'); throw brokerDeath })
  const sandbox = moduleSandbox({
    'node:child_process': { spawn: () => child },
    'node:fs': { closeSync: () => {}, mkdtempSync: () => '/logs', rmSync: () => { effects.push('unlink') }, writeFileSync: () => {} },
    'node:os': { tmpdir: () => '/tmp' }, 'node:path': path,
    './suite-lock-offload-log.mjs': { relayOffloadLog: () => ({ close() {}, finish: async () => {} }), offloadFrame: () => {} },
    './suite-lock-offload-directory.mjs': { openOffloadDirectory: () => 3 },
  }, {
    process: { execPath: 'node', kill, stderr: { write() {} } },
    setTimeout: () => 1, clearTimeout: () => {},
  })
  const start = sandbox.load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/suite-lock-offload-process.mjs', import.meta.url))).startSuiteOffload as (...args: unknown[]) => { stop: () => void }
  const offload = start({ env: {}, root: '/fixture' }, { deadlineS: 60 }, {}, vi.fn())
  offload.stop()
  expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL')
  expect(effects.slice(0, 2), 'broker must unlink logs before the group-kill/broker-death window').toEqual(['unlink', 'kill'])
})
