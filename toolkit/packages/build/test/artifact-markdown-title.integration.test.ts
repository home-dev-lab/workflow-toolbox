// Integration: the native parser's wall-clock bound is the property under test.
import { expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper shipped by the plugin has no TypeScript declaration
import { markdownTitle } from '../../../../plugin/bin/lib/artifact-markdown-title.mjs'

it.each(['*', '`'])('handles ten thousand %s characters within one second', (marker) => {
  const started = performance.now()
  expect(markdownTitle(`# ${marker.repeat(10_000)}`, 'fallback.md')).toBe(marker.repeat(120))
  expect(performance.now() - started).toBeLessThan(1_000)
})
