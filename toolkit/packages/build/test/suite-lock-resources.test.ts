import { afterEach, beforeEach, it, vi } from 'vitest'
import { acquisitionDoesNotSpawn, oldRowsAndStatus, statusResourcesFlag, unreadableJournalStatus } from './suite-lock-resource-policy.js'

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
