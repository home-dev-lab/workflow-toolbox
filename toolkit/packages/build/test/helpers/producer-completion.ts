import type { ChildProcess, SpawnOptions, SpawnSyncReturns } from 'node:child_process'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { spawnHeld } from '../../../../test-support/held-processes.mjs'

/**
 * Runs a producer to completion and resolves on its own close event, never on a timer.
 * The child is held (its own process group, reaped after each test by held-processes.setup.ts),
 * so a producer that never closes cannot outlive the test that started it.
 */
export function producerCompletion(command: string, args: string[], options: SpawnOptions & { input?: string } = {}) {
  return new Promise<SpawnSyncReturns<string>>((resolve, reject) => {
    const { input, ...spawnOptions } = options
    const child: ChildProcess = spawnHeld(command, args, { ...spawnOptions, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout!.on('data', chunk => { stdout += String(chunk) })
    child.stderr!.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.stdin!.on('error', () => {})
    child.stdin!.end(input)
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr, pid: child.pid!, output: [null, stdout, stderr] }))
  })
}
