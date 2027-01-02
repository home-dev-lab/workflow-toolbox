import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// Claims live inside legacy, preventing rmdir while a publication is incomplete.
const CLAIM_NAME = /^\.legacy-carry-claim-[0-9a-f]{32}-((?:[0-9a-f]{2})+)$/

function claimName(name) {
  const claim = `.legacy-carry-claim-${randomUUID().replaceAll('-', '')}-${Buffer.from(name).toString('hex')}`
  return Buffer.byteLength(claim) <= 255 ? claim : null
}

const identity = (path, fs) => fs.lstatSync(path, { bigint: true })
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino

function statOrNull(path, fs) {
  try { return identity(path, fs) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function putBack(claim, from, fs) {
  const stat = identity(claim, fs)
  if (stat.isDirectory()) return fs.renameSync(claim, from)
  const back = statOrNull(from, fs)
  if (!back || !sameInode(back, stat)) fs.linkSync(claim, from)
  fs.unlinkSync(claim)
}

function releaseLegacyName(from, to, claim, fs) {
  fs.renameSync(from, claim)
  if (sameInode(identity(claim, fs), identity(to, fs))) {
    fs.unlinkSync(claim)
    return true
  }
  putBack(claim, from, fs)
  return false
}

function carryFile(from, to, claim, fs) {
  const published = statOrNull(to, fs)
  if (!published) fs.linkSync(from, to)
  else if (!sameInode(published, identity(from, fs))) return false
  return releaseLegacyName(from, to, claim, fs)
}

function publishOrPutBack(claim, to, from, fs) {
  try { fs.renameSync(claim, to); return true }
  catch { putBack(claim, from, fs); return false }
}

function carryDirectory(from, to, claim, fs) {
  if (statOrNull(to, fs)) return false
  fs.renameSync(from, claim)
  if (!identity(claim, fs).isDirectory()) { putBack(claim, from, fs); return false }
  return publishOrPutBack(claim, to, from, fs)
}

function carryEntry(legacyDir, dir, name, fs) {
  const claim = claimName(name)
  if (!claim) return false
  const from = join(legacyDir, name), to = join(dir, name)
  const stat = identity(from, fs)
  // On macOS/Windows link may follow a symlink; leave it for manual reconciliation.
  if (stat.isSymbolicLink()) return false
  if (!stat.isDirectory()) return carryFile(from, to, join(legacyDir, claim), fs)
  return identity(legacyDir, fs).dev === identity(dir, fs).dev && carryDirectory(from, to, join(legacyDir, claim), fs)
}

function finishClaim(legacyDir, dir, claimBase, name, fs) {
  const claim = join(legacyDir, claimBase), to = join(dir, name)
  const stat = identity(claim, fs)
  if (stat.isDirectory()) return publishOrPutBack(claim, to, join(legacyDir, name), fs)
  const published = statOrNull(to, fs)
  if (published && sameInode(published, stat)) { fs.unlinkSync(claim); return true }
  putBack(claim, join(legacyDir, name), fs)
  return false
}

export function carryLegacyEntry(legacyDir, dir, name, fs) {
  const match = CLAIM_NAME.exec(name)
  if (match) return finishClaim(legacyDir, dir, name, Buffer.from(match[1], 'hex').toString(), fs)
  return carryEntry(legacyDir, dir, name, fs)
}
