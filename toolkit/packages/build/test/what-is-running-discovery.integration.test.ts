// Integration: real parser execution time is the purpose of this performance regression.
import { expect, it } from 'vitest'
// @ts-expect-error Host-loaded JavaScript module.
import { detectArtifactUrl, markdownToHtml } from '../../../../plugin/hooks/snapshot-program.js'

it('handles long adversarial artifact suffixes and markdown whitespace quickly', () => {
  const slashes = '/'.repeat(40_000), spaces = ' '.repeat(40_000)
  const started = process.hrtime.bigint()
  expect(detectArtifactUrl('/suite/a', 'linux', {}, 'https://example.test' + slashes, '/suite' + slashes)).toBe('https://example.test/a')
  const root = '/suite' + slashes + 'x', base = 'https://example.test' + slashes + 'x'
  expect(detectArtifactUrl(root + '/a', 'linux', {}, base, root)).toBe(base + '/a')
  expect(markdownToHtml('#' + spaces)).toBe('<h1> </h1>')
  expect(markdownToHtml('1.' + spaces)).toBe('<ol><li> </li></ol>')
  expect(markdownToHtml('#' + spaces + '\u2028')).toBe('<p>#</p>')
  expect(markdownToHtml('1.' + spaces + '\u2028')).toBe('<p>1.</p>')
  expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(500)
})
