// Integration: compare the synthetic host against a real CLI's entire stdout/stderr/status envelope.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as memory from '../../../test-support/memory-files.js'
import { execFileSync } from '../../../test-support/synchronous-script.js'

const script = fileURLToPath(new URL('../../../../plugin/bin/wt-check-observer-pairing.mjs', import.meta.url))
function virtual(argv: string[]) {
  try { return { stdout: execFileSync(process.execPath, argv, { encoding: 'utf8' }), stderr: '', status: 0 } }
  catch (error) {
    const result = error as { stdout: string, status: number }
    return { stdout: result.stdout, stderr: '', status: result.status }
  }
}

it.each([
  {}, { taskKind: 'in_process_teammate' }, { taskKind: 'unsupported' },
  { observerTaskId: 'missing' }, { observerTaskId: 'watcher' },
])('preserves the complete CLI envelope for %j', payload => {
  const root = mkdtempSync(join(tmpdir(), 'script-parity-'))
  const directory = join(root, 'session', 'subagents')
  mkdirSync(directory, { recursive: true })
  memory.mkdirSync(directory, { recursive: true })
  try {
    for (const [name, value] of [['agent-observed.meta.json', payload], ['agent-watcher.meta.json', { isObserver: true }]] as const) {
      const text = JSON.stringify(value)
      writeFileSync(join(directory, name), text)
      memory.writeFileSync(join(directory, name), text)
    }
    const argv = [script, '--subagents-dir', directory, '--agent-id', 'observed', '--retry-ms', '0']
    const real = spawnSync(process.execPath, argv, { encoding: 'utf8' })
    expect(virtual(argv)).toEqual({ stdout: real.stdout, stderr: real.stderr, status: real.status })
  } finally { rmSync(root, { recursive: true, force: true }); memory.rmSync(root, { recursive: true, force: true }) }
})
