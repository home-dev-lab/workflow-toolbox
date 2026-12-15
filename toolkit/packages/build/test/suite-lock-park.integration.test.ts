// Integration: existing shared scenarios exercise real CLI processes, POSIX signals, FIFO descriptors and cross-process claims.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'vitest'
// @ts-expect-error Shared executable review scenarios have no TypeScript declarations.
import { parkReviewScenarios } from './helpers/suite-lock-park-review-scenarios.mjs'
// @ts-expect-error Executable acquisition differential has no TypeScript declarations.
import { assertSuiteAcquireParity } from './helpers/suite-lock-acquire-parity.mjs'
// @ts-expect-error Shared executable scenarios have no TypeScript declarations.
import { assertParkClaimFailureCleanup, assertParkLegacyOptionsParity, assertParkOwnerPidRange, assertParkRequestFreshness, assertParkResumedJournal, assertParkResumedWarning } from './helpers/suite-lock-park-scenarios.mjs'

const cli = join(fileURLToPath(new URL('../../../../plugin', import.meta.url)), 'bin/wt-suite-lock.mjs')
it('preserves acquisition outputs errors effects property reads callback receivers and microtasks', () => assertSuiteAcquireParity(cli))
for (const [name, scenario] of Object.entries(parkReviewScenarios)) {
  it.skipIf((process.platform === 'win32' && /FIFO|SIG|symlink/.test(name) && !name.startsWith('tolerates')) || (process.platform !== 'linux' && /Linux/.test(name)))(name, () => (scenario as (cli: string) => Promise<unknown>)(cli))
}
it('consumes a resumed place when only an abandoned request from an earlier attempt exists', () => assertParkRequestFreshness(cli))
it('refuses an out-of-range park owner pid', () => assertParkOwnerPidRange(cli))
it('journals a resumed ticket using its saved priority and class', () => assertParkResumedJournal(cli))
it('does not warn about requested light mode when the resumed lease is exclusive', () => assertParkResumedWarning(cli))
it('removes the exclusive JSON claim if resume publication fails', () => assertParkClaimFailureCleanup(cli))
it('preserves legacy parser outputs, errors, argument effects, callback order and this', () => assertParkLegacyOptionsParity(cli))
