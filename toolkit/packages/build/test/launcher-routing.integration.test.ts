// Integration: each case runs a standalone node:test file under the real `node --test` runner in its own process, which is what it proves.
import { producerCompletion } from './helpers/producer-completion.js'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// Keep the seconds-long, fake-host locks runnable with node --test in external lanes,
// and also include them in the ordinary toolkit suite and cross-platform certification.
it.each(['launcher-wait', 'launcher-emitters', 'launcher-gates', 'wt-lane-all-429-review', 'crossos-fixtures'])('%s standalone regression locks', async (name) => {
  const file = fileURLToPath(new URL(`./${name}.node.test.mjs`, import.meta.url))
  const result = await producerCompletion(process.execPath, ['--test', file])
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
}, 125_000)

it.each(['launcher-routing', 'launcher-completion-helper', 'launcher-delivery', 'launcher-maildir', 'launcher-review', 'launcher-journal', 'launcher-journal-append'])('%s deterministic unit regression locks', async (name) => {
  const file = fileURLToPath(new URL(`./${name}.node.test.mjs`, import.meta.url))
  const result = await producerCompletion(process.execPath, ['--test', file])
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
}, 125_000)

it('the deterministic launcher host enforces filesystem, clock and output contracts', async () => {
  const file = fileURLToPath(new URL('./helpers/unit-host.test.mjs', import.meta.url))
  const result = await producerCompletion(process.execPath, ['--test', file])
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
})

it.each(['launcher-delivery', 'launcher-gates', 'launcher-maildir', 'launcher-review', 'launcher-journal', 'launcher-journal-append'])('%s real crash and race integration locks', async (name) => {
  const file = fileURLToPath(new URL(`./${name}.integration.test.mjs`, import.meta.url))
  const result = await producerCompletion(process.execPath, ['--test', file])
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
}, 125_000)
