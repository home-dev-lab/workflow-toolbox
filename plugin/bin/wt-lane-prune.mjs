#!/usr/bin/env node
import { pruneLaneHosts } from './lib/host/lane-host-prune.mjs'
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
import { handleHelpFlag } from './lib/cli-help.mjs'

const HELP = `Usage: node wt-lane-prune.mjs [--dry-run]
Archives a host state directory only when ALL of these hold: its lane's worktree is gone (the host marker and every
supervision record name the same path, and it no longer exists); nothing in it changed for 24 hours; all of it is fully
readable; every recorded worker and child is provably gone by PID and start time; no launch lock is present. Any doubt
keeps the directory. A host whose worktree still exists is never archived. Root: WT_LANE_HOST_STATE or the platform lane
host state root. Archives remain under .archive for inspection. --dry-run reports counts and examples only.
A real run refuses to start inside a lane sandbox.
Still possible: (1) the worktree path is recreated and the lane relaunched in the instant between the final re-check and
the rename, which can split that lane's state between the archive and a new directory; (2) a prune run from a different
PID namespace outside a lane sandbox could misjudge identities, so run it on the host, never in a container or another
namespace.
`

export function main(argv = process.argv.slice(2)) {
  handleHelpFlag(argv, HELP, { valueFlags: [], booleanFlags: ['--dry-run'] })
  const unknown = argv.find((arg) => arg !== '--dry-run')
  if (unknown !== undefined) throw new Error(`unknown argument: ${unknown}. Usage: node wt-lane-prune.mjs [--dry-run]`)
  const result = pruneLaneHosts({ dryRun: argv.includes('--dry-run') })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

if (isInvokedDirectly(import.meta.url)) {
  try { process.exitCode = main() } catch (error) {
    process.stderr.write(`wt-lane-prune: ${error.message}\n`)
    process.exitCode = 1
  }
}
