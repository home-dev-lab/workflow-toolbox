import path from 'node:path'
import { hostAdapter } from './adapter.mjs'
import { processStartTime } from './pid-namespace.mjs'
import { foreignNamespaceStale } from './suite-lock-liveness.mjs'

const validSavedPid = (pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647
const validSavedNamespace = (namespace) => typeof namespace === 'string' && namespace.length > 0 && namespace.length <= 32 && !/[^A-Za-z0-9_:[\]-]/.test(namespace)
// Both producers fit within 208 ASCII bytes: bounded PID/start/namespace tuple plus UUID prefix.
const SAVED_NAME = /^(?:lock\.d|journal-rotate\.d)\.reclaimed-([1-9][0-9]{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.identity-([A-Za-z0-9_-]{1,128})$/
const encodeTuple = (tuple) => Buffer.from(JSON.stringify(tuple)).toString('base64url')

/** The rename publishes identity and directory together, with no partially written record. */
export function savedIdentitySuffix(holder, options = {}) {
  const pid = validSavedPid(holder?.pid) ? holder.pid : null
  const start = holder?.startTime ?? readSavedStart(pid, options)
  const namespace = validSavedNamespace(holder?.pidNamespace) ? holder.pidNamespace : null
  return `.identity-${encodeTuple([pid, Number.isFinite(start) ? start : null, namespace])}`
}

function readSavedStart(pid, options) {
  if (!validSavedPid(pid)) return null
  return (options.processStartTime ?? processStartTime)(pid)
}

function canonicalTuple(record, encoded) {
  if (!Array.isArray(record) || record.length !== 3) return false
  const [pid, start, namespace] = record
  if (pid !== null && !validSavedPid(pid)) return false
  if (start !== null && !Number.isFinite(start)) return false
  if (namespace !== null && !validSavedNamespace(namespace)) return false
  return encodeTuple(record) === encoded
}

/** Legacy or unreadable records are malformed; never consult the saved holder.json. */
export function readSavedIdentity(directory) {
  const name = path.basename(directory)
  const match = SAVED_NAME.exec(name)
  if (!match || match[0] !== name || !validSavedPid(Number(match[1]))) return null
  const encoded = match[2]
  try {
    const record = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    if (!canonicalTuple(record, encoded)) return null
    const [pid, startTime, pidNamespace] = record
    return { pid, startTime, pidNamespace }
  } catch { return null }
}

/** Only positive existence plus the same process start time authorises force refusal. */
export function forcedSavedIdentityReason(holder, options = {}) {
  if (!validSavedPid(holder?.pid)) return 'malformed'
  const foreign = foreignNamespaceStale({ holder }, options)
  if (foreign !== null) return foreign ? 'dead' : 'malformed'
  const live = (options.readProcessLiveness ?? hostAdapter.readProcessLiveness)(holder.pid)
  if (live.status === 'gone') return 'dead'
  if (!verifiableSavedStart(live, holder)) return 'malformed'
  const start = readSavedStart(holder.pid, options)
  return matchingSavedStart(start, holder.startTime) ? 'live' : 'malformed'
}

const verifiableSavedStart = (live, holder) => live.status === 'alive' && Number.isFinite(holder.startTime)
const matchingSavedStart = (start, recorded) => start !== null && start === recorded
