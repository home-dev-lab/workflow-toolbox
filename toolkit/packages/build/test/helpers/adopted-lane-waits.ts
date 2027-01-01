import { readFileSync, watch } from 'node:fs'
import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
// @ts-expect-error ESM runtime module
import { laneHostDir } from '../../../../../plugin/bin/lib/host/lane-host-dir.mjs'

// Completion is the child's close event; this cross-platform ceiling only detects a real hang.
export const CHILD_TIMEOUT_MS = 60_000
export const WORKER_EXIT_PATIENCE_MS = 30_000
export type LaneWorker = { pid: number, project: string | null }

export function laneLogTail(project: string, lines = 8) {
  try { return readFileSync(join(laneHostDir(project), 'run.log'), 'utf8').trim().split(/\r?\n/).slice(-lines).join(' | ') || '<empty>' } catch { return '<unavailable>' }
}

const workerAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }
// Windows hands the pid of an exited worker to a new process, so a liveness probe alone can keep
// reporting a finished worker alive. The worker's last write to its lane log is `EXIT=<n>`, which
// only the worker writes: that line settles it, whatever the pid now names.
const workerLogExited = (project: string | null) => project !== null && /^EXIT=\d+$/.test(laneLogTail(project, 1))
export async function waitForWorkerExit(worker: LaneWorker, { alive = workerAlive, tick }: { alive?: (pid: number) => boolean, tick?: () => Promise<void> } = {}) {
  const done = () => !alive(worker.pid) || workerLogExited(worker.project)
  const deadline = Date.now() + WORKER_EXIT_PATIENCE_MS
  while (!done() && Date.now() < deadline) await (tick ? tick() : new Promise((resolve) => setTimeout(resolve, 25)))
  if (!done()) {
    const tail = worker.project === null ? '<unavailable>' : laneLogTail(worker.project, 20)
    throw new Error(`timed out waiting for adopted lane worker pid=${worker.pid} to exit before teardown; lane log tail: ${tail}`)
  }
}

export type ReceiptWatch = (directory: string, options: { signal: AbortSignal }, callback: () => void) => {
  close: () => void; on: (event: string, callback: (error: Error) => void) => unknown
}

export function waitForReceipt(file: string, project: string, watchImpl: ReceiptWatch = watch) {
  // Creation can precede the writer's write syscall; the receipt must have content before reading it.
  const ready = () => { try { return readFileSync(file, 'utf8').length > 0 } catch { return false } }
  return new Promise<void>((resolve, reject) => {
    // Events are only a fast path: independently read receipts after lost announcements.
    const poller = setInterval(() => { if (ready()) { watcher.close(); resolve() } }, 20)
    // Register before checking so a write between setup and the first check cannot be missed.
    const watcher = watchImpl(dirname(file), { signal: AbortSignal.timeout(CHILD_TIMEOUT_MS) }, () => {
      if (ready()) { watcher.close(); resolve() }
    })
    watcher.on('error', (error) => { clearInterval(poller); watcher.close(); reject(error) })
    watcher.on('close', () => {
      clearInterval(poller)
      if (ready()) resolve()
      else reject(new Error(`the lane child never wrote ${file}; lane log tail: ${laneLogTail(project, 20)}`))
    })
    if (ready()) { watcher.close(); resolve() }
  })
}

export function receiptWatcher() {
  let changed = () => {}
  const watcher = Object.assign(new EventEmitter(), { close: () => watcher.emit('close') })
  const watchImpl: ReceiptWatch = (_directory, options, callback) => {
    changed = callback
    options.signal.addEventListener('abort', () => watcher.close(), { once: true })
    return watcher
  }
  return { watchImpl, changed: () => changed() }
}
