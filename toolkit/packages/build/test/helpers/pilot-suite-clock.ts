export function pilotSuiteClock() {
  let instant = 1_800_000_000_000, serial = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  class Date extends globalThis.Date {
    constructor(value: string | number = instant) { super(value) }
    static override now() { return instant++ }
  }
  const setTimeout = (callback: () => void, ms = 0) => {
    const id = ++serial
    timers.set(id, { at: instant + ms, callback })
    return Object.assign({ id, unref() { return this } }, { ref() { return this } })
  }
  const clearTimeout = (timer: { id: number }) => { timers.delete(timer?.id) }
  const next = () => {
    const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
    if (!first) return false
    timers.delete(first[0]); instant = Math.max(instant, first[1].at); first[1].callback()
    return true
  }
  function register<T>(body: () => T | Promise<T>, complete: (value: T) => void, fail: (error: unknown) => void) {
    Promise.resolve().then(body).then(complete, fail)
  }
  async function settle<T>(body: () => T | Promise<T>): Promise<T> {
    let finished = false, value!: T, failure: unknown
    register(body, result => { value = result; finished = true }, error => { failure = error; finished = true })
    for (let step = 0; !finished && step < 100_000; step++) {
      // Drain promise work before advancing a deadline; no host event-loop or clock dependency.
      for (let turn = 0; !finished && turn < 100; turn++) await Promise.resolve()
      if (!finished) next()
    }
    if (!finished) throw new Error('fixture exceeded its virtual event budget')
    if (failure !== undefined) throw failure
    return value
  }
  return { Date, setTimeout, clearTimeout, settle, reset: () => timers.clear(),
    setImmediate: (callback: (...args: unknown[]) => void) => queueMicrotask(callback),
    performance: { now: () => instant } }
}
