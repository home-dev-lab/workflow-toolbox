// Cleanup can tolerate a slow Windows runner; synchronous hooks retain the reader's short default.
// One shared policy also serves real-host test teardown. Callers may supply a smaller remaining budget.
export function cleanupProcessSnapshotOptions(env = process.env) {
  const timeoutMs = Number(env.WT_PROCESS_CLEANUP_TIMEOUT_MS ?? 15_000)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new RangeError('WT_PROCESS_CLEANUP_TIMEOUT_MS must be at least 1 ms')
  return { timeoutMs }
}

export function createCodexBrokerOwnership(adapter, env, options = {}) {
  if (adapter.platform !== 'win32') return createOwnership(adapter, env, options)
  const now = options.now ?? (() => performance.now())
  let deadline = null
  const readProcessSnapshot = () => {
    if (deadline === null) return adapter.readProcessSnapshot()
    const timeoutMs = deadline - now()
    if (timeoutMs < 1) return { supported: false, processes: [], reason: 'process discovery failed: powershell.exe ETIMEDOUT' }
    return adapter.readProcessSnapshot({ timeoutMs })
  }
  const ownership = createOwnership({ ...adapter, readProcessSnapshot }, env, options)
  return { ...ownership, stop: () => {
    deadline ??= now() + cleanupProcessSnapshotOptions(env).timeoutMs
    return ownership.stop()
  } }
}
import { createCodexBrokerOwnership as createOwnership } from './codex-broker-ownership.mjs'
