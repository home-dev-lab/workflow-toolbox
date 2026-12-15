import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { removeDirectoryOlderThan } from './suite-lock-queue.mjs'

export const RECLAIM_BUSY = Symbol('reclaim busy')
export const RECLAIM_DIR_STALE_MS = 60_000
// Recursive removal retries Windows delete-pending errors for a short interval.
const REMOVE_WITH_RETRY = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }

// Holder removals and proven-dead ticket endings share this section. Acquirers
// withdraw while it exists; an abandoned section retains the existing age bound.
export function claimSuiteSection(root, critical) {
  const directory = path.join(root, 'reclaim.d')
  try { mkdirSync(directory) } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    removeDirectoryOlderThan(directory, RECLAIM_DIR_STALE_MS)
    return RECLAIM_BUSY
  }
  try { return critical() } finally { rmSync(directory, REMOVE_WITH_RETRY) }
}

// Synchronous callers retry briefly. At the bound nothing is removed: the
// caller gets false and can retry; a dead client's holder remains recoverable.
export function retrySuiteSection(root, critical, options = {}) {
  const result = retryWhileBusy(() => claimSuiteSection(root, critical), options)
  if (result !== RECLAIM_BUSY) return result
  const line = options.releaseMaxMs === undefined
    ? 'wt-suite-lock: release section busy after 3 s; holder retained, retry release'
    : 'wt-suite-lock: release section busy at deadline; holder retained, retry release'
  if (options.onWait) options.onWait(line)
  else process.stderr.write(`${line}\n`)
  return false
}

// Repeats `attempt` while it answers RECLAIM_BUSY, for at most releaseMaxMs (3 s by default), and
// returns RECLAIM_BUSY at the bound. `sectionNow` and `sectionPause` are seams for the clock and the
// 20 ms pause between attempts.
export function retryWhileBusy(attempt, options = {}) {
  const now = options.sectionNow ?? (() => performance.now())
  const pause = options.sectionPause ?? pauseBriefly
  const deadline = now() + (options.releaseMaxMs ?? 3000)
  while (true) {
    const result = attempt()
    if (result !== RECLAIM_BUSY || now() >= deadline) return result
    pause(20)
  }
}

const pauseBriefly = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
