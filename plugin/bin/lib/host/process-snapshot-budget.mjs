import { createCodexBrokerOwnership as createOwnership } from './codex-broker-ownership.mjs'

// Extra time a cleanup may spend on listings that timed out. Every listing's first attempt is outside it, so a
// spent or small budget never leaves a cleanup with less than one full attempt per listing.
const DEFAULT_CLEANUP_RETRY_MS = 15_000
const reported = new Set()

function warnOnStderr(line) {
  try { process.stderr.write(line) } catch { /* a warning never replaces the cleanup */ }
}

function cleanupRetryMs(env, warn) {
  const value = env.WT_PROCESS_CLEANUP_TIMEOUT_MS
  if (value === undefined) return DEFAULT_CLEANUP_RETRY_MS
  const milliseconds = Number(value)
  if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds
  // The lane watcher reads the setting on every sweep: one process names one bad value once.
  if (!reported.has(value)) {
    reported.add(value)
    warn(`WT_PROCESS_CLEANUP_TIMEOUT_MS: ${JSON.stringify(value)} is not a positive number of milliseconds; using ${DEFAULT_CLEANUP_RETRY_MS}\n`)
  }
  return DEFAULT_CLEANUP_RETRY_MS
}

// Pass the same returned object to every listing of one cleanup: they draw their extra attempts from it together.
export function cleanupProcessSnapshotOptions(env = process.env, warn = warnOnStderr) {
  return { retryBudget: { remainingMs: cleanupRetryMs(env, warn) } }
}

export function createCodexBrokerOwnership(adapter, env, options = {}) {
  if (adapter.platform !== 'win32') return createOwnership(adapter, env, options)
  // Listings taken while the companion runs keep a single attempt; only the final stop may retry.
  let readOptions
  const ownership = createOwnership({ ...adapter, readProcessSnapshot: () => adapter.readProcessSnapshot(readOptions) }, env, options)
  return { ...ownership, stop: () => {
    readOptions ??= cleanupProcessSnapshotOptions(env)
    return ownership.stop()
  } }
}
