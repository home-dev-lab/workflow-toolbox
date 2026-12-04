import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
// @ts-expect-error Host-loaded JavaScript module.
import * as hooks from '../../../../plugin/hooks/hooks.js'
// @ts-expect-error Synthetic fixtures are also used by the standalone golden generator.
import { NOW, renderCase, renderCases } from './fixtures/what-is-running/render-cases.mjs'
// @ts-expect-error Host driver is also used by the standalone golden generator.
import { hostCases } from './fixtures/what-is-running/render-host.mjs'

const goldens = JSON.parse(readFileSync(new URL('./fixtures/what-is-running/render-goldens.json', import.meta.url), 'utf8'))
const cases: Array<{ name: string }> = renderCases()
beforeAll(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  vi.spyOn(Date.prototype, 'getHours').mockImplementation(function (this: Date) { return this.getUTCHours() })
  vi.spyOn(Date.prototype, 'getMinutes').mockImplementation(function (this: Date) { return this.getUTCMinutes() })
})
afterAll(() => { vi.restoreAllMocks(); vi.useRealTimers() })

it.each(cases)('preserves the untouched render tree and side effects: $name', (fixture) => {
  expect(renderCase(hooks, fixture)).toEqual(goldens.direct[fixture.name])
})

it('preserves host renders, button routing, closure state, and render failure', async () => {
  expect(await hostCases(hooks)).toEqual(goldens.host)
})
