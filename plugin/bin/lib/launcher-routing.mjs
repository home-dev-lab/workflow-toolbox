import { appendLauncherEvent, launcherId, launcherRecoveryReason, takeLauncherEvent } from './host/launcher-events.mjs'
import { completeLauncherWrite } from './host/launcher-event-io.mjs'
import { eventReason } from './host/launcher-maildir.mjs'
export { launcherId } from './host/launcher-events.mjs'

const LAUNCHER_MISSING_GRACE_MS = 120_000
// "main" names the main session itself. No liveness signal is published for it, so it is never waited for.
const isMainSessionLauncher = (id) => id === 'main'
const singleLine = (value) => String(value).replace(/[\r\n\u2028\u2029]/g, ' ')
export const launcherEnvIdentity = (env = process.env) => env.WT_LAUNCHER_AGENT ?? null
export const launcherRestartFlag = (record, quote) => record.launcherAgentId ? ` --launcher-agent ${quote(record.launcherAgentId)}` : ''

function completionEvent({ emitter, exit, cwd, result, nonce, cmd }, env, id) {
  const command = cmd === undefined ? '' : ` cmd=${singleLine(cmd).slice(0, 80)}`
  const owner = env.CLAUDE_CODE_SESSION_ID ? '' : ' owner-session=none'
  return { key: `${emitter}:${cwd}:${nonce}`, ownerSessionId: env.CLAUDE_CODE_SESSION_ID,
    line: singleLine(`GATE finished emitter=${emitter} exit=${exit} cwd=${cwd} result=${result ?? 'none'} launcher-agent=${id}${command}${owner}`) }
}

function retryCompletion(id, event, options) {
  let reason
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = appendLauncherEvent(id, event, { ...options, reportReason: () => {} })
    if (stored.ok !== false) return { status: 'published' }
    reason = stored.reason
    if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  }
  return { status: 'failed', reason }
}

export function publishLauncherCompletion(completion, env = process.env, options = {}) {
  let reason
  try {
    const id = env.WT_LAUNCHER_AGENT
    if (!id || env.WT_SUITE_LOCK_CONTEXT === 'lane') return { status: 'skipped' }
    const event = completionEvent(completion, env, id)
    const outcome = retryCompletion(id, event, options)
    if (outcome.status === 'published') return outcome
    reason = outcome.reason
  } catch (error) { reason = singleLine(error instanceof Error ? error.message : error) }
  try { options.reportReason?.(reason) } catch { /* routing never changes the caller's outcome */ }
  return { status: 'failed', reason }
}

// Supervision remains on main's notice channel; only lane completions are routed.
export function sessionLauncherNotice(record, readSessionId, notice) {
  return record.owner === 'session' && Boolean(record.ownerSessionId) && record.ownerSessionId === readSessionId() ? notice : null
}

export function routeLauncherEvent(record, event, options = {}) {
  const id = record.launcherAgentId
  if (id === null || id === undefined) return { main: true, line: event.line }
  try {
    launcherId(id)
    const stored = appendLauncherEvent(id, { ...event, line: `${singleLine(event.line)} launcher-agent=${id}`, ownerSessionId: record.ownerSessionId }, options)
    if (stored.ok === false) return { main: false, reason: stored.reason }
    return storedLauncherRoute(stored, options)
  } catch (error) {
    const failure = eventReason(options, 'launcher-routing-failed', error)
    return { main: false, reason: failure.reason }
  }
}

function agentRecovery(id, event, options) {
  let reason
  try { reason = launcherRecoveryReason(id, event, options, LAUNCHER_MISSING_GRACE_MS) }
  catch (error) { reason = 'liveness-unknown'; eventReason(options, 'launcher-routing-failed', error) }
  const suffix = reason === 'complete' ? ` orphaned-launcher=${id}` : reason ? ' launcher state unknown' : ''
  return { main: Boolean(reason), suffix }
}

// A "main" notice still goes through its mailbox: the claim is what delivers it only once,
// including one that was already waiting there.
export function storedLauncherRoute(event, options = {}) {
  const id = event.launcherAgentId
  const { main, suffix } = isMainSessionLauncher(id) ? { main: true, suffix: '' } : agentRecovery(id, event, options)
  const line = `${event.line}${suffix}`
  return { main, line, deliver: (write) => {
    const delivered = takeLauncherEvent(id, { ...options, name: event.name, deliver: () => completeLauncherWrite(write, line) })
    return Boolean(delivered)
  } }
}

export function deliverLauncherRoute(routed, write) {
  if (!routed.main) return false
  if (routed.deliver) return routed.deliver(write)
  completeLauncherWrite(write, routed.line)
  return true
}
