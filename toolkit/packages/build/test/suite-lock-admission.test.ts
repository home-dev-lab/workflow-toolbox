import { fileURLToPath } from 'node:url'
import { it } from 'vitest'
// @ts-expect-error standalone Node test support
import { runAdmissionSelftest } from '../../../test-support/suite-lock-admission-fixtures.mjs'

// Expose new locks individually in the suite count while retaining the original
// aggregate cases. Each standalone case executes once, not again in its aggregate.
const addedCases = [
  ['suite-lock-admission-comparison', 'round seven warning extractions preserve every read and release side effect'],
  ['suite-lock-admission-recovery', 'legacy section publishes only an empty reclaim directory'],
  ['suite-lock-admission-recovery', 'legacy section retains the sixty-second ownerless bound'],
  ['suite-lock-admission-recovery', 'legacy busy release retains the exact base diagnostic'],
  ['suite-lock-admission-recovery', 'owned section refuses the shared reclaim directory'],
  ['suite-lock-admission-recovery', 'watchdog main owns and closes its WSL reader'],
  ['suite-lock-admission-identity', 'off queued run never publishes reservation or owned-section files with a watched positive control'],
  ['suite-lock-admission-identity', 'off command preserves caller reservation variables and drops only the job class'],
  ['suite-lock-admission-identity', 'off refused release emits no reservation diagnostic'],
  ['suite-lock-admission-identity', 'ordinary broker stop keeps the base call and silence when stop is unconfirmed'],
  ['suite-lock-admission-identity', 'library reservation request requires the root marker with a positive control'],
  ['suite-lock-admission-identity', 'off status never invokes reservation readers on a root with no reservation state'],
  ['suite-lock-admission-identity', 'exit-zero stopped or signalled rows never train reservation history'],
  ['suite-lock-admission-comparison', 'quality ceiling extractions preserve sampler and restore-lock execution traces'],
  ['suite-lock-admission-recovery', 'R3 real machine capacity carries nominal budgets into measured oversize planning'],
  ['suite-lock-admission-recovery', 'R5 classed measured jobs fall back on initially stale heartbeat or Windows samples'],
  ['suite-lock-admission-recovery', 'R2 a real memory-stop release neither trains nor disqualifies a measured class'],
  ['suite-lock-admission-recovery', 'R5 machine reader preserves legacy source getter ordering'],
  ['suite-lock-admission-recovery', 'R8 release retries a temporarily unreadable reservation state'],
  ['suite-lock-admission-recovery', 'R5 an invalid Windows sample cannot authorize sharing'],
  ['suite-lock-admission-recovery', 'R8 a launcher killed after grant before spawn is reconciled'],
  ['suite-lock-admission-recovery', 'R6 a killed victim launcher cannot block the next victim past its deadline'],
  ['suite-lock-admission-recovery', 'R5 publication rechecks heartbeat freshness inside the writer'],
  ['suite-lock-admission-recovery', 'R5 publication rechecks windows freshness inside the writer'],
  ['suite-lock-admission-recovery', 'R6 unknown supervision never becomes an automatic stop'],
  ['suite-lock-admission-recovery', 'R6 real watchdog pause never stops its healthy child'],
  ['suite-lock-admission-recovery', 'R6 real watchdog kill never stops its healthy child'],
  ['suite-lock-admission-recovery', 'R5 unknown falls through to exclusive without a holder'],
  ['suite-lock-admission-recovery', 'R5 heartbeat falls through to exclusive without a holder'],
  ['suite-lock-admission-recovery', 'R5 windows falls through to exclusive without a holder'],
  ['suite-lock-admission-recovery', 'R5 stale sensors never share with an existing holder'],
  ['suite-lock-admission-recovery', 'R8 dead writer in reservation-write.d is reclaimed'],
  ['suite-lock-admission-recovery', 'R8 dead writer in reclaim.d is reclaimed'],
  ['suite-lock-admission-recovery', 'R8 ownerless writer older than ten seconds is reclaimed'],
  ['suite-lock-admission-recovery', 'R8 live writer is never reclaimed merely by age'],
  ['suite-lock-admission-recovery', 'R8 two concurrent reclaimers cannot both enter the writer section'],
  ['suite-lock-admission-recovery', 'R8 reconciliation removes a dead launcher and journals unknown release'],
  ['suite-lock-admission-recovery', 'R8 release retries a live writer beyond the old three-second cutoff'],
  ['suite-lock-admission-recovery', 'R6 victim order is total for absent sequence and timestamps'],
  ['suite-lock-admission-recovery', 'R6 expired stops are abandoned and the next victim can be chosen'],
  ['suite-lock-admission-recovery', 'R6 confirmed release settles five seconds before a new fresh low reading'],
  ['suite-lock-admission-recovery', 'R5 publication rechecks the sensors after beforePublish'],
  ['suite-lock-admission-recovery', 'R5 Windows reader parses integer lines, ages samples and respawns one child'],
  ['suite-lock-admission-recovery', 'R4 CPU booking capacity is exactly the online logical CPU count'],
  ['suite-lock-admission-recovery', 'R5 WSL uses the minimum of Linux and fresh Windows memory'],
  ['suite-lock-admission-recovery', 'R5 WSL interop marker detects WSL without a Microsoft kernel string'],
  ['suite-lock-admission-recovery', 'R6 test floor can only rise and its memory stops retain the override'],
  ['suite-lock-admission', 'admission has no count ceiling for a large fitting family'],
  ['suite-lock-admission', 'memory pressure still selects a victim when every holder has release priority'],
  ['suite-lock-admission-process', 'a released memory victim keeps its place ahead of an already polling peer'],
  ['suite-lock-admission-process', 'memory retry preserves populated light size and explicit class against conflicting inputs'],
  ['suite-lock-admission-process', 'thirty-three measured heavy leases fit without a holder-count cap'],
  ['suite-lock-admission-process', 'same-name light jobs use history, not their name: sensitive=false'],
  ['suite-lock-admission-process', 'same-name light jobs use history, not their name: sensitive=true'],
  ['suite-lock-admission-process', 'queue status exposes the same full-precision reservation used by admission'],
  ['suite-lock-admission-process', 'a job that repeatedly exceeds memory alone ends after three requeues'],
  ['suite-lock-admission-process', 'CPU overload leaves real running jobs unsignalled and only pauses new admission'],
  ['suite-lock-admission-process', 'a foreign PID namespace cannot replace a live watchdog (Linux bwrap required)'],
  ['suite-lock-admission-identity', 'switch defaults off and uses legacy acquisition and release without a watchdog'],
  ['suite-lock-admission-identity', 'marker creates managed state and a live watchdog'],
  ['suite-lock-admission-identity', 'reservation environment cannot enable admission without a marker through a complete queued run'],
  ['suite-lock-admission-identity', 'exclusive override keeps a complete queued run unmanaged with a marker'],
  ['suite-lock-admission-identity', 'marker enables reservations and exclusive overrides the marker'],
  ['suite-lock-admission-identity', 'invalid switch warns once and is treated as unset including marker fallback'],
  ['suite-lock-admission-identity', 'flag job class wins and request and release journal the explicit identity'],
  ['suite-lock-admission-identity', 'environment supplies job class and nested CLI cannot inherit it'],
  ['suite-lock-admission-identity', 'job class format accepts boundaries and rejects invalid input with one warning'],
  ['suite-lock-admission-identity', 'history is keyed only by job class even for identical wrapper argv categories'],
  ['suite-lock-admission-identity', 'timing sensitivity is confined to the explicit workload class'],
  ['suite-lock-admission-identity', 'classless wrapper remains exclusive despite other history for heavy and light'],
  ['suite-lock-admission-identity', 'unmeasured heavy and light both reserve exclusive declared slots'],
  ['suite-lock-admission-identity', 'failed and memory-stopped runs cannot train reservations'],
  ['suite-lock-admission-identity', 'newer successful incomplete resources revoke old measurements until three complete successes'],
  ['suite-lock-admission-identity', 'failed rows between three greens are ignored but still occupy the ten-release window'],
  ['suite-lock-admission-identity', 'resource window includes disqualifying rows and excludes rows with no resources record'],
  ['suite-lock-admission-identity', 'complete peaks with a null wall time qualify without inventing a duration requirement'],
  ['suite-lock-admission-identity', 'measured peaks use all trainable rows in the window at full precision'],
  ['suite-lock-admission-identity', 'oversize measurements become exclusive and remain runnable alone under any load'],
  ['suite-lock-admission-identity', 'nominal total memory distinguishes temporarily unavailable from oversize'],
  ['suite-lock-admission-identity', 'load plus candidate and sum of holders each stay within online CPUs'],
  ['suite-lock-admission-identity', 'CPU overload blocks shared admissions without a job count cap or memory stop'],
  ['suite-lock-admission-identity', 'exclusive candidate needs no machine-reading or load precondition'],
  ['suite-lock-admission-identity', 'reservation environment emits positive ceilings only for managed shared leases'],
  ['suite-lock-admission-identity', 'child environment removes managed keys using native platform case rules'],
  ['suite-lock-admission-identity', 'status shows switch and waiting and running identity mode reservation and basis'],
  ['suite-lock-admission-identity', 'off status omits admission additions after a reservation epoch has emptied'],
  ['suite-lock-admission-identity', 'off status keeps legacy queue entries without admission enrichment'],
  ['suite-lock-admission-identity', 'status keeps admission visible when the marker is removed during a managed run'],
] as const
const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const run = (file: string, pattern?: string) => runAdmissionSelftest(
  fileURLToPath(new URL(`../../../test-support/${file}.selftest.mjs`, import.meta.url)), pattern)

for (const file of ['suite-lock-admission', 'suite-lock-admission-process', 'suite-lock-admission-comparison', 'suite-lock-admission-fixtures']) {
  it(`${file}: isolated admission regression locks`, () => {
    const names = addedCases.filter(([source]) => source === file).map(([, name]) => escaped(name))
    run(file, names.length ? `^(?!(?:${names.join('|')})$)` : undefined)
  }, 185_000)
}

for (const [file, name] of addedCases) it(name, () => { run(file, `^${escaped(name)}$`) }, 185_000)
