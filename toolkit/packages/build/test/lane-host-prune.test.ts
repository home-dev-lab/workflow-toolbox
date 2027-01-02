import { it } from 'vitest'
// @ts-expect-error ESM runtime module
import { probePruneIdentity, pruneLaneHosts, readPinnedFile } from '../../../../plugin/bin/lib/host/lane-host-prune.mjs'
// @ts-expect-error ESM fixture module
import { edgePruneCases, guardPruneCases, pruneCases, runIdentityRaceCase, runLaunchCoexistenceCase, runLookupKeepsAgeCase, runMalformedStatCases, runMarkerWhitespaceCase, runPinnedReadCases, runProbeCases, runPruneCase, runRaceCase, runRootCase, runSandboxCase, runStrictStatCases, runWorktreeRaceCase } from './helpers/lane-host-prune-cases.mjs'
// @ts-expect-error ESM runtime module
import { ensureLaneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

for (const entry of pruneCases) it(entry[0], () => runPruneCase(pruneLaneHosts, entry))
for (const entry of guardPruneCases) it(entry[0], () => runPruneCase(pruneLaneHosts, entry))
for (const entry of edgePruneCases) it(entry[0], () => runPruneCase(pruneLaneHosts, entry))
it('refuses a state root inside a lane worktree', () => runRootCase(pruneLaneHosts))
it('rechecks classification before archiving', () => runRaceCase(pruneLaneHosts))
it('fails closed on unavailable identity providers', () => runProbeCases(probePruneIdentity))
it('launch lookups coexist with prune, and a second prune is refused clearly', () => runLaunchCoexistenceCase(pruneLaneHosts, ensureLaneHostDir))
it('a launch lookup leaves an aged gone host removable', () => runLookupKeepsAgeCase(pruneLaneHosts, ensureLaneHostDir))
it('never treats malformed process stat headers as gone', () => runMalformedStatCases(probePruneIdentity))
it('keeps a host when the identity re-check finds a live worker', () => runIdentityRaceCase(pruneLaneHosts))
it('keeps a host whose worktree reappears before the re-check', () => runWorktreeRaceCase(pruneLaneHosts))
it('refuses a real prune inside a lane sandbox', () => runSandboxCase(pruneLaneHosts))
it('keeps whitespace in a recorded worktree path when checking containment', () => runMarkerWhitespaceCase(pruneLaneHosts))
it.skipIf(process.platform === 'win32')('reads state files without following links or accepting a swapped file', () => runPinnedReadCases(readPinnedFile))
it('parses process stat strictly', () => runStrictStatCases(probePruneIdentity))
