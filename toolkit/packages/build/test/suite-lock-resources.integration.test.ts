// Integration: real file leases, journal persistence, process liveness and Linux procfs peaks require the host.
import { spawnSync } from 'node:child_process'
import { it } from 'vitest'

const { resourceCases } = await import(new URL('../../../test-support/suite-lock-resources.selftest.mjs', import.meta.url).href)
const integrationCases = /journal|old rows|admission|event loop|status|lease|acquisition|first census|release|telemetry serialization/
const pureReaderCases = /^(?:exit during the status read|explicit zombies|a process past its address space release)/
const reconverted = new Set([
  'old rows and new fields read; status is advisory',
  'unreadable advisory history preserves status availability',
  'status CLI resource text requires an explicit flag',
  'acquisition defers platform commands and caches clock ticks',
])
for (const [name, test] of resourceCases) if (integrationCases.test(name) && !pureReaderCases.test(name) && !reconverted.has(name)) it(name, test)

const { resourceChurnCases } = await import(new URL('../../../test-support/suite-lock-resources-churn.selftest.mjs', import.meta.url).href)
for (const [name, test] of resourceChurnCases) it(name, async (context) => {
  for (const command of ['bash', 'setpriv', 'getconf']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' })
    if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') context.skip(`${command} is not installed; real process-tree evidence is unavailable`)
  }
  await test()
}, 30000)
