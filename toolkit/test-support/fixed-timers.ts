import { vi } from 'vitest'

type FakeTimers = NonNullable<Parameters<typeof vi.useFakeTimers>[0]>

export function useSuiteLockTimers() {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
}

/** Options only: the test installs its fake clock itself, so a reader sees no real time is involved. */
export const directRunTimers: FakeTimers = {
  now: 1_797_120_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
}
