import { vi } from 'vitest'
const intervals = new Map<number, () => void>()
const timers = new Map<number, { callback: () => void, due: number }>()
let serial = 0
let instant = 0
class VirtualDate extends Date {
  constructor(value: string | number = 1_700_000_000_000) { super(value) }
  static now() { return 1_700_000_000_000 }
}
export function installVirtualTime() {
  intervals.clear(); timers.clear(); instant = 0
  vi.stubGlobal('Date', VirtualDate)
  vi.stubGlobal('setTimeout', (callback: () => void, delay: number) => {
    const id = ++serial
    timers.set(id, { callback, due: instant + delay })
    return id
  })
  vi.stubGlobal('clearTimeout', (id: number) => { timers.delete(id) })
  vi.stubGlobal('setInterval', virtualInterval)
  vi.stubGlobal('clearInterval', (id: number) => { intervals.delete(id) })
}
// A virtual interval handle: registered like the stubbed setInterval, never run by a real clock.
export function virtualInterval(callback: () => void) { const id = ++serial; intervals.set(id, callback); return id }
export async function advanceVirtualTime(delay: number) {
  instant += delay
  for (const [id, timer] of timers) if (timer.due <= instant) {
    timers.delete(id); timer.callback()
  }
  await Promise.resolve()
}
