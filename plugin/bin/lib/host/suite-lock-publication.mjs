import { closeSync, ftruncateSync, openSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { abandonEmptyLockDir, readHolderIn } from './suite-lock-queue.mjs'

// The same acquisition: leaseId names it, startedAt tells two publications of one lease apart.
export const samePublication = (left, right) => Boolean(left?.leaseId) && left.leaseId === right?.leaseId && left.startedAt === right?.startedAt

/**
 * Creates lock.d/holder.json exclusively and writes the holder through the same descriptor, then
 * reads the canonical holder back. True when it is this holder; 'unconfirmed' when the lock.d was
 * reclaimed or moved aside while this writer was suspended between the create and the write: the
 * bytes then went to a file that is no longer, or not yet again, the lock. ENOENT or EEXIST from the
 * create are thrown for the caller to treat as a lost race. `afterHolderOpen` is a test seam
 * between the create and the write.
 */
export function publishHolderFile(lockDir, holder, options = {}) {
  const fd = openSync(path.join(lockDir, 'holder.json'), 'wx', 0o600)
  let open = true
  try {
    options.afterHolderOpen?.()
    writeFileSync(fd, `${JSON.stringify(holder, null, 2)}\n`)
    open = false
    closeSync(fd)
  } catch (error) {
    // Empty the file this writer created (never a path: a replacement may now sit there), so what
    // remains reads as half-created rather than as a live holder.
    if (open) quietly(() => ftruncateSync(fd, 0))
    if (open) quietly(() => closeSync(fd))
    throw error
  }
  return samePublication(readHolderIn(lockDir), holder) ? true : 'unconfirmed'
}

// After a failed publication: remove lock.d only while it is empty. A recursive removal here could
// delete a replacement holder another acquirer published in the meantime.
export function abandonFailedPublication(lockDir) {
  quietly(() => abandonEmptyLockDir(lockDir))
}

function quietly(cleanup) {
  try { cleanup() } catch { /* best effort: the original error is the one to report */ }
}
