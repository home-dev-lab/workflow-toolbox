import { it } from 'vitest'

it('release settings preserve both configured chat aliases and optional-service diagnostics', async () => {
  // @ts-expect-error Dependency-free release regression assertions.
  await import('../../../test-support/release-settings.selftest.mjs')
  // @ts-expect-error Dependency-free public-surface release regression assertions.
  await import('../../../test-support/public-surface.selftest.mjs')
})
