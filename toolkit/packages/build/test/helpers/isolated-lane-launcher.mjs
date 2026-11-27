import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Keep the copied runtime intact (including worker and transformed-source tests),
// but enter it through the same private admission fixture as launcher mechanics.
export function writeIsolatedLaneLauncher(destination, source) {
  const counter = readFileSync(new URL('../fixtures/launcher-counter/wt-lane.mjs', import.meta.url), 'utf8')
    .replaceAll('../../../../../../plugin/bin/', './')
    .replace("from './wt-lane.mjs'", "from './wt-lane.runtime.mjs'")
  writeFileSync(join(dirname(destination), 'wt-lane.runtime.mjs'), source)
  writeFileSync(destination, counter)
}
