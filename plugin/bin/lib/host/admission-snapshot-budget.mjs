import { performance } from 'node:perf_hooks'

export const SNAPSHOT_LIMITS = Object.freeze({ maxBytes: 256 * 1024 * 1024, maxFiles: 10_000, maxMs: 30_000 })

export function snapshotBudget(options = {}) {
  const limits = { ...SNAPSHOT_LIMITS, ...options.limits }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`SNAPSHOT_INVALID_LIMIT: ${name}`)
  }
  const now = options.now ?? (() => performance.now())
  const started = now()
  const controller = new AbortController()
  const abort = () => controller.abort(options.signal.reason)
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  let expired = false
  const timer = setTimeout(() => { expired = true; controller.abort('deadline') }, limits.maxMs)
  const state = { files: 0, bytes: 0, limits, signal: controller.signal }
  return {
    ...state,
    check() {
      if (expired || now() - started >= limits.maxMs) throw new Error(`SNAPSHOT_TIME_LIMIT: ${limits.maxMs} ms`)
      if (controller.signal.aborted) throw new Error('SNAPSHOT_ABORTED: interrupted while preparing snapshot')
    },
    entry() {
      if (++state.files > limits.maxFiles) throw new Error(`SNAPSHOT_FILE_LIMIT: ${limits.maxFiles} entries`)
    },
    bytes(size) {
      state.bytes += size
      if (state.bytes > limits.maxBytes) throw new Error(`SNAPSHOT_BYTE_LIMIT: ${limits.maxBytes} bytes`)
    },
    dispose() { clearTimeout(timer); options.signal?.removeEventListener('abort', abort) },
  }
}
