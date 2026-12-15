import { closeSync, ftruncateSync, openSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { abandonEmptyLockDir, readHolderIn } from './suite-lock-queue.mjs'

// The same acquisition: leaseId names it, startedAt tells two publications of one lease apart.
export const samePublication = (left, right) => Boolean(left?.leaseId) && left.leaseId === right?.leaseId && left.startedAt === right?.startedAt

/**
 * Creates lock.d/holder.json exclusively and writes the holder through the same descriptor, then
 * reads the canonical holder back. True when it is this holder; 'unconfirmed' when the lock.d was
 * reclaimed or moved aside while this writer was suspended between the create and the write (the
 * bytes then went to a file that is no longer, or not yet again, the lock), or when closing the
 * descriptor failed (the caller keeps the publication pending, so it is adopted or removed, never
 * left untracked). ENOENT or EEXIST from the create are thrown for the caller to treat as a lost
 * race. `afterHolderOpen` is a test seam between the create and the write.
 */
export function publishHolderFile(lockDir, holder, options = {}) {
  const file = path.join(lockDir, 'holder.json')
  const text = `${JSON.stringify(holder, null, 2)}\n`
  const fd = openSync(file, 'wx', 0o600)
  try {
    options.afterHolderOpen?.()
    writeFileSync(fd, text)
  } catch (error) {
    discardOwnHolder(fd)
    throw error
  }
  const closed = attempt(() => closeSync(fd))
  return closed && samePublication(readHolderIn(lockDir), holder) ? true : 'unconfirmed'
}

// Empties the file this writer created and closes it, through the descriptor only. Once holder.json exists,
// the failure path never removes a holder by path: however long this writer is paused, a name it would
// remove may by then belong to a holder a reclaimer published. The empty holder reads as half-created, so
// the half-created bound clears it through the reclaim path (rename aside, compare, put back): a stall of up
// to that bound, never a second grant.
function discardOwnHolder(fd) {
  attempt(() => ftruncateSync(fd, 0))
  attempt(() => closeSync(fd))
}

// After a failed publication: remove lock.d only while it is empty. A recursive removal here could
// delete a replacement holder another acquirer published in the meantime. While any holder.json is there
// (an emptied one after a failed write included) this removes nothing; an empty lock.d of a newer acquirer
// that has not created its holder yet costs that acquirer one attempt (its create fails), never a grant.
export function abandonFailedPublication(lockDir) {
  attempt(() => abandonEmptyLockDir(lockDir))
}

// Best effort: true when the step ran, false when it threw; the caller's error is the one to report.
function attempt(step) {
  try { step(); return true } catch { return false }
}
