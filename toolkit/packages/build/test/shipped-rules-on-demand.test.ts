import { describe, expect, it } from 'vitest'
import { rulesPrivateContent } from './helpers/shipped-audit.js'

describe('shipped rules-on-demand private path detection', () => {
  it.each(['/home/fixture/.config', '/Users/fixture/work'])('recognizes %s independently of the executing account', (file) => {
    expect(rulesPrivateContent(`${file}/.config`, file)).toBe(true)
  })
  it('allows portable environment-based paths', () => {
    expect(rulesPrivateContent('$HOME/.config', '/home/fixture')).toBe(false)
  })
  it.each(['.claude-work', 'PLANKA', 'Atrium', 'embedded-rules', '1234567890123456789'])('rejects the synthetic private marker %s', (text) => {
    expect(rulesPrivateContent(text, '/home/fixture')).toBe(true)
  })
})
