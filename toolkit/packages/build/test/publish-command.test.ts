import { describe, expect, it } from 'vitest'
// @ts-expect-error plugin module is plain JavaScript
import { isPublishCommand } from '../../../../plugin/bin/lib/publish-command.mjs'

const REFUSED = [
  'pnpm -r publish',
  'pnpm --filter a publish',
  'pnpm --filter=a publish',
  'pnpm -F a publish',
  'npm --workspace a publish',
  'npm -w a publish',
  'npm publish',
  'pnpm publish --no-git-checks',
  'yarn npm publish',
  'pnpm -r exec npm publish',
  'NPM_TOKEN=x npm publish',
  '(npm publish)',
  'pnpm --recursive publish',
  'pnpm -w publish',
  'npm --registry http://localhost:4873 publish',
  'pnpm -r --filter a publish',
  'npm -ws publish',
  'pnpm --filter "" publish',
  'pnpm -r publish)',
  '(pnpm -r publish)',
  'pnpm --unknown value publish',
  'pnpm --unknown publish',
  'pnpm --unknown --filter a publish',
  'pnpm --filter a --unknown value publish',
  'pnpm run build npm --workspace a publish',
  'pnpm --dir pkg publish',
  'pnpm -C pkg publish',
  'npm --tag next publish',
  'yarn --cwd pkg publish',
  'pnpm -r publish;',
  'pnpm -r publish&',
  'pnpm -r publish"',
  "pnpm -r publish'",
]
const PASSING = [
  'pnpm --filter publish build',
  'npm -w publish build',
  'pnpm --filter "" build',
  'pnpm -r run publish-docs',
  'pnpm -r exec echo publish',
  'pnpm --filter=publish build',
  'pnpm --unknown value build publish',
  'pnpm --filter a run publish-docs',
  'pnpm',
  'pnpm --filter',
  'not-pnpm -r publish',
  'echo publish',
]

describe('publish command segments', () => {
  it.each(REFUSED)('refuses %s', (text) => {
    expect(isPublishCommand(text), text).toBe(true)
  })
  it.each(PASSING)('passes %s', (text) => {
    expect(isPublishCommand(text), text).toBe(false)
  })
})

describe('publish command words', () => {
  it.each(['npm --silent help publish', 'npm --silent view publish', 'npm --json view publish',
    'pnpm -r run publish', 'yarn --silent info publish'])('passes %s', (text) => {
    expect(isPublishCommand(text), text).toBe(false)
  })
  it.each(['npm --prefix "../my package" publish', "npm --prefix '../my package' publish",
    'npm --prefix="../my package" publish', '/usr/local/bin/pnpm -r publish',
    '"/opt/my tools/pnpm" -r publish'])('refuses %s', (text) => {
    expect(isPublishCommand(text), text).toBe(true)
  })

  function steps(text: string) {
    let count = 0
    const found = isPublishCommand(text, () => { count += 1 })
    return { found, count }
  }

  it('takes a number of steps linear in the words for 5,000 repeated managers', () => {
    const text = `echo ${'pnpm -r '.repeat(5000)}build publish`
    const { found, count } = steps(text)
    const words = text.split(' ').length
    expect(found).toBe(false)
    expect(count).toBeGreaterThanOrEqual(words)
    expect(count).toBeLessThanOrEqual(words * 10)
  })
  it('does not rescan a long punctuation run inside a word', () => {
    const { count } = steps(`echo "${'&'.repeat(40000)}x" publish`)
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThan(100)
  })
  it('trims trailing punctuation one character per step', () => {
    const { found, count } = steps(`npm publish${'&'.repeat(1000)}`)
    expect(found).toBe(true)
    expect(count).toBeGreaterThanOrEqual(1000)
    expect(count).toBeLessThan(1100)
  })
  it('takes no step for a text without the word publish', () => {
    expect(steps('pnpm -r build')).toEqual({ found: false, count: 0 })
  })
})
