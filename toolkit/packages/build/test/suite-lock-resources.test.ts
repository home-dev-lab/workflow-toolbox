import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acquisitionDoesNotSpawn, cliEntrySource, oldRowsAndStatus, statusResourcesFlag, unreadableJournalStatus } from './suite-lock-resource-policy.js'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(1_900_000_000_000) })
afterEach(() => { vi.useRealTimers() })

const casesUrl = new URL('../../../test-support/suite-lock-resources.selftest.mjs', import.meta.url).href
const { resourceCases } = await import(casesUrl)

const integrationCases = /journal|old rows|admission|event loop|status|lease|acquisition|first census|release|telemetry serialization/
const pureReaderCases = /^(?:exit during the status read|explicit zombies|a process past its address space release)/
for (const [name, test] of resourceCases) if (!integrationCases.test(name) || pureReaderCases.test(name)) it(name, test)

it('old rows and new fields read; status is advisory', oldRowsAndStatus)
it('unreadable advisory history preserves status availability', unreadableJournalStatus)
it('status CLI resource text requires an explicit flag', statusResourcesFlag)
it('acquisition defers platform commands and caches clock ticks', acquisitionDoesNotSpawn)

// A top-level await left in the loaded CLI entry hangs statusResourcesFlag on the sandbox's entry-only queue.
it('the CLI entry loads without its top-level await under POSIX and Windows paths', () => {
  const entry = 'process.exitCode = await runSuiteLockCliEntrypoint()'
  const source = readFileSync(fileURLToPath(new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url)), 'utf8')
  expect(source).toContain(entry)
  const checkout = { posix: '/a/workflow-toolbox', win32: 'D:\\a\\workflow-toolbox' }
  for (const [name, paths] of [['posix', path.posix], ['win32', path.win32]] as const) {
    expect(cliEntrySource(paths.join(checkout[name], 'plugin', 'bin', 'wt-suite-lock.mjs'), source)).not.toContain(entry)
    expect(cliEntrySource(paths.join(checkout[name], 'plugin', 'bin', 'other.mjs'), source)).toContain(entry)
  }
})
