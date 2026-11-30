import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { claimSuiteSection } from './suite-lock-section.mjs'
import { discardDirectory, isSavedSuiteLockDirectory, putLockBack, readHolderIn, savedSuiteLockInFlight } from './suite-lock-queue.mjs'
import { savedHolderProvesGone } from './suite-lock-liveness.mjs'
import { forcedSavedIdentityReason, readSavedIdentity } from './suite-lock-saved-identity.mjs'

/** A false or throwing rollback retains its saved-directory admission barrier. */
export function restoreSavedSuiteLock(aside, lockDir, options = {}) {
  let code = 'deadline'
  try {
    const restored = putLockBack(aside, lockDir, { ...options.putBackOptions, preserveAside: true, onBlocked: (error) => { code = error.code } })
    if (restored) return true
  } catch (error) { code = String(error?.code ?? 'unknown') }
  const line = `wt-suite-lock: restoration busy (${code}); admission blocked by saved lock directory`
  if (options.onWait) options.onWait(line)
  else process.stderr.write(`${line}\n`)
  return false
}

/** Recover under the same section as reclamation; age alone never removes a saved holder. */
export function recoverSavedSuiteLocks(root, options = {}) {
  let names
  try { names = readdirSync(root).filter((name) => name.startsWith('lock.d.reclaimed-')) } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
  if (names.length === 0) return true
  claimSuiteSection(root, () => {
    for (const name of names) {
      const aside = path.join(root, name)
      if (!isSavedSuiteLockDirectory(aside)) continue
      const holder = readSavedIdentity(aside)
      if (savedHolderProvesGone(holder, options)) discardDirectory(aside)
      else restoreSavedSuiteLock(aside, path.join(root, 'lock.d'), options)
    }
  })
  return !savedSuiteLockInFlight(root)
}

/** Called inside the operator's reclaim section; a live saved identity is never restored. */
export function operatorReleaseSavedSuiteLocks(root, options) {
  const names = readdirSync(root).filter((name) => name.startsWith('lock.d.reclaimed-') && isSavedSuiteLockDirectory(path.join(root, name)))
  if (names.length === 0) return null
  const barriers = names.map((name) => operatorSavedBarrier(path.join(root, name), options))
  const retained = barriers.find((barrier) => !barrier.removed)
  const destination = readHolderIn(path.join(root, 'lock.d'))
  const released = !retained && !existsSync(path.join(root, 'lock.d'))
  return { released, reason: released ? 'forced' : 'saved-barrier', holder: retained?.holder ?? destination, barriers }
}

function operatorSavedBarrier(aside, options) {
  const holder = readSavedIdentity(aside)
  if (!options.force) return { path: aside, holder, removed: false, detail: 'saved barrier retained: restoration not attempted; positive holder death evidence required, inspect then run wt-suite-lock release --force' }
  if (forcedSavedIdentityReason(holder, options) === 'live') return liveSavedBarrier(aside, holder)
  options.beforeSavedRemoval?.()
  const reason = forcedSavedIdentityReason(holder, options)
  if (reason === 'live') return liveSavedBarrier(aside, holder)
  discardDirectory(aside)
  return { path: aside, holder, removed: true, detail: `saved barrier removed (${reason}) at ${aside}` }
}

function liveSavedBarrier(directory, holder) {
  return { path: directory, holder, removed: false, detail: `saved barrier retained: live holder pid ${holder.pid}; stop that process before retrying wt-suite-lock release --force` }
}
