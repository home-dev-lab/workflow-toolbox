import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { abandonEmptyLockDir, readHolderIn } from './suite-lock-queue.mjs'
import { claimSuiteSection } from './suite-lock-section.mjs'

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
    discardOwnHolder(fd, lockDir, file)
    throw error
  }
  const closed = attempt(() => closeSync(fd))
  return closed && samePublication(readHolderIn(lockDir), holder) ? true : 'unconfirmed'
}

// Empties the file this writer created, then, inside the lock section, removes its name and the then-empty
// lock.d only while that name still is this file. Reclaimers move lock.d only while they hold the section,
// so the name checked there cannot be swapped before it is removed, however long this writer is paused.
// When the section is busy or cannot be claimed, the empty file stays: an empty holder reads as
// half-created and is cleared by that bound, a stall rather than a second grant. bigint keeps 64-bit
// file ids exact where a number would round them.
function discardOwnHolder(fd, lockDir, file) {
  const descriptor = { fd, open: true }
  attempt(() => ftruncateSync(fd, 0))
  attempt(() => claimSuiteSection(path.dirname(lockDir), () => removeOwnHolder(descriptor, lockDir, file)))
  if (descriptor.open) attempt(() => closeSync(fd))
}

// Runs inside the lock section. The descriptor is closed before the unlink, so Windows can remove the
// directory once the name is gone.
function removeOwnHolder(descriptor, lockDir, file) {
  const own = fstatSync(descriptor.fd, { bigint: true })
  const named = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!named || named.dev !== own.dev || named.ino !== own.ino) return
  descriptor.open = false
  closeSync(descriptor.fd)
  unlinkSync(file)
  abandonEmptyLockDir(lockDir)
}

// After a failed publication: remove lock.d only while it is empty. A recursive removal here could
// delete a replacement holder another acquirer published in the meantime.
export function abandonFailedPublication(lockDir) {
  attempt(() => abandonEmptyLockDir(lockDir))
}

// Best effort: true when the step ran, false when it threw; the caller's error is the one to report.
function attempt(step) {
  try { step(); return true } catch { return false }
}
