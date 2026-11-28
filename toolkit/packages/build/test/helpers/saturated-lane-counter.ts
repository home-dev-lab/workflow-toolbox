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

// Keep the real PID parser and counting algorithm; inject only evidence for the three idle
// fixture PIDs. The admission control must name the retained count, not all live PIDs.
export function mixedLaneCounterSource(moduleUrl: string, runningCount: number): string {
  return `import { countLaneProcessesReal } from ${JSON.stringify(moduleUrl)};
const counter = (names) => {
  const live = countLaneProcessesReal(names, null, {
    inspectLockWait: (pid) => pid >= ${2147483000 + runningCount}
      ? { state: 'waiting', reason: 'fixture lane queued on the suite lock' }
      : { state: 'unknown', reason: 'fixture lane working without wait evidence' }
  });
  process.stdout.write(JSON.stringify(live) + '\\n');
  return live;
};`
}
