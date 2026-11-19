import { createProcfs } from './procfs.mjs'

// Linux process states, `man 5 proc`, field 3 of /proc/<pid>/stat.
const STATES = new Set([...'RSDZTtWXxKPI'])
const SIGNED = /^-?\d+$/
const UNSIGNED = /^\d+$/

// Linux startTime is procfs field 22, in ticks, exactly as recorded by the supervisor.
// Other hosts deliberately retain everything until an equally strict provider exists.
export function probePruneIdentity(identity, { platform = process.platform, procfs = createProcfs() } = {}) {
  if (platform !== 'linux') return 'unknown'
  try { procfs.readProcessStat('self', 'utf8') } catch { return 'unknown' }
  try {
    const stat = procfs.readProcessStat(identity.pid, 'utf8')
    return pruneStatStatus(stat, identity)
  } catch (error) {
    return error?.code === 'ENOENT' ? absentPruneIdentity(identity, procfs) : 'unknown'
  }
}

// Fields 3 to 22 must all be present and well formed: a garbled stat is no proof of death.
function pruneStatStatus(stat, identity) {
  const close = stat.lastIndexOf(')')
  if (!stat.startsWith(`${identity.pid} (`) || close < 0 || stat[close + 1] !== ' ') return 'unknown'
  const started = strictStartTicks(stat.slice(close + 2).trimEnd().split(' '))
  if (started === null) return 'unknown'
  return started === identity.startTime ? 'live' : 'gone'
}

function strictStartTicks(fields) {
  if (fields.length < 20 || !STATES.has(fields[0])) return null
  if (!fields.slice(1, 19).every((field) => SIGNED.test(field)) || !UNSIGNED.test(fields[19])) return null
  const started = Number(fields[19])
  return Number.isSafeInteger(started) && started > 0 ? started : null
}

function absentPruneIdentity(identity, procfs) {
  try { procfs.processDirectoryStat(identity.pid); return 'unknown' } catch (error) {
    return error?.code === 'ENOENT' ? 'gone' : 'unknown'
  }
}
