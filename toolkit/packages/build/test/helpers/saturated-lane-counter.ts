import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// POSIX-only fixture: exercise the production pgrep parser without starting load
// or changing any real lane. Unknown process evidence retains these synthetic PIDs.
export function writeSaturatedLaneCounter(bin: string, count = 16): void {
  const pids = Array.from({ length: count }, (_, index) => 2147483000 + index)
  const file = join(bin, 'pgrep')
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' ${pids.join(' ')}\n`)
  chmodSync(file, 0o755)
}
