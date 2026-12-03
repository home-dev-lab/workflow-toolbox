export const ALL_429_EXIT = 123

export function all429Minimum(env = process.env) {
  const value = env.WT_LANE_ALL_429_MIN_CALLS ?? '3'
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

function eventStatus(event) {
  return typeof event === 'object' && event !== null ? event.status : event
}

function phaseIs(event, phase) { return event?.phase === phase }

export function createAll429Stop({ minimum = all429Minimum(), relay, stop, unavailable }) {
  let blocked = minimum === null
  let count = 0
  let stopped = false
  let announced = false
  let pending = 0
  return {
    get stopped() { return stopped },
    unavailable(reason) {
      blocked = true
      if (!announced) unavailable(`wt-lane: all-429 stop unavailable for this lane: ${reason}`)
      announced = true
    },
    observe(event) {
      if (phaseIs(event, 'request')) { pending += 1; return }
      const status = eventStatus(event)
      if (status !== 429) blocked = true
      if (phaseIs(event, 'status')) return
      if (phaseIs(event, 'complete')) pending -= 1
      count += 1
      if (blocked || stopped || pending !== 0 || count < minimum) return
      stopped = true
      stop(ALL_429_EXIT, `wt-lane: stopped: every model call (${count} of ${count}) was refused with 429 by ${relay}; the relay or its account is refusing, not the lane`)
    },
  }
}

export function observableRelay(network) {
  try {
    const url = new URL(network.baseURL)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) return null
    if (url.username || url.password || url.search || url.hash || network.unreadable?.length) return null
    return url.origin
  } catch { return null }
}

export function createModelObservation({ env = process.env, appendLine, onStop }) {
  let announced = false, stopped = false
  let ended = false
  const minimum = all429Minimum(env)
  const observation = {
    active: false,
    plan(network, childEnv) {
      const relay = observableRelay(network)
      if (!relay || network.endpoints.length !== 1 || network.hosts.length) {
        observation.unavailable('relay is not an observable plain-HTTP loopback endpoint'); return
      }
      if (minimum === null) { observation.unavailable('WT_LANE_ALL_429_MIN_CALLS must be a positive integer'); return }
      // Final-precedence content pins the selected provider to the very endpoint being observed.
      const content = JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT)
      const providers = content.provider ?? {}
      const provider = providers[network.provider] ?? {}
      content.provider = { ...providers, [network.provider]: { ...provider, options: { ...provider.options, baseURL: network.baseURL } } }
      childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(content)
      observation.relay = relay
      observation.minimum = minimum
      observation.active = true
      observation.basePath = new URL(network.baseURL).pathname
    },
    end() { ended = true },
    observe(event) {
      if (ended || stopped) return
      if (event?.phase === 'stop' && observation.active) {
        stopped = true
        onStop(ALL_429_EXIT, `wt-lane: stopped: every model call (${event.count} of ${event.count}) was refused with 429 by ${observation.relay}; the relay or its account is refusing, not the lane`)
      } else if (event?.phase === 'unavailable' || event === null) {
        observation.unavailable('model HTTP observation became incomplete')
      }
    },
    unavailable(reason) {
      if (ended) return
      if (!announced) appendLine(`wt-lane: all-429 stop unavailable for this lane: ${reason}`)
      announced = true
    },
  }
  return observation
}
