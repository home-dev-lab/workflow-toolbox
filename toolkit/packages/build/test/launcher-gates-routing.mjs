import { moduleSandbox } from './helpers/module-sandbox.ts'

export function launcherRoutingUnit({ fail = false } = {}) {
  const events = [], attempts = [], waits = []
  const loaded = moduleSandbox({
    './host/launcher-events.mjs': { appendLauncherEvent(id, event) {
      attempts.push({ id, event })
      if (fail) return { ok: false, reason: 'launcher-routing-failed: synthetic storage failure' }
      events.push({ id, ...event })
      return { ok: true }
    } },
    './host/launcher-event-io.mjs': {}, './host/launcher-maildir.mjs': {},
  }, { Atomics: { wait(...args) { waits.push(args[3]) } }, SharedArrayBuffer, Int32Array })
    .load(new URL('../../../../plugin/bin/lib/launcher-routing.mjs', import.meta.url))
  return { ...loaded, events, attempts, waits }
}
