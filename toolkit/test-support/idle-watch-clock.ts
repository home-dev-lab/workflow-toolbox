import type { vi } from 'vitest'

type FakeTimers = NonNullable<Parameters<typeof vi.useFakeTimers>[0]>

/** Options only: the test installs its fake clock itself, so a reader sees no real time is involved. */
export const idleWatchClock: FakeTimers = {
  now: 0, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
}
