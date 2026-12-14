// Share the original assertions between a deterministic unit host and real crash/race integration runs.
import { test as nodeTest } from 'node:test'
import * as realFs from 'node:fs'
import * as unit from './launcher-unit-fixtures.mjs'
import path from 'node:path'
import { virtualFixturePaths } from '../../../../test-support/fixture-paths.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
export { assert } from './unit-host.mjs'

let real = false, integration
export async function integrationCases() { integration = await import('./launcher-fixtures.mjs'); real = true }
const dependencies = () => real ? { ...integration, fs: realFs } : unit
export const paths = new Proxy({}, { get: (_target, key) => (real ? path : virtualFixturePaths)[key] })
export function test(...row) {
  const callback = row.at(-1)
  if ((callback.constructor.name === 'AsyncFunction') === real) nodeTest(...row)
}
export const fs = new Proxy({}, { get: (_target, key) => dependencies().fs[key] })
export const process = new Proxy({}, { get: (_target, key) => real ? globalThis.process[key] : unit.process[key] })
const proxy = (name) => new Proxy({}, { get: (_target, key) => dependencies()[name][key] })
export const events = proxy('events')
export const routing = proxy('routing')
export const fixture = (...args) => dependencies().fixture(...args)
export const fresh = (...args) => dependencies().fresh(...args)
export const held = (...args) => dependencies().held(...args)
export const live = (...args) => dependencies().live(...args)
export const scanner = (...args) => dependencies().scanner(...args)
export const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
export const moduleUrl = (file) => pathToFileURL(path.join(repo, 'plugin/bin', file)).href
export const journalModule = new Proxy({}, { get: (_target, key) => unit.journalModule[key] })
