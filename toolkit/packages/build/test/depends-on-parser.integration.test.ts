// Integration purpose: lock the actual shipped skill wording, rather than a synthetic copy.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('planka-tracking writes Depends-on: none only when independence is known, never by default', () => {
  const file = fileURLToPath(new URL('../../../../plugin/skills/planka-tracking/SKILL.md', import.meta.url))
  const text = readFileSync(file, 'utf8').replace(/\s+/g, ' ')
  expect(text).toContain('Write `Depends-on: none` ONLY when you know the card is independent')
  expect(text).toContain('leave the line out and flag the card for the arbiter')
  expect(text).toContain('Never stamp `none` by default')
})
