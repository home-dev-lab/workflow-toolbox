import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { inProcessCli } from './in-process-cli.mjs'

export function laneWaitResult(args, { record = null, legacy = false, root }) {
  let instant = 1000
  return inProcessCli(new URL('../../../../../plugin/bin/wt-lane-wait.mjs', import.meta.url), {
    args, modules: {
      'node:fs': fs, 'node:path': path,
      './lib/lane-supervisor-core.mjs': {
        laneHostPlatform: 'linux', legacySupervision: directory => { assert.equal(directory, canonical(args[1])); return legacy ? [{}] : [] },
        readCurrentSupervisions: directory => { assert.equal(directory, canonical(args[1])); return record ? [{ slot: 'default', record }] : [] },
        classifyLane: actual => { assert.equal(actual, record); return { status: 'running', worker: 'running', child: 'running' } },
      },
      './lib/host/lane-host-dir.mjs': { laneHostDir: directory => { assert.equal(directory, canonical(args[1])); return root } },
      './lib/launcher-routing.mjs': { launcherId() { throw new Error('unexpected launcher mode') } },
      './lib/launcher-wait.mjs': { startLauncherWait() { throw new Error('unexpected launcher mode') } },
      './lib/host/lane-report.mjs': { laneRunStartMs() { throw new Error('unexpected report read') }, resolveLaneReport() { throw new Error('unexpected report read') } },
      './lib/host/process-signals.mjs': { readProcessLiveness() { throw new Error('unexpected liveness fallback') } },
    }, globals: { Date: class extends Date { static now() { instant += 10; return instant } },
      Atomics: { wait(_buffer, offset, value, delay) { assert.equal(offset, 0); assert.equal(value, 0); assert.ok(delay > 0); instant += delay } } },
  })
}
const canonical = directory => fs.realpathSync(directory)
